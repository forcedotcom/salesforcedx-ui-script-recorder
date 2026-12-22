// A stand-in Salesforce CLI for real-process tests: a Node script (as the real
// sf is, so its argv is parsed the way the real one's would be) behind the same
// kind of launcher the real one has on each platform: a `sf` shell script on
// POSIX and a `sf.cmd` batch shim on Windows, the shape Node can't spawn directly.
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

const HARNESS = path.resolve(__dirname, 'sfHarness.mjs')

const FAKE_SF_SOURCE = `
const fs = require('fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_SF_LOG, JSON.stringify(args) + '\\n')
const [topic, command] = args
if (process.env.FAKE_SF_MODE === 'hang') {
  // A login that is still waiting for the browser.
  fs.writeFileSync(process.env.FAKE_SF_PIDFILE, String(process.pid))
  setInterval(() => {}, 1000)
} else if (process.env.FAKE_SF_MODE === 'fail') {
  // How the real CLI reports an org it doesn't know: JSON error on stdout when
  // asked for --json, the message on stderr, non-zero exit.
  const message = 'No authorization information found for nobody@example.com.'
  if (args.includes('--json')) process.stdout.write(JSON.stringify({ status: 1, name: 'NamedOrgNotFoundError', message }))
  process.stderr.write('Error (NamedOrgNotFoundError): ' + message + '\\n')
  process.exit(1)
} else if (topic === 'org' && command === 'list') {
  process.stdout.write(JSON.stringify({ status: 0, result: { nonScratchOrgs: [
    { username: 'fake@example.com', alias: 'fake', instanceUrl: 'https://fake.my.salesforce.com', connectedStatus: 'Connected' }
  ] } }))
} else if (topic === 'org' && command === 'open') {
  process.stdout.write('For more info see https://developer.salesforce.com/docs/fake\\n' +
    'Access org 00Dxx as user fake@example.com with the following URL: https://fake.my.salesforce.com/secur/frontdoor.jsp?sid=FAKE_TOKEN\\n')
} else if (topic === 'org' && command === 'login') {
  process.stdout.write(JSON.stringify({ status: 0, result: { username: 'new@example.com', alias: 'new', instanceUrl: 'https://new.my.salesforce.com' } }))
} else {
  process.stderr.write('fake sf: unexpected arguments ' + JSON.stringify(args) + '\\n')
  process.exit(2)
}
`

export function isRunning(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

/**
 * Create a fake `sf` install in a temp dir.
 * Returns { binDir (holds the launcher), emptyDir (a PATH entry with no sf in
 * it), log, pidFile, calls(), cleanup() }. `calls()` is the argv of every
 * invocation, as the fake sf's own Node process saw it.
 */
export function installFakeSf() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-sf-'))
  const binDir = path.join(dir, 'bin')
  const emptyDir = path.join(dir, 'empty')
  fs.mkdirSync(binDir)
  fs.mkdirSync(emptyDir)

  const script = path.join(binDir, 'fake-sf.cjs')
  fs.writeFileSync(script, FAKE_SF_SOURCE)
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'sf.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0fake-sf.cjs" %*\r\n`)
  } else {
    fs.writeFileSync(path.join(binDir, 'sf'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 })
  }

  const log = path.join(dir, 'calls.jsonl')
  const pidFile = path.join(dir, 'sf.pid')
  return {
    dir,
    binDir,
    emptyDir,
    log,
    pidFile,
    calls() {
      return fs.existsSync(log)
        ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
        : []
    },
    cleanup() {
      // A fake sf left hanging by a failed test must not outlive it.
      try {
        const pid = Number(fs.readFileSync(pidFile, 'utf8'))
        if (pid > 0) process.kill(pid)
      } catch {
        // no pid file, or already gone
      }
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

/**
 * The environment for a child process: this one's, with PATH replaced by
 * `pathDirs` (plus System32 on Windows, where taskkill lives) so a real `sf`
 * installed on this machine can never be picked up, and with the "don't search
 * the working directory" opt-out removed so only the wrapper's own setting of
 * it counts.
 */
export function sandboxEnv(pathDirs, extra = {}) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    const lower = key.toLowerCase()
    if (lower === 'path' || lower === 'nodefaultcurrentdirectoryinexepath' || key.startsWith('FAKE_SF_')) continue
    env[key] = value
  }
  const systemDirs = process.platform === 'win32' ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')] : []
  env.PATH = [...pathDirs, ...systemDirs].join(path.delimiter)
  return { ...env, ...extra }
}

function runNode(args, { pathDirs, env, cwd, timeout = 60000 }) {
  let stdout
  try {
    // --throw-deprecation: a deprecated Node API in the wrapper (such as the
    // shell-with-args form DEP0190 flags) becomes a failure instead of a warning.
    stdout = execFileSync(process.execPath, ['--throw-deprecation', ...args], {
      env: sandboxEnv(pathDirs, env),
      cwd,
      encoding: 'utf8',
      timeout
    })
  } catch (err) {
    // execFileSync's error refers to itself (err.error === err), which Jest's
    // --json reporter (used by IDE integrations) cannot serialize: it would crash
    // the whole run instead of reporting this one failure. Report a plain error.
    const why = err.code || err.signal || `exit status ${err.status}`
    throw new Error(`child process failed (${why}): ${String(err.stderr || err.message).slice(-2000)}`)
  }
  return JSON.parse(stdout.trim().split('\n').pop())
}

/** Run calls into one wrapper module (see sfHarness.mjs). */
export function runWrapper({ kind, modulePath, calls, pathDirs, env, cwd, cancelOnFile = '', timeout }) {
  return runNode([HARNESS, kind, modulePath, JSON.stringify(calls), cancelOnFile], { pathDirs, env, cwd, timeout })
}

/**
 * Run the login helper of a generated spec's preamble (the text returned by
 * getImportsAndDeclarations) once per org, with Playwright stubbed out.
 * Returns one { ok, visited | message } per org.
 */
export function runGeneratedSpec({ header, orgs, workDir, pathDirs, env, cwd }) {
  const playwrightImport = "import { test, expect } from '@playwright/test';"
  if (!header.includes(playwrightImport)) {
    throw new Error('the generated preamble no longer has the Playwright import this harness stubs out')
  }
  const file = path.join(workDir, 'generated-spec-harness.mjs')
  fs.writeFileSync(
    file,
    `${header.replace(playwrightImport, 'const test = { use() {}, beforeEach() {} }; const expect = undefined;')}
const results = []
for (const org of ${JSON.stringify(orgs)}) {
  process.env.SALESFORCE_UI_SCRIPT_RECORDER_ORG = org
  const visited = []
  try {
    await loginViaSalesforceCliOrg({ goto: async (url) => { visited.push(url) } })
    results.push({ ok: true, visited })
  } catch (err) {
    results.push({ ok: false, message: err.message })
  }
}
console.log(JSON.stringify(results))
`
  )
  return runNode([file], { pathDirs, env, cwd })
}
