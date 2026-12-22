// The Windows quoting rule exists three times: recorder-cli/src/sf-cli.js, the
// extension's sf-cli.js, and inline in the preamble of every generated spec
// (which can't import either). The unit tests cover the first two with fixed
// examples; this one checks all three against models of how Windows will parse
// what they produce, so a fix to one copy that misses another fails here.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { quoteWindowsArg as cliQuote } from '../src/sf-cli.js'
import { getImportsAndDeclarations } from '../src/converter/scriptHandlers/Header.js'

const extQuote = require('../../vscode-extension/sf-cli.js').quoteWindowsArg

// What cmd.exe + the program's C runtime do with the command line.
//
// 1) The C runtime (MSVCRT/UCRT) splits it into argv: 2n backslashes + quote =
//    n backslashes and a quote toggle; 2n+1 backslashes + quote = n backslashes
//    and a literal quote; backslashes anywhere else are literal.
function msvcrtSplit(line) {
  const args = []
  let i = 0
  const n = line.length
  while (i < n) {
    while (i < n && (line[i] === ' ' || line[i] === '\t')) i++
    if (i >= n) break
    let arg = ''
    let inQuote = false
    while (i < n) {
      let backslashes = 0
      while (i < n && line[i] === '\\') {
        backslashes++
        i++
      }
      if (i < n && line[i] === '"') {
        arg += '\\'.repeat(Math.floor(backslashes / 2))
        if (backslashes % 2 === 1) {
          arg += '"'
          i++
        } else if (inQuote && line[i + 1] === '"') {
          arg += '"'
          i += 2
        } else {
          inQuote = !inQuote
          i++
        }
      } else {
        arg += '\\'.repeat(backslashes)
        if (i >= n) break
        const c = line[i]
        if (!inQuote && (c === ' ' || c === '\t')) break
        arg += c
        i++
      }
    }
    args.push(arg)
  }
  return args
}

// 2) cmd.exe's first pass flips its quote state on every double quote
//    (backslashes mean nothing to it); outside quotes & | < > ^ ( ) split or
//    redirect the command, and % and ! expand variables.
function cmdFirstParse(line) {
  let inQuote = false
  const exposed = []
  for (const c of line) {
    if (c === '"') inQuote = !inQuote
    else if (!inQuote && '&|<>^()%!'.includes(c)) exposed.push(c)
  }
  return { balanced: !inQuote, exposed }
}

// What the quoter must refuse rather than guess at.
const UNQUOTABLE = /["%!\x00-\x1f]/

/** Everything wrong with how `quoters` handled `input`, as readable strings. */
function problemsWith(input, quoters) {
  const problems = []
  const outputs = {}
  for (const [name, quote] of Object.entries(quoters)) {
    try {
      outputs[name] = quote(input)
    } catch {
      outputs[name] = null
    }
  }
  const shown = JSON.stringify(input)

  if (UNQUOTABLE.test(input)) {
    for (const [name, out] of Object.entries(outputs)) {
      if (out !== null) problems.push(`${name} accepted ${shown}`)
    }
    return problems
  }

  for (const [name, out] of Object.entries(outputs)) {
    if (out === null) {
      problems.push(`${name} rejected ${shown}`)
      continue
    }
    const line = `sf ${out} --json`
    const argv = msvcrtSplit(line)
    if (JSON.stringify(argv) !== JSON.stringify(['sf', input, '--json'])) {
      problems.push(`${name}: ${shown} became ${JSON.stringify(out)}, which Windows parses as ${JSON.stringify(argv)}`)
    }
    const { balanced, exposed } = cmdFirstParse(line)
    if (!balanced || exposed.length) {
      problems.push(`${name}: ${shown} became ${JSON.stringify(out)}, which cmd.exe would act on (${balanced ? '' : 'unbalanced quote '}${exposed.join('')})`)
    }
  }
  if (new Set(Object.values(outputs)).size > 1) {
    problems.push(`copies disagree on ${shown}: ${JSON.stringify(outputs)}`)
  }
  return problems
}

// The generated spec's copy is source text inside a template string. Cut it
// out, write it to a module file and require that.
let tempDir
let generatedQuote
beforeAll(() => {
  const match = getImportsAndDeclarations().match(/^function quoteWindowsArg\(arg\) \{[\s\S]*?^\}/m)
  if (!match) throw new Error('quoteWindowsArg is no longer in the generated spec preamble')
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-parity-'))
  const file = path.join(tempDir, 'generated-quote.cjs')
  fs.writeFileSync(file, `${match[0]}\nmodule.exports = quoteWindowsArg\n`)
  generatedQuote = require(file)
})
afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }))

