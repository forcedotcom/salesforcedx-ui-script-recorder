jest.mock('child_process', () => ({ execFile: jest.fn(), exec: jest.fn() }))
jest.mock('../resolve-node', () => ({ getExtendedPath: jest.fn(() => '/mock/extended/path') }))

const { execFile, exec } = require('child_process')
const { listSalesforceCliOrgs, loginToNewOrgViaCli, quoteWindowsArg } = require('../sf-cli')

function mockExecFile(err, stdout, stderr) {
  execFile.mockImplementation((cmd, args, opts, cb) => cb(err, stdout, stderr))
}

// The wrapper branches on process.platform, so each test pins the platform it
// means to exercise instead of inheriting whichever OS runs the suite.
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
function setPlatform(value) {
  Object.defineProperty(process, 'platform', { value })
}
beforeEach(() => setPlatform('linux'))
afterEach(() => Object.defineProperty(process, 'platform', realPlatform))

describe('listSalesforceCliOrgs', () => {
  afterEach(() => jest.clearAllMocks())

  it('rejects with a helpful message when sf is not installed', async () => {
    mockExecFile({ code: 'ENOENT' }, '', '')

    await expect(listSalesforceCliOrgs()).rejects.toThrow(/Salesforce CLI \("sf"\) not found/)
  })

  it('tells the user to restart VS Code, since a stale PATH produces the same symptom as a missing CLI', async () => {
    mockExecFile({ code: 'ENOENT' }, '', '')

    await expect(listSalesforceCliOrgs()).rejects.toThrow(/fully quit and reopen VS Code/)
  })

  it('does not read cmd.exe wording as "sf not found" off Windows', async () => {
    mockExecFile(
      Object.assign(new Error('boom'), { code: 1 }),
      '',
      "'sf' is not recognized as an internal or external command"
    )

    await expect(listSalesforceCliOrgs()).rejects.toThrow(/Failed to parse/)
  })

  it('rejects using the error message when output cannot be parsed and an error is present', async () => {
    mockExecFile(new Error('spawn failed'), 'not json', '')

    await expect(listSalesforceCliOrgs()).rejects.toThrow('spawn failed')
  })

  it('rejects using stderr when parsing fails and there is no error object', async () => {
    mockExecFile(null, 'not json', 'some stderr output')

    await expect(listSalesforceCliOrgs()).rejects.toThrow('some stderr output')
  })

  it('rejects with a generic message when parsing fails with no error and no stderr', async () => {
    mockExecFile(null, '', '')

    await expect(listSalesforceCliOrgs()).rejects.toThrow('no JSON found')
  })

  it('rejects when the output has an opening brace but no closing brace', async () => {
    mockExecFile(null, '{ unterminated', '')

    await expect(listSalesforceCliOrgs()).rejects.toThrow('no JSON found')
  })

  it('rejects when the braces are present but reversed', async () => {
    mockExecFile(null, '} {', '')

    await expect(listSalesforceCliOrgs()).rejects.toThrow('no JSON found')
  })

  it('rejects when the sliced text between the braces is not valid JSON', async () => {
    mockExecFile(null, '{not valid json}', '')

    await expect(listSalesforceCliOrgs()).rejects.toThrow('no JSON found')
  })

  it('rejects using parsed.message when the CLI reports a non-zero status', async () => {
    mockExecFile(null, JSON.stringify({ status: 1, message: 'auth expired' }), '')

    await expect(listSalesforceCliOrgs()).rejects.toThrow('auth expired')
  })

  it('rejects with a fallback message when a non-zero status has no message', async () => {
    mockExecFile(null, JSON.stringify({ status: 2 }), '')

    await expect(listSalesforceCliOrgs()).rejects.toThrow('sf org list failed (status 2)')
  })

  it('resolves to an empty array when result is missing entirely', async () => {
    mockExecFile(null, JSON.stringify({ status: 0 }), '')

    await expect(listSalesforceCliOrgs()).resolves.toEqual([])
  })

  it('dedupes orgs across buckets, drops disconnected orgs, and normalizes fields', async () => {
    const shared = {
      username: 'dup@example.com',
      alias: 'dup',
      instanceUrl: 'https://dup.my.salesforce.com',
      connectedStatus: 'Connected',
      isScratch: true
    }
    mockExecFile(null, JSON.stringify({
      status: 0,
      result: {
        nonScratchOrgs: [shared],
        scratchOrgs: [shared],
        sandboxes: [{
          username: 'sandbox@example.com',
          connectedStatus: 'Connected',
          instanceUrl: 'https://sandbox.my.salesforce.com',
          isSandbox: true
        }],
        other: [{
          username: 'disconnected@example.com',
          connectedStatus: 'Disconnected',
          instanceUrl: 'https://x.my.salesforce.com'
        }]
      }
    }), '')

    const orgs = await listSalesforceCliOrgs()

    expect(orgs).toEqual([
      { username: 'dup@example.com', alias: 'dup', instanceUrl: 'https://dup.my.salesforce.com', isScratch: true, isSandbox: false },
      { username: 'sandbox@example.com', alias: null, instanceUrl: 'https://sandbox.my.salesforce.com', isScratch: false, isSandbox: true }
    ])
  })

  it('passes an extended PATH env to execFile', async () => {
    mockExecFile(null, JSON.stringify({ status: 0, result: {} }), '')

    await listSalesforceCliOrgs()

    expect(execFile).toHaveBeenCalledWith(
      'sf',
      ['org', 'list', '--json'],
      expect.objectContaining({ env: expect.objectContaining({ PATH: '/mock/extended/path' }) }),
      expect.any(Function)
    )
    expect(exec).not.toHaveBeenCalled() // no shell off Windows
  })

})

