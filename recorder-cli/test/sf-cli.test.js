jest.mock('child_process', () => ({ execFile: jest.fn(), exec: jest.fn() }))

import { execFile, exec } from 'child_process'
import { listOrgs, getFrontdoorUrl, sanitizeFrontdoor, quoteWindowsArg } from '../src/sf-cli.js'

function respondWith(stdout, { err = null, stderr = '' } = {}) {
  execFile.mockImplementation((cmd, args, opts, cb) => {
    cb(err, stdout, stderr)
  })
}

// The wrapper branches on process.platform, so each test pins the platform it
// means to exercise instead of inheriting whichever OS runs the suite.
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
function setPlatform(value) {
  Object.defineProperty(process, 'platform', { value })
}
beforeEach(() => setPlatform('linux'))
afterEach(() => Object.defineProperty(process, 'platform', realPlatform))

describe('sf-cli', () => {
  afterEach(() => {
    execFile.mockReset()
  })

  describe('listOrgs', () => {
    it('flattens org buckets, dedupes by username, and skips disconnected orgs', async () => {
      respondWith(
        JSON.stringify({
          status: 0,
          result: {
            nonScratchOrgs: [
              { username: 'a@x.com', alias: 'A', instanceUrl: 'https://a', connectedStatus: 'Connected', isScratch: false, isSandbox: false }
            ],
            scratchOrgs: [
              { username: 'a@x.com', alias: 'A-dup', instanceUrl: 'https://a', connectedStatus: 'Connected' },
              { username: 'b@x.com', instanceUrl: 'https://b', connectedStatus: 'Connected', isScratch: true }
            ],
            other: [{ username: 'c@x.com', instanceUrl: 'https://c', connectedStatus: 'Disconnected' }]
          }
        })
      )

      const orgs = await listOrgs()

      expect(orgs).toEqual([
        { username: 'a@x.com', alias: 'A', instanceUrl: 'https://a', isScratch: false, isSandbox: false },
        { username: 'b@x.com', alias: null, instanceUrl: 'https://b', isScratch: true, isSandbox: false }
      ])
    })

    it('tolerates missing bucket keys and skips over text preceding the JSON payload', async () => {
      respondWith('Warning: an update is available\n' + JSON.stringify({ status: 0, result: {} }))

      expect(await listOrgs()).toEqual([])
    })

    it('rejects when the sf CLI is not installed', async () => {
      respondWith('', { err: Object.assign(new Error('not found'), { code: 'ENOENT' }) })

      await expect(listOrgs()).rejects.toThrow(/Salesforce CLI \("sf"\) not found on PATH/)
    })

    it('does not read cmd.exe wording as "sf not found" off Windows', async () => {
      respondWith('', {
        err: Object.assign(new Error('boom'), { code: 1 }),
        stderr: "'sf' is not recognized as an internal or external command"
      })

      await expect(listOrgs()).rejects.toThrow(/Failed to parse output.*boom/)
    })

    it('rejects with the CLI-provided message when the JSON payload reports a failure status', async () => {
      respondWith(JSON.stringify({ status: 1, message: 'org list failed' }))

      await expect(listOrgs()).rejects.toThrow('org list failed')
    })

    it('rejects with a generic message when a failure status has no message', async () => {
      respondWith(JSON.stringify({ status: 1 }))

      await expect(listOrgs()).rejects.toThrow(/failed \(status 1\)/)
    })

    it('rejects using the underlying error message when no JSON can be parsed', async () => {
      respondWith('totally not json', { err: new Error('boom') })

      await expect(listOrgs()).rejects.toThrow(/Failed to parse output.*boom/)
    })

    it('rejects using stderr when there is no error object but stdout has no JSON', async () => {
      respondWith('nothing here', { stderr: 'some stderr output' })

      await expect(listOrgs()).rejects.toThrow(/Failed to parse output.*some stderr output/)
    })

    it('rejects with "no JSON found" when there is no error, no stderr, and no parseable JSON', async () => {
      respondWith('')

      await expect(listOrgs()).rejects.toThrow(/no JSON found/)
    })

    it('rejects when the JSON braces are present but the content between them is invalid', async () => {
      respondWith('{not: valid, json}')

      await expect(listOrgs()).rejects.toThrow(/no JSON found/)
    })
  })

  describe('getFrontdoorUrl', () => {
    it('requires an org username or alias', async () => {
      await expect(getFrontdoorUrl()).rejects.toThrow('getFrontdoorUrl() requires an org username or alias')
      expect(execFile).not.toHaveBeenCalled()
    })

    it('requests a url-only frontdoor link for the given org', async () => {
      respondWith('Access org 00Dxx as user a@b.com with the following URL: https://org.my.salesforce.com/secur/frontdoor.jsp?sid=TOKEN\n')

      const url = await getFrontdoorUrl('myOrgAlias')

      expect(url).toBe('https://org.my.salesforce.com/secur/frontdoor.jsp?sid=TOKEN')
      const [, args] = execFile.mock.calls[0]
      expect(args).toEqual(['org', 'open', '-o', 'myOrgAlias', '--url-only'])
      expect(exec).not.toHaveBeenCalled() // no shell off Windows
    })

    it('includes a --path argument when a landing path is requested', async () => {
      respondWith('Access org 00Dxx as user a@b.com with the following URL: https://org.my.salesforce.com/frontdoor?sid=TOKEN\n')

      await getFrontdoorUrl('myOrgAlias', { path: '/lightning/page' })

      const [, args] = execFile.mock.calls[0]
      expect(args).toEqual(['org', 'open', '-o', 'myOrgAlias', '--url-only', '--path', '/lightning/page'])
    })

    it('takes the last url when an unrelated docs link appears earlier in a warning banner', async () => {
      respondWith(
        'For more info see https://developer.salesforce.com/docs/some-page.htm\n' +
          'Access org 00Dxx as user a@b.com with the following URL: https://org.my.salesforce.com/secur/frontdoor.jsp?sid=TOKEN\n'
      )

      const url = await getFrontdoorUrl('myOrgAlias')

      expect(url).toBe('https://org.my.salesforce.com/secur/frontdoor.jsp?sid=TOKEN')
    })

    it('extracts the url even when the CLI exits non-zero on an unrelated warning', async () => {
      respondWith('Access org 00Dxx as user a@b.com with the following URL: https://org.my.salesforce.com/secur/frontdoor.jsp?sid=TOKEN\n', {
        err: new Error('exit code 1')
      })

      const url = await getFrontdoorUrl('myOrgAlias')

      expect(url).toBe('https://org.my.salesforce.com/secur/frontdoor.jsp?sid=TOKEN')
    })

    it('throws when the CLI succeeds but returns no url', async () => {
      respondWith('Access org 00Dxx as user a@b.com')

      await expect(getFrontdoorUrl('myOrgAlias')).rejects.toThrow(/did not return a URL/)
    })

    it('rejects when the sf CLI is not installed', async () => {
      respondWith('', { err: Object.assign(new Error('not found'), { code: 'ENOENT' }) })

      await expect(getFrontdoorUrl('myOrgAlias')).rejects.toThrow(/Salesforce CLI \("sf"\) not found on PATH/)
    })
  })

  describe('sanitizeFrontdoor', () => {
    it('strips the session token, keeping only the retURL destination', () => {
      const frontdoor = 'https://org.my.salesforce.com/secur/frontdoor.jsp?sid=SECRET_TOKEN&retURL=%2Flightning%2Fpage'
      expect(sanitizeFrontdoor(frontdoor)).toBe('https://org.my.salesforce.com/lightning/page')
    })

    it('falls back to the origin when there is no retURL', () => {
      const frontdoor = 'https://org.my.salesforce.com/secur/frontdoor.jsp?sid=SECRET_TOKEN'
      expect(sanitizeFrontdoor(frontdoor)).toBe('https://org.my.salesforce.com/')
    })

    it('returns the original string unchanged when it is not a valid URL', () => {
      expect(sanitizeFrontdoor('not-a-url')).toBe('not-a-url')
    })
  })
})

