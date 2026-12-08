import fs from 'fs'
import os from 'os'
import path from 'path'
import { getImportsAndDeclarations } from '../../../src/converter/scriptHandlers/Header.js'

describe('getImportsAndDeclarations', () => {
  it('returns the shared preamble with the config helper and CLI org login hook', () => {
    const output = getImportsAndDeclarations()

    expect(output).toContain("import { test, expect } from '@playwright/test';")
    expect(output).toContain('const config = {')
    expect(output).toContain('SALESFORCE_UI_SCRIPT_RECORDER_')
    expect(output).toContain('async function loginViaSalesforceCliOrg(page)')
    expect(output).toContain('function extractUrl(text)')
    expect(output).toContain('test.beforeEach(async ({ page }) => {')
  })
})

// On Windows `sf` is a .cmd shim that Node can only launch through cmd.exe, so
// the generated spec carries its own copy of the launcher. Its behavior is run
// for real in sf-cli.process.test.js and its quoting is checked against Windows
// parsing in sf-cli.windows-quoting.test.js; these only pin the shape that has to
// survive the template string.
describe('generated Salesforce CLI launcher', () => {
  const output = getImportsAndDeclarations()

  it('runs sf through one helper, with a quoting step for Windows', () => {
    expect(output).toContain("import { execFile, exec } from 'child_process';")
    expect(output).toContain('function quoteWindowsArg(arg)')
    expect(output).toContain('async function runSf(args)')
    expect(output).toContain("await runSf(['org', 'open', '-o', org, '--url-only'])")
    expect(output).toContain('NoDefaultCurrentDirectoryInExePath')
  })

  it('never uses the shell-with-arguments form that Node 24 deprecates (DEP0190)', () => {
    // (the comment explaining why mentions it, so look at code lines only)
    const code = output.replace(/^\s*\/\/.*$/gm, '')
    expect(code).not.toMatch(/shell:\s*true/)
  })

  it('keeps its regexes and escapes intact through the template string', () => {
    expect(output).toContain('/["%!\\x00-\\x1f]/.test(arg)')
    expect(output).toContain('/^[\\w.:@/+-]+$/.test(arg)')
    expect(output).toContain('arg.replace(/\\\\+$/, (m) => m + m)')
  })
})