describe('loginToNewOrgViaCli', () => {
  afterEach(() => jest.clearAllMocks())

  it('rejects with a helpful message when sf is not installed', async () => {
    mockExecFile({ code: 'ENOENT' }, '', '')

    await expect(loginToNewOrgViaCli()).rejects.toThrow(/Salesforce CLI \("sf"\) not found/)
  })

  it('rejects using the error message when output cannot be parsed and an error is present', async () => {
    mockExecFile(new Error('spawn failed'), 'not json', '')

    await expect(loginToNewOrgViaCli()).rejects.toThrow('spawn failed')
  })

  it('rejects using stderr when parsing fails and there is no error object', async () => {
    mockExecFile(null, 'not json', 'some stderr output')

    await expect(loginToNewOrgViaCli()).rejects.toThrow('some stderr output')
  })

  it('rejects with a generic message when parsing fails with no error and no stderr', async () => {
    mockExecFile(null, '', '')

    await expect(loginToNewOrgViaCli()).rejects.toThrow('no JSON found')
  })

  it('rejects using parsed.message when the CLI reports a non-zero status', async () => {
    mockExecFile(null, JSON.stringify({ status: 1, message: 'login failed' }), '')

    await expect(loginToNewOrgViaCli()).rejects.toThrow('login failed')
  })

  it('rejects with a fallback message when a non-zero status has no message', async () => {
    mockExecFile(null, JSON.stringify({ status: 2 }), '')

    await expect(loginToNewOrgViaCli()).rejects.toThrow('sf org login web failed (status 2)')
  })

  it('resolves with all-undefined fields when result is missing entirely', async () => {
    mockExecFile(null, JSON.stringify({ status: 0 }), '')

    await expect(loginToNewOrgViaCli()).resolves.toEqual({ username: undefined, alias: null, instanceUrl: undefined })
  })

  it('resolves with the newly authenticated org', async () => {
    mockExecFile(null, JSON.stringify({
      status: 0,
      result: { username: 'new@example.com', alias: 'newOrg', instanceUrl: 'https://new.my.salesforce.com' }
    }), '')

    await expect(loginToNewOrgViaCli()).resolves.toEqual({
      username: 'new@example.com',
      alias: 'newOrg',
      instanceUrl: 'https://new.my.salesforce.com'
    })
  })

  it('passes an extended PATH env to execFile', async () => {
    mockExecFile(null, JSON.stringify({ status: 0, result: {} }), '')

    await loginToNewOrgViaCli()

    expect(execFile).toHaveBeenCalledWith(
      'sf',
      ['org', 'login', 'web', '--json'],
      expect.objectContaining({ env: expect.objectContaining({ PATH: '/mock/extended/path' }) }),
      expect.any(Function)
    )
    expect(exec).not.toHaveBeenCalled() // no shell off Windows
  })

  it('passes an instance URL when one is provided', async () => {
    mockExecFile(null, JSON.stringify({ status: 0, result: {} }), '')

    await loginToNewOrgViaCli(undefined, { instanceUrl: 'https://test.salesforce.com' })

    expect(execFile).toHaveBeenCalledWith(
      'sf',
      ['org', 'login', 'web', '--instance-url', 'https://test.salesforce.com', '--json'],
      expect.anything(),
      expect.any(Function)
    )
  })

  it('kills the login process when cancelled, but only rejects once the process has actually exited', async () => {
    // Regression test: rejecting as soon as kill() is *called* (rather than
    // once the process has actually died) let an immediate retry race the
    // still-shutting-down process for the fixed OAuth redirect port,
    // surfacing "Cannot start the OAuth redirect server on port 1717".
    let execCb
    const child = { kill: jest.fn() }
    execFile.mockImplementation((cmd, args, opts, cb) => {
      execCb = cb // never invoked yet — simulates an in-flight browser login
      return child
    })
    let onCancel
    const token = { onCancellationRequested: (fn) => { onCancel = fn } }

    const promise = loginToNewOrgViaCli(token)
    onCancel()

    expect(child.kill).toHaveBeenCalled()
    expect(execFile).toHaveBeenCalledTimes(1) // only the login itself: no taskkill off Windows

    let settled = false
    promise.then(() => { settled = true }, () => { settled = true })
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false) // process hasn't exited yet — must not settle

    execCb(new Error('Killed'), '', '') // process finally exits after the signal

    await expect(promise).rejects.toThrow('Login cancelled.')
  })
})