const quoters = () => ({ 'recorder-cli': cliQuote, 'vscode-extension': extQuote, 'generated spec': generatedQuote })

describe('quoteWindowsArg: the three copies against how Windows parses a command line', () => {
  it('every string up to 4 characters from an adversarial alphabet', () => {
    const alphabet = ['a', ' ', '\\', '&', '^', '(', '"', '%', '!', "'", '-', '\t']
    const problems = []
    let layer = ['']
    for (let length = 0; length <= 4; length++) {
      const next = []
      for (const input of layer) {
        problems.push(...problemsWith(input, quoters()))
        if (length < 4) for (const ch of alphabet) next.push(input + ch)
      }
      layer = next
    }
    expect(problems.slice(0, 10)).toEqual([])
  })

  it('random strings over printable ASCII, a few non-ASCII characters, control characters and many backslashes', () => {
    let seed = 12345
    const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
    const pool = []
    for (let c = 0x20; c < 0x7f; c++) pool.push(String.fromCharCode(c))
    pool.push('é', '日', '😀', '\\', '\\', '\\', '\\', ' ', ' ', '\u007f', '\r', '\n', '\x00', '\t')
    const problems = []
    for (let k = 0; k < 20000; k++) {
      let input = ''
      for (let j = Math.floor(random() * 14); j > 0; j--) input += pool[Math.floor(random() * pool.length)]
      problems.push(...problemsWith(input, quoters()))
    }
    expect(problems.slice(0, 10)).toEqual([])
  })

  it.each([
    'org', '--json', 'user@example.com', 'My Org', 'Prod & QA', "o'brien@example.com", 'a^b', 'x|y', 'a<b>c', '(x)',
    'https://acme.my.salesforce.com', 'https://x.example.com/a b?c=d&e=f', '/lightning/o/Account/list?filterName=Recent',
    'dir\\', 'C:\\Users\\me\\org name\\', 'tail\\\\', 'ünï.cödé@example.com', ''
  ])('realistic value %j', (input) => {
    expect(problemsWith(input, quoters())).toEqual([])
  })

  describe('the models themselves', () => {
    // A check that can't fail proves nothing: each of these deliberately wrong
    // quoters has to be caught.
    it('flag a quoter that does not double trailing backslashes', () => {
      const naive = (a) => (/^[\w.:@/+-]+$/.test(a) ? a : `"${a}"`)
      expect(problemsWith('dir\\', { naive }).length).toBeGreaterThan(0)
      expect(problemsWith('C:\\Users\\org name\\', { naive }).length).toBeGreaterThan(0)
    })

    it('flag a quoter that leaves arguments bare', () => {
      const bare = (a) => a
      expect(problemsWith('My Org', { bare }).length).toBeGreaterThan(0)
      expect(problemsWith('a&b', { bare }).length).toBeGreaterThan(0)
    })

    it('flag a quoter that accepts what cannot be quoted safely', () => {
      const lax = (a) => `"${a}"`
      for (const input of ['50%off', 'hi!', 'say "x"', 'a\nb']) {
        expect(problemsWith(input, { lax }).length).toBeGreaterThan(0)
      }
    })

    it('flag copies that disagree', () => {
      expect(problemsWith('My Org', { one: (a) => `"${a}"`, two: (a) => `"${a}" ` })).not.toEqual([])
    })
  })
})
