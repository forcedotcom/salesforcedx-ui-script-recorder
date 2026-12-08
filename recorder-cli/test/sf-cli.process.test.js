// Real-process checks of the Salesforce CLI wrappers. A fake `sf` (see
// helpers/fakeSf.js) sits behind the same kind of launcher the real CLI has on
// each platform (a `sf.cmd` batch shim on Windows, a script elsewhere) on a PATH
// of its own, and each wrapper runs against it in a separate Node process. The
// unit tests mock child_process, so they can't tell whether `sf` really gets
// found and launched, which is exactly what failed on Windows (issue #33).
//
// What runs is whatever the host platform is: the plain execFile path on
// macOS/Linux, the cmd.exe path on Windows. The extension's copy and the
// generated spec's copy are exercised here too, so all three stay in step.
import fs from 'fs'
import path from 'path'
import { getImportsAndDeclarations } from '../src/converter/scriptHandlers/Header.js'
import { installFakeSf, isRunning, runGeneratedSpec, runWrapper } from './helpers/fakeSf.js'

jest.setTimeout(120000)

const IS_WINDOWS = process.platform === 'win32'
const itOnWindows = IS_WINDOWS ? it : it.skip

const CLI = { kind: 'esm', modulePath: path.resolve(__dirname, '../src/sf-cli.js') }
const EXTENSION = { kind: 'cjs', modulePath: path.resolve(__dirname, '../../vscode-extension/sf-cli.js') }

const NOT_FOUND = 'Salesforce CLI ("sf") not found on PATH'
const FRONTDOOR = 'https://fake.my.salesforce.com/secur/frontdoor.jsp?sid=FAKE_TOKEN'
const FAKE_ORG = {
  username: 'fake@example.com',
  alias: 'fake',
  instanceUrl: 'https://fake.my.salesforce.com',
  isScratch: false,
  isSandbox: false
}
const NO_SUCH_ORG = 'No authorization information found for nobody@example.com.'

// Awkward for a shell, but fine as an argument to sf: each must reach it as one
// argument, unchanged.
const AWKWARD = [
  'My Org',
  'Prod & QA',
  "o'brien@example.com",
  'a^b|c<d>e',
  '(parens)',
  'semi;colon',
  'dir\\',
  'C:\\Users\\me\\org name\\',
  'tail\\\\',
  'ünï.cödé@example.com'
]
// Characters cmd.exe expands or breaks on even inside quotes. On Windows they
// are refused before anything runs; elsewhere there is no shell, so they pass.
const UNQUOTABLE = ['50%off', 'wow!', 'say "x"', 'two\nlines']
const REFUSED = 'Unsupported character in Salesforce CLI argument'

let fake
beforeEach(() => {
  fake = installFakeSf()
})
afterEach(() => fake.cleanup())

const fakeEnv = (extra = {}) => ({ FAKE_SF_LOG: fake.log, FAKE_SF_PIDFILE: fake.pidFile, ...extra })
const withSf = (extra) => ({ pathDirs: [fake.binDir], env: fakeEnv(extra), cwd: fake.dir })
const withoutSf = () => ({ pathDirs: [fake.emptyDir], env: fakeEnv(), cwd: fake.dir })

describe.each([
  ['recorder-cli', CLI, 'listOrgs'],
  ['vscode-extension', EXTENSION, 'listSalesforceCliOrgs']
])('%s sf-cli', (_name, impl, listFn) => {
  it('finds and runs the sf launcher on PATH', () => {
    const [result] = runWrapper({ ...impl, ...withSf(), calls: [{ fn: listFn }] })

    expect(result).toEqual({ ok: true, value: [FAKE_ORG] })
    expect(fake.calls()).toEqual([['org', 'list', '--json']])
  })

  it('says the CLI is missing when no sf is on PATH', () => {
    const [result] = runWrapper({ ...impl, ...withoutSf(), calls: [{ fn: listFn }] })

    expect(result.ok).toBe(false)
    expect(result.message).toContain(NOT_FOUND)
    expect(fake.calls()).toEqual([])
  })

  it("reports sf's own failure as that failure, not as a missing CLI", () => {
    const [result] = runWrapper({ ...impl, ...withSf({ FAKE_SF_MODE: 'fail' }), calls: [{ fn: listFn }] })

    expect(result).toEqual({ ok: false, message: NO_SUCH_ORG })
    expect(fake.calls()).toEqual([['org', 'list', '--json']])
  })
})