describe('quoteWindowsArg', () => {
  it.each([
    ['org', 'org'],
    ['--url-only', '--url-only'],
    ['user@example.com', 'user@example.com'],
    ['/lightning/page', '/lightning/page'],
    ['My Org', '"My Org"'],
    ['', '""'],
    ['Prod & QA', '"Prod & QA"'],
    ['a^b|c<d>e(f)', '"a^b|c<d>e(f)"'],
    ["o'brien@example.com", '"o\'brien@example.com"'],
    ['/lightning/o/Account/list?filterName=Recent#top', '"/lightning/o/Account/list?filterName=Recent#top"'],
    // Backslashes only matter right before the closing quote, where the
    // program's argv parser would read them as escaping it: those are doubled.
    ['C:\\keep\\inner', '"C:\\keep\\inner"'],
    ['dir\\', '"dir\\\\"'],
    ['C:\\my dir\\', '"C:\\my dir\\\\"'],
    ['two\\\\', '"two\\\\\\\\"']
  ])('quotes %j as %s', (arg, expected) => {
    expect(quoteWindowsArg(arg)).toBe(expected)
  })

  // cmd.exe expands % (and ! under delayed expansion) even inside quotes, a
  // double quote ends the quoting, and a CR/LF ends the command — none of these
  // can be quoted reliably, so they are refused instead.
  it.each([
    ['a double quote', 'x" & calc & "'],
    ['a percent sign', '%PATH%'],
    ['a percent-encoded URL', '/lightning/page?ws=%2Flightning%2Fr'],
    ['an exclamation mark', 'hello!'],
    ['a newline', 'a\nb'],
    ['a carriage return', 'a\rb'],
    ['a tab', 'a\tb'],
    ['a NUL', 'a\0b']
  ])('refuses %s', (_name, arg) => {
    expect(() => quoteWindowsArg(arg)).toThrow(/Unsupported character/)
  })
})