// The login helper's source, run here with child_process stubbed out so both
// platform branches can be driven from any host: the part of the preamble from
// loginViaSalesforceCliOrg to just before test.beforeEach is cut out, put in a
// module after stand-ins for the two promisified child_process calls, and
// required. The real thing, against a real launcher, is sf-cli.process.test.js.
describe('generated login helper with child_process stubbed', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  let tempDir
  let helper

  beforeAll(() => {
    const header = getImportsAndDeclarations()
    const start = header.indexOf('async function loginViaSalesforceCliOrg(page)')
    const end = header.indexOf('test.beforeEach(')
    if (start < 0 || end < start) throw new Error('the login helper moved in the generated preamble')
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'generated-login-'))
    const file = path.join(tempDir, 'login-helper.cjs')
    fs.writeFileSync(
      file,
      `const calls = []
let outcome
const respond = () => (outcome.reject ? Promise.reject(outcome.reject) : Promise.resolve(outcome.resolve))
const execFileAsync = (...args) => { calls.push({ via: 'execFile', args }); return respond() }
const execAsync = (...args) => { calls.push({ via: 'exec', args }); return respond() }
${header.slice(start, end)}
module.exports = {
  loginViaSalesforceCliOrg,
  calls,
  willResolve(value) { calls.length = 0; outcome = { resolve: value } },
  willReject(err) { calls.length = 0; outcome = { reject: err } },
}
`
    )
    helper = require(file)
  })
  afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }))

  const setPlatform = (value) => Object.defineProperty(process, 'platform', { value, configurable: true })
  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform)
    delete process.env.SALESFORCE_UI_SCRIPT_RECORDER_ORG
  })

  const SF_OUTPUT = { stdout: 'Access org 00Dxx with the following URL: https://x.my.salesforce.com/secur/frontdoor.jsp?sid=T\n' }
  const NOT_RECOGNIZED = "'sf' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n"
  const login = async (org = 'My Org') => {
    process.env.SALESFORCE_UI_SCRIPT_RECORDER_ORG = org
    const page = { goto: jest.fn() }
    await helper.loginViaSalesforceCliOrg(page)
    return page
  }

  it('does nothing without an org configured', async () => {
    helper.willResolve(SF_OUTPUT)
    const page = { goto: jest.fn() }
    delete process.env.SALESFORCE_UI_SCRIPT_RECORDER_ORG

    await helper.loginViaSalesforceCliOrg(page)

    expect(helper.calls).toEqual([])
    expect(page.goto).not.toHaveBeenCalled()
  })

  describe('off Windows', () => {
    beforeEach(() => setPlatform('linux'))

    it('runs sf directly with the arguments as an array', async () => {
      helper.willResolve(SF_OUTPUT)

      const page = await login('My Org')

      expect(helper.calls).toEqual([{ via: 'execFile', args: ['sf', ['org', 'open', '-o', 'My Org', '--url-only']] }])
      expect(page.goto).toHaveBeenCalledWith('https://x.my.salesforce.com/secur/frontdoor.jsp?sid=T')
    })

    it('says the CLI is missing on ENOENT', async () => {
      helper.willReject(Object.assign(new Error('spawn sf ENOENT'), { code: 'ENOENT' }))

      await expect(login()).rejects.toThrow('Salesforce CLI ("sf") not found on PATH')
    })

    it('does not mistake the Windows wording for a missing CLI', async () => {
      const err = Object.assign(new Error('Command failed'), { code: 1, stderr: NOT_RECOGNIZED })
      helper.willReject(err)

      await expect(login()).rejects.toBe(err)
    })
  })

  describe('on Windows (sf is a .cmd shim)', () => {
    beforeEach(() => setPlatform('win32'))

    it('runs one quoted command string through exec, not execFile', async () => {
      helper.willResolve(SF_OUTPUT)

      const page = await login('My Org')

      expect(helper.calls).toHaveLength(1)
      const [{ via, args: [command, options] }] = helper.calls
      expect(via).toBe('exec')
      expect(command).toBe('sf org open -o "My Org" --url-only')
      expect(options.windowsHide).toBe(true)
      expect(options.shell).toBeUndefined()
      expect(page.goto).toHaveBeenCalledWith('https://x.my.salesforce.com/secur/frontdoor.jsp?sid=T')
    })

    it("doesn't let a stray sf.cmd in the working directory shadow the CLI, and leaves this process's env alone", async () => {
      helper.willResolve(SF_OUTPUT)
      const before = process.env.NoDefaultCurrentDirectoryInExePath
      delete process.env.NoDefaultCurrentDirectoryInExePath
      try {
        await login()
        expect(helper.calls[0].args[1].env.NoDefaultCurrentDirectoryInExePath).toBe('1')
        expect(process.env.NoDefaultCurrentDirectoryInExePath).toBeUndefined()
      } finally {
        if (before !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = before
      }
    })

    it.each([
      ['Prod & QA', 'sf org open -o "Prod & QA" --url-only'],
      ['dir\\', 'sf org open -o "dir\\\\" --url-only'],
      ['plain-alias', 'sf org open -o plain-alias --url-only']
    ])('quotes the org %j for cmd.exe', async (org, expected) => {
      helper.willResolve(SF_OUTPUT)

      await login(org)

      expect(helper.calls[0].args[0]).toBe(expected)
    })

    it.each(['50%off', 'wow!', 'say "x"', 'two\nlines'])('refuses the org %j before running anything', async (org) => {
      helper.willResolve(SF_OUTPUT)

      await expect(login(org)).rejects.toThrow('Unsupported character in Salesforce CLI argument')
      expect(helper.calls).toEqual([])
    })

    it("says the CLI is missing on cmd.exe's own error for sf", async () => {
      helper.willReject(Object.assign(new Error('Command failed'), { code: 1, stderr: NOT_RECOGNIZED }))

      await expect(login()).rejects.toThrow('Salesforce CLI ("sf") not found on PATH')
    })

    it('says the CLI is missing on exit code 9009, whatever the language of the message', async () => {
      helper.willReject(Object.assign(new Error('Command failed'), { code: 9009, stderr: 'Der Befehl "sf" ist entweder falsch geschrieben' }))

      await expect(login()).rejects.toThrow('Salesforce CLI ("sf") not found on PATH')
    })

    it("passes sf's own failures through, even ones that say not found", async () => {
      const err = Object.assign(new Error('Command failed'), { code: 1, stderr: 'Error (NamedOrgNotFoundError): Org not found' })
      helper.willReject(err)

      await expect(login()).rejects.toBe(err)
    })

    it("doesn't take another command's cmd.exe error for a missing sf", async () => {
      const err = Object.assign(new Error('Command failed'), {
        code: 1,
        stderr: "'node' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n"
      })
      helper.willReject(err)

      await expect(login()).rejects.toBe(err)
    })
  })

  it('reports output without a URL', async () => {
    setPlatform('linux')
    helper.willResolve({ stdout: 'nothing useful here' })

    await expect(login('My Org')).rejects.toThrow('"sf org open -o My Org --url-only" did not return a URL')
  })
})

// The generated spec file is self-contained (no import of recorder-cli's own
// sf-cli.js), so extractUrl's logic is duplicated inline in the template
// above. Pull that function's source back out and run it directly to verify
// the actual runtime behavior, not just that the string is present.
describe('generated extractUrl', () => {
  function loadExtractUrl() {
    const output = getImportsAndDeclarations()
    const match = output.match(/function extractUrl\(text\) \{[\s\S]*?\n\}/)
    return new Function(`${match[0]}; return extractUrl;`)()
  }

  it('extracts the url from plain-text CLI output', () => {
    const extractUrl = loadExtractUrl()
    const stdout = 'Access org 00Dxx as user a@b.com with the following URL: https://x.my.salesforce.com/secur/frontdoor.jsp?sid=TOKEN\n'
    expect(extractUrl(stdout)).toBe('https://x.my.salesforce.com/secur/frontdoor.jsp?sid=TOKEN')
  })

  it('takes the last url when an unrelated docs link appears earlier in a warning banner', () => {
    const extractUrl = loadExtractUrl()
    const stdout =
      'For more info see https://developer.salesforce.com/docs/some-page.htm\n' +
      'Access org 00Dxx as user a@b.com with the following URL: https://x.my.salesforce.com/secur/frontdoor.jsp?sid=TOKEN\n'
    expect(extractUrl(stdout)).toBe('https://x.my.salesforce.com/secur/frontdoor.jsp?sid=TOKEN')
  })

  it('returns null when no url can be found', () => {
    const extractUrl = loadExtractUrl()
    expect(extractUrl('no links here')).toBeNull()
    expect(extractUrl('')).toBeNull()
  })
})