describe('recorder-cli getFrontdoorUrl', () => {
  it('returns the URL sf prints, passing the org through as one unchanged argument', () => {
    const results = runWrapper({
      ...CLI,
      ...withSf(),
      calls: AWKWARD.map((org) => ({ fn: 'getFrontdoorUrl', args: [org] }))
    })

    expect(results).toEqual(AWKWARD.map(() => ({ ok: true, value: FRONTDOOR })))
    expect(fake.calls()).toEqual(AWKWARD.map((org) => ['org', 'open', '-o', org, '--url-only']))
  })

  it('passes --path through as one unchanged argument', () => {
    const landing = '/lightning/o/Account/list?filterName=Recent&q=a b#frag'
    const [result] = runWrapper({
      ...CLI,
      ...withSf(),
      calls: [{ fn: 'getFrontdoorUrl', args: ['My Org', { path: landing }] }]
    })

    expect(result).toEqual({ ok: true, value: FRONTDOOR })
    expect(fake.calls()).toEqual([['org', 'open', '-o', 'My Org', '--url-only', '--path', landing]])
  })

  it(IS_WINDOWS ? 'refuses characters cmd.exe cannot be told to take literally, before running anything' : 'has no shell to protect from them, so passes them through', () => {
    const results = runWrapper({
      ...CLI,
      ...withSf(),
      calls: UNQUOTABLE.map((org) => ({ fn: 'getFrontdoorUrl', args: [org] }))
    })

    if (IS_WINDOWS) {
      for (const result of results) {
        expect(result.ok).toBe(false)
        expect(result.message).toContain(REFUSED)
      }
      expect(fake.calls()).toEqual([])
    } else {
      expect(results).toEqual(UNQUOTABLE.map(() => ({ ok: true, value: FRONTDOOR })))
      expect(fake.calls()).toEqual(UNQUOTABLE.map((org) => ['org', 'open', '-o', org, '--url-only']))
    }
  })

  it('says the CLI is missing when no sf is on PATH', () => {
    const [result] = runWrapper({ ...CLI, ...withoutSf(), calls: [{ fn: 'getFrontdoorUrl', args: ['My Org'] }] })

    expect(result.ok).toBe(false)
    expect(result.message).toContain(NOT_FOUND)
  })

  it('reports a failing `sf org open` as a missing URL, not as a missing CLI', () => {
    const [result] = runWrapper({ ...CLI, ...withSf({ FAKE_SF_MODE: 'fail' }), calls: [{ fn: 'getFrontdoorUrl', args: ['nobody'] }] })

    expect(result.ok).toBe(false)
    expect(result.message).toContain('did not return a URL')
    expect(result.message).not.toContain(NOT_FOUND)
  })
})

describe('vscode-extension loginToNewOrgViaCli', () => {
  it('runs `sf org login web`, passing the login host through as one unchanged argument', () => {
    const host = 'https://login.example.com/a b&c|d^e(f)'
    const [result] = runWrapper({
      ...EXTENSION,
      ...withSf(),
      calls: [{ fn: 'loginToNewOrgViaCli', args: [null, { instanceUrl: host }] }]
    })

    expect(result).toEqual({
      ok: true,
      value: { username: 'new@example.com', alias: 'new', instanceUrl: 'https://new.my.salesforce.com' }
    })
    expect(fake.calls()).toEqual([['org', 'login', 'web', '--instance-url', host, '--json']])
  })

  it('refuses or passes unquotable characters the same way the CLI does', () => {
    const [result] = runWrapper({
      ...EXTENSION,
      ...withSf(),
      calls: [{ fn: 'loginToNewOrgViaCli', args: [null, { instanceUrl: 'https://x.example.com/?a=50%25' }] }]
    })

    if (IS_WINDOWS) {
      expect(result.ok).toBe(false)
      expect(result.message).toContain(REFUSED)
      expect(fake.calls()).toEqual([])
    } else {
      expect(result.ok).toBe(true)
      expect(fake.calls()).toEqual([['org', 'login', 'web', '--instance-url', 'https://x.example.com/?a=50%25', '--json']])
    }
  })

  it('cancelling ends the login and the sf process behind the launcher', () => {
    // The fake sf records its pid once it is running and then waits, like a
    // login waiting for the browser; the harness cancels as soon as it sees that.
    const [result] = runWrapper({
      ...EXTENSION,
      ...withSf({ FAKE_SF_MODE: 'hang' }),
      cancelOnFile: fake.pidFile,
      timeout: 30000,
      calls: [{ fn: 'loginToNewOrgViaCli', withCancelToken: true }]
    })

    expect(result).toEqual({ ok: false, message: 'Login cancelled.' })
    const pid = Number(fs.readFileSync(fake.pidFile, 'utf8'))
    expect(pid).toBeGreaterThan(0)
    expect(isRunning(pid)).toBe(false)
  })
})