describe('sf-cli on Windows (sf is a .cmd shim)', () => {
  const frontdoor =
    'Access org 00Dxx as user a@b.com with the following URL: https://org.my.salesforce.com/secur/frontdoor.jsp?sid=TOKEN\n'

  beforeEach(() => setPlatform('win32'))
  afterEach(() => {
    exec.mockReset()
    execFile.mockReset()
  })

  function respondWithExec(stdout, { err = null, stderr = '' } = {}) {
    exec.mockImplementation((command, opts, cb) => cb(err, stdout, stderr))
  }

  it('runs sf as one pre-quoted command through exec(), so cmd.exe resolves sf.cmd', async () => {
    respondWithExec(JSON.stringify({ status: 0, result: {} }))

    await listOrgs()

    expect(execFile).not.toHaveBeenCalled()
    const [command, options] = exec.mock.calls[0]
    expect(command).toBe('sf org list --json')
    // exec() supplies the shell itself; execFile(..., args, { shell: true }) would
    // instead trip Node 24's DEP0190 warning (and escapes nothing either).
    expect(options.shell).toBeUndefined()
    expect(options.windowsHide).toBe(true)
    expect(options.maxBuffer).toBe(10 * 1024 * 1024)
  })

  it("keeps cmd.exe from looking in the working directory first, without changing this process's own env", async () => {
    respondWithExec(JSON.stringify({ status: 0, result: {} }))
    // Start without it: some environments already export it, which would make
    // this pass even if the wrapper never set it.
    const saved = process.env.NoDefaultCurrentDirectoryInExePath
    delete process.env.NoDefaultCurrentDirectoryInExePath
    try {
      await listOrgs()

      expect(exec.mock.calls[0][1].env.NoDefaultCurrentDirectoryInExePath).toBe('1')
      expect(process.env.NoDefaultCurrentDirectoryInExePath).toBeUndefined()
    } finally {
      if (saved !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = saved
    }
  })

  it('quotes aliases and landing paths that need it, and leaves plain ones alone', async () => {
    respondWithExec(frontdoor)

    await getFrontdoorUrl('myOrgAlias')
    await getFrontdoorUrl('My Org')
    await getFrontdoorUrl('a@b.com', { path: '/lightning/o/Account/list?filterName=Recent&x=1#top' })

    expect(exec.mock.calls[0][0]).toBe('sf org open -o myOrgAlias --url-only')
    expect(exec.mock.calls[1][0]).toBe('sf org open -o "My Org" --url-only')
    expect(exec.mock.calls[2][0]).toBe(
      'sf org open -o a@b.com --url-only --path "/lightning/o/Account/list?filterName=Recent&x=1#top"'
    )
  })

  it.each([
    ['a double quote', { alias: 'a" & calc & "' }],
    ['a percent sign', { alias: '%USERNAME%' }],
    ['an exclamation mark', { alias: 'org!' }],
    ['a line break', { alias: 'org\ncalc' }],
    ['a percent-encoded landing path', { alias: 'myOrg', path: '/lightning/page?ws=%2Flightning%2Fr' }]
  ])('refuses %s rather than handing it to cmd.exe', async (_name, { alias, path }) => {
    await expect(getFrontdoorUrl(alias, path ? { path } : {})).rejects.toThrow(/Unsupported character/)
    expect(exec).not.toHaveBeenCalled()
  })

  describe('detecting a missing CLI', () => {
    it("reports sf not found when cmd.exe says 'sf' is not recognized", async () => {
      respondWithExec('', {
        err: Object.assign(new Error('Command failed: sf org list --json'), { code: 1 }),
        stderr: "'sf' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n"
      })

      await expect(listOrgs()).rejects.toThrow(/Salesforce CLI \("sf"\) not found on PATH/)
      await expect(getFrontdoorUrl('myOrg')).rejects.toThrow(/Salesforce CLI \("sf"\) not found on PATH/)
    })

    it('reports sf not found on exit code 9009, which does not depend on the Windows language', async () => {
      respondWithExec('', {
        err: Object.assign(new Error('Command failed'), { code: 9009 }),
        stderr: 'Der Befehl "sf" ist entweder falsch geschrieben ...'
      })

      await expect(listOrgs()).rejects.toThrow(/Salesforce CLI \("sf"\) not found on PATH/)
    })

    it("does not mistake sf's own failure for a missing CLI", async () => {
      // sf ran and said "not found" itself: the install hint would be wrong.
      respondWithExec(JSON.stringify({ status: 1, message: 'Org not found' }), {
        err: Object.assign(new Error('Command failed'), { code: 1 }),
        stderr: 'Error: Org not found'
      })
      await expect(listOrgs()).rejects.toThrow('Org not found')

      respondWithExec('', {
        err: Object.assign(new Error('Command failed'), { code: 1 }),
        stderr: 'Error: Org not found'
      })
      await expect(getFrontdoorUrl('nope')).rejects.toThrow(/did not return a URL/)
    })

    it("does not mistake another command's cmd.exe error for a missing CLI", async () => {
      // e.g. the sf.cmd shim failing to find node: cmd's wording, but not about "sf".
      respondWithExec('', {
        err: Object.assign(new Error('Command failed'), { code: 1 }),
        stderr: "'node' is not recognized as an internal or external command"
      })

      await expect(listOrgs()).rejects.toThrow(/Failed to parse output/)
    })

    it('falls back to the generic parse error on a localized cmd.exe message (documented limitation)', async () => {
      respondWithExec('', {
        err: Object.assign(new Error('Command failed'), { code: 1 }),
        stderr: 'Der Befehl "sf" ist entweder falsch geschrieben oder konnte nicht gefunden werden.'
      })

      await expect(listOrgs()).rejects.toThrow(/Failed to parse output/)
    })
  })
})