describe('quoteWindowsArg', () => {
  it.each([
    ['org', 'org'],
    ['--json', '--json'],
    ['user@example.com', 'user@example.com'],
    ['https://test.salesforce.com', 'https://test.salesforce.com'],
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
    ['two\\\\', '"two\\\\\\\\"'],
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
    ['a NUL', 'a\0b'],
  ])('refuses %s', (_name, arg) => {
    expect(() => quoteWindowsArg(arg)).toThrow(/Unsupported character/)
  })
})

describe('Windows (sf is a .cmd shim)', () => {
  const ok = JSON.stringify({ status: 0, result: {} })

  beforeEach(() => setPlatform('win32'))
  afterEach(() => {
    exec.mockReset()
    execFile.mockReset()
  })

  function mockExec(err, stdout, stderr) {
    exec.mockImplementation((command, opts, cb) => cb(err, stdout, stderr))
  }

  it('runs sf as one pre-quoted command through exec(), so cmd.exe resolves sf.cmd', async () => {
    mockExec(null, ok, '')

    await listSalesforceCliOrgs()

    expect(execFile).not.toHaveBeenCalled()
    const [command, options] = exec.mock.calls[0]
    expect(command).toBe('sf org list --json')
    // exec() supplies the shell itself; execFile(..., args, { shell: true }) would
    // instead trip Node 24's DEP0190 warning (and escapes nothing either).
    expect(options.shell).toBeUndefined()
    expect(options.windowsHide).toBe(true) // no console window flashing up from the extension host
    expect(options.maxBuffer).toBe(10 * 1024 * 1024)
    expect(options.env.PATH).toBe('/mock/extended/path')
  })

  it("keeps cmd.exe from looking in the working directory first, without changing this process's own env", async () => {
    mockExec(null, ok, '')
    // Start without it: some environments already export it, which would make
    // this pass even if the wrapper never set it.
    const saved = process.env.NoDefaultCurrentDirectoryInExePath
    delete process.env.NoDefaultCurrentDirectoryInExePath
    try {
      await listSalesforceCliOrgs()

      expect(exec.mock.calls[0][1].env.NoDefaultCurrentDirectoryInExePath).toBe('1')
      expect(process.env.NoDefaultCurrentDirectoryInExePath).toBeUndefined()
    } finally {
      if (saved !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = saved
    }
  })

  it('quotes login arguments that need it', async () => {
    mockExec(null, ok, '')

    await loginToNewOrgViaCli(undefined, { instanceUrl: 'https://test.salesforce.com' })
    await loginToNewOrgViaCli(undefined, { instanceUrl: 'https://my domain.example.com/x?a=1&b=2' })

    expect(exec.mock.calls[0][0]).toBe('sf org login web --instance-url https://test.salesforce.com --json')
    expect(exec.mock.calls[1][0]).toBe('sf org login web --instance-url "https://my domain.example.com/x?a=1&b=2" --json')
  })

  it.each([
    ['a double quote', 'https://x.example.com" & calc & "'],
    ['a percent sign', 'https://x.example.com/%PATH%'],
    ['an exclamation mark', 'https://x.example.com/!VAR!'],
    ['a line break', 'https://x.example.com\ncalc'],
  ])('refuses %s in the instance URL rather than handing it to cmd.exe', async (_name, instanceUrl) => {
    await expect(loginToNewOrgViaCli(undefined, { instanceUrl })).rejects.toThrow(/Unsupported character/)
    expect(exec).not.toHaveBeenCalled()
  })

  describe('detecting a missing CLI', () => {
    it("reports sf not found when cmd.exe says 'sf' is not recognized", async () => {
      mockExec(
        Object.assign(new Error('Command failed: sf org list --json'), { code: 1 }),
        '',
        "'sf' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n"
      )

      await expect(listSalesforceCliOrgs()).rejects.toThrow(/Salesforce CLI \("sf"\) not found/)
    })

    it('reports sf not found on exit code 9009, which does not depend on the Windows language', async () => {
      mockExec(Object.assign(new Error('Command failed'), { code: 9009 }), '', 'Der Befehl "sf" ist entweder falsch geschrieben ...')

      await expect(loginToNewOrgViaCli()).rejects.toThrow(/Salesforce CLI \("sf"\) not found/)
    })

    it("does not mistake sf's own failure for a missing CLI", async () => {
      // sf ran and said "not found" itself: the install hint would be wrong.
      mockExec(
        Object.assign(new Error('Command failed'), { code: 1 }),
        JSON.stringify({ status: 1, message: 'Org not found' }),
        'Error: Org not found'
      )

      await expect(listSalesforceCliOrgs()).rejects.toThrow('Org not found')
    })

    it("does not mistake another command's cmd.exe error for a missing CLI", async () => {
      // e.g. sf.cmd's shim failing to find node: cmd's wording, but not about "sf".
      mockExec(
        Object.assign(new Error('Command failed'), { code: 1 }),
        '',
        "'node' is not recognized as an internal or external command"
      )

      await expect(listSalesforceCliOrgs()).rejects.toThrow(/Failed to parse/)
    })

    it('falls back to the generic parse error on a localized cmd.exe message (documented limitation)', async () => {
      mockExec(
        Object.assign(new Error('Command failed'), { code: 1 }),
        '',
        "Der Befehl \"sf\" ist entweder falsch geschrieben oder konnte nicht gefunden werden."
      )

      await expect(listSalesforceCliOrgs()).rejects.toThrow(/Failed to parse/)
    })
  })

  describe('cancelling a login', () => {
    function startLogin(child) {
      let execCallback
      exec.mockImplementation((command, opts, cb) => {
        execCallback = cb // not invoked yet: an in-flight browser login
        return child
      })
      let cancel
      const token = { onCancellationRequested: (fn) => { cancel = fn } }
      const promise = loginToNewOrgViaCli(token)
      // If an assertion fails before the test awaits this, the rejection must not
      // also surface as an unhandled one: that takes the whole Jest process down
      // instead of just failing the test.
      promise.catch(() => {})
      return { promise, cancel: () => cancel(), exit: (...args) => execCallback(...args) }
    }

    async function settledSoon(promise) {
      let settled = false
      promise.then(() => { settled = true }, () => { settled = true })
      await new Promise((resolve) => setImmediate(resolve))
      return settled
    }

    it('kills the whole process tree with taskkill: killing cmd.exe alone would orphan sf and its OAuth port', async () => {
      const child = { pid: 4242, kill: jest.fn() }
      let taskkillCallback
      execFile.mockImplementation((file, args, opts, cb) => { taskkillCallback = cb })
      const { promise, cancel, exit } = startLogin(child)

      cancel()

      expect(execFile).toHaveBeenCalledTimes(1)
      const [file, args, options] = execFile.mock.calls[0]
      expect(file).toBe('taskkill')
      expect(args).toEqual(['/pid', '4242', '/T', '/F'])
      expect(options.windowsHide).toBe(true)

      taskkillCallback(null)
      expect(child.kill).not.toHaveBeenCalled()
      expect(await settledSoon(promise)).toBe(false) // still waits for the process to be gone

      exit(new Error('Killed'), '', '')
      await expect(promise).rejects.toThrow('Login cancelled.')
    })

    it('falls back to child.kill() if taskkill fails', async () => {
      const child = { pid: 4242, kill: jest.fn() }
      execFile.mockImplementation((file, args, opts, cb) => cb(new Error('taskkill: access denied')))
      const { promise, cancel, exit } = startLogin(child)

      cancel()

      expect(child.kill).toHaveBeenCalledTimes(1)
      exit(new Error('Killed'), '', '')
      await expect(promise).rejects.toThrow('Login cancelled.')
    })

    it('kills the child directly when there is no pid to hand to taskkill', async () => {
      const child = { kill: jest.fn() }
      const { promise, cancel, exit } = startLogin(child)

      cancel()

      expect(execFile).not.toHaveBeenCalled()
      expect(child.kill).toHaveBeenCalledTimes(1)
      exit(new Error('Killed'), '', '')
      await expect(promise).rejects.toThrow('Login cancelled.')
    })
  })
})