describe('generated spec login helper', () => {
  const run = (orgs, where) => runGeneratedSpec({ header: getImportsAndDeclarations(), orgs, workDir: fake.dir, ...where })

  it('goes to the URL sf prints, passing the org through as one unchanged argument', () => {
    const results = run(AWKWARD, withSf())

    expect(results).toEqual(AWKWARD.map(() => ({ ok: true, visited: [FRONTDOOR] })))
    expect(fake.calls()).toEqual(AWKWARD.map((org) => ['org', 'open', '-o', org, '--url-only']))
  })

  it(IS_WINDOWS ? 'refuses characters cmd.exe cannot be told to take literally, before running anything' : 'has no shell to protect from them, so passes them through', () => {
    const results = run(UNQUOTABLE, withSf())

    if (IS_WINDOWS) {
      for (const result of results) {
        expect(result.ok).toBe(false)
        expect(result.message).toContain(REFUSED)
      }
      expect(fake.calls()).toEqual([])
    } else {
      expect(results).toEqual(UNQUOTABLE.map(() => ({ ok: true, visited: [FRONTDOOR] })))
      expect(fake.calls()).toEqual(UNQUOTABLE.map((org) => ['org', 'open', '-o', org, '--url-only']))
    }
  })

  it('says the CLI is missing when no sf is on PATH', () => {
    const [result] = run(['My Org'], withoutSf())

    expect(result.ok).toBe(false)
    expect(result.message).toContain(NOT_FOUND)
  })

  it("reports sf's own failure, not a missing CLI", () => {
    const [result] = run(['nobody'], withSf({ FAKE_SF_MODE: 'fail' }))

    expect(result.ok).toBe(false)
    expect(result.message).toContain(NO_SUCH_ORG)
    expect(result.message).not.toContain(NOT_FOUND)
  })
})

describe('a stray sf.cmd in the working directory', () => {
  // cmd.exe looks in the current directory before PATH; the wrappers opt out so
  // a decoy there can't stand in for the real CLI. Only meaningful on Windows.
  function decoyIn(dir) {
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'sf.cmd'), '@echo off\r\necho ran> "%~dp0decoy-ran.txt"\r\nexit /b 3\r\n')
    return path.join(dir, 'decoy-ran.txt')
  }

  itOnWindows('is not run in place of the real CLI by the CLI or the extension', () => {
    const decoyDir = path.join(fake.dir, 'decoy')
    const marker = decoyIn(decoyDir)

    for (const [impl, listFn] of [[CLI, 'listOrgs'], [EXTENSION, 'listSalesforceCliOrgs']]) {
      const [result] = runWrapper({ ...impl, ...withSf(), cwd: decoyDir, calls: [{ fn: listFn }] })
      expect(result).toEqual({ ok: true, value: [FAKE_ORG] })
    }
    expect(fs.existsSync(marker)).toBe(false)
  })

  itOnWindows('is not run in place of the real CLI by a generated spec', () => {
    const decoyDir = path.join(fake.dir, 'decoy')
    const marker = decoyIn(decoyDir)

    const [result] = runGeneratedSpec({
      header: getImportsAndDeclarations(),
      orgs: ['My Org'],
      workDir: fake.dir,
      ...withSf(),
      cwd: decoyDir
    })

    expect(result).toEqual({ ok: true, visited: [FRONTDOOR] })
    expect(fs.existsSync(marker)).toBe(false)
  })
})
