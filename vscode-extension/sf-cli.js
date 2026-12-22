/*
Copyright (c) 2026, salesforce.com, inc.
All rights reserved.
Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
For full license text, see LICENSE.txt file in the repo root or http://www.apache.org/licenses/LICENSE-2.0
*/

/**
 * Thin wrapper around the Salesforce CLI (`sf`) for the VS Code extension's
 * org picker. Mirrors recorder-cli/src/sf-cli.js, but as CommonJS (the
 * extension isn't an ES module) and without getFrontdoorUrl/sanitizeFrontdoor
 * — the extension only ever needs the list of connected orgs to populate a
 * QuickPick. The recorder CLI/generated spec resolve the actual frontdoor
 * URL (a live session token) themselves, in their own process — it never
 * passes through the extension.
 */

const { execFile, exec } = require('child_process');
const { getExtendedPath } = require('./resolve-node');

const SF_NOT_FOUND_MESSAGE =
  'Salesforce CLI ("sf") not found on PATH. Install it from https://developer.salesforce.com/tools/salesforcecli ' +
  'and run "sf org login web" to authenticate an org, then try again. ' +
  'If you just installed the CLI or changed PATH, fully quit and reopen VS Code so it picks up the new PATH.';

/**
 * On Windows the Salesforce CLI is installed as `sf.cmd` (a batch shim). Node
 * can't launch a .cmd/.bat without a shell: `execFile('sf')` fails with ENOENT
 * because libuv only tries `.com`/`.exe` (it ignores PATHEXT), even though `sf`
 * works fine in a terminal. So on Windows we go through cmd.exe, which means
 * quoting each argument ourselves — Node just joins shell-mode arguments with
 * spaces. Args are only ever fixed flags plus an org username/alias/URL.
 *
 * Fails closed on what can't be quoted reliably for cmd.exe: `"` (ends the
 * quoting), `%` and `!` (expanded even inside quotes) and control characters
 * (CR/LF end the command).
 */
function quoteWindowsArg(arg) {
  const str = String(arg);
  if (/["%!\x00-\x1f]/.test(str)) {
    throw new Error(`Unsupported character in Salesforce CLI argument: ${JSON.stringify(str)}`);
  }
  if (/^[\w.:@/+-]+$/.test(str)) return str;
  // Double quotes also neutralise cmd.exe's & | < > ^ ( ). Backslashes right
  // before the closing quote are doubled so the program's argv parser doesn't
  // read them as escaping it.
  return `"${str.replace(/\\+$/, (m) => m + m)}"`;
}

/**
 * Run `sf` with `args`, with the same (err, stdout, stderr) callback contract as
 * execFile. Returns the ChildProcess.
 */
function runSf(args, options, callback) {
  if (process.platform !== 'win32') {
    return execFile('sf', args, options, callback);
  }
  // One pre-quoted command string through exec(), not execFile(…, args,
  // { shell: true }): that form escapes nothing either, and Node 24 flags it
  // with a DEP0190 deprecation warning.
  const command = ['sf', ...args.map(quoteWindowsArg)].join(' ');
  return exec(
    command,
    {
      ...options,
      windowsHide: true,
      // cmd.exe searches the current directory before PATH (for .bat/.cmd too);
      // don't let a stray sf.cmd in the working directory shadow the real CLI.
      env: { ...(options.env || process.env), NoDefaultCurrentDirectoryInExePath: '1' },
    },
    callback
  );
}

/**
 * Stop a process started by runSf. On Windows that process is cmd.exe, and
 * killing only it would leave the real `sf` (node) process running — still
 * holding the OAuth redirect port and the output pipes, so the callback would
 * never fire — so take down the whole tree.
 */
function killProcessTree(child) {
  if (process.platform === 'win32' && child.pid) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, (err) => {
      if (err) child.kill();
    });
    return;
  }
  child.kill();
}

/** True if the failure means the `sf` executable couldn't be found. */
function isSfNotFound(err, stderr) {
  if (!err) return false;
  if (err.code === 'ENOENT') return true;
  // Via cmd.exe a missing `sf` isn't ENOENT: it's cmd's own error on stderr plus
  // a non-zero exit. Match that message for `sf` specifically — a broader
  // "not found" match would also swallow real sf failures such as "org not
  // found". (The text is English-only; other locales fall through to the
  // generic parse-failure message, which still includes cmd's own wording.)
  return process.platform === 'win32'
    && (err.code === 9009 || /'sf' is not recognized as an internal or external command/i.test(stderr || ''));
}

/**
 * List orgs the Salesforce CLI is currently authenticated to.
 * @returns {Promise<Array<{ username: string, alias: string|null, instanceUrl: string, isScratch: boolean, isSandbox: boolean }>>}
 */
function listSalesforceCliOrgs() {
  return new Promise((resolve, reject) => {
    runSf(
      ['org', 'list', '--json'],
      { maxBuffer: 10 * 1024 * 1024, env: { ...process.env, PATH: getExtendedPath() } },
      (err, stdout, stderr) => {
        if (isSfNotFound(err, stderr)) {
          reject(new Error(SF_NOT_FOUND_MESSAGE));
          return;
        }

        const parsed = extractJson(stdout);
        if (!parsed) {
          reject(new Error(
            `Failed to parse "sf org list --json" output: ${(err && err.message) || stderr || 'no JSON found'}`
          ));
          return;
        }
        if (parsed.status && parsed.status !== 0) {
          reject(new Error(parsed.message || `sf org list failed (status ${parsed.status})`));
          return;
        }

        const result = parsed.result || {};
        // The CLI reports the same orgs across multiple overlapping buckets
        // (e.g. a non-scratch org appears in both `nonScratchOrgs` and
        // `other`) — dedupe by username below.
        const buckets = [result.nonScratchOrgs, result.scratchOrgs, result.sandboxes, result.other];
        const all = buckets.filter(Array.isArray).flat();

        const seen = new Set();
        const orgs = [];
        for (const org of all) {
          if (org.connectedStatus !== 'Connected' || seen.has(org.username)) continue;
          seen.add(org.username);
          orgs.push({
            username: org.username,
            alias: org.alias || null,
            instanceUrl: org.instanceUrl,
            isScratch: !!org.isScratch,
            isSandbox: !!org.isSandbox,
          });
        }
        resolve(orgs);
      }
    );
  });
}

/**
 * Launch `sf org login web` to authenticate a new org via browser. Resolves
 * with the newly authenticated org once the flow completes in the browser.
 * @param {import('vscode').CancellationToken} [cancellationToken] - if provided and cancelled, kills the login process and rejects.
 * @param {{ instanceUrl?: string|null }} [options] - optional Salesforce login host (for example, https://test.salesforce.com for a sandbox).
 * @returns {Promise<{ username: string, alias: string|null, instanceUrl: string }>}
 */
function loginToNewOrgViaCli(cancellationToken, options = {}) {
  return new Promise((resolve, reject) => {
    let cancelled = false;
    const args = ['org', 'login', 'web'];
    if (options.instanceUrl) {
      args.push('--instance-url', options.instanceUrl);
    }
    args.push('--json');

    const child = runSf(
      args,
      { maxBuffer: 10 * 1024 * 1024, env: { ...process.env, PATH: getExtendedPath() } },
      (err, stdout, stderr) => {
        // Wait for the process to actually exit before settling, even on
        // cancellation — `sf` binds a local OAuth redirect server on a fixed
        // port (1717 by default), and resolving/rejecting as soon as kill()
        // is *called* (rather than once the process has actually died) lets
        // an immediate retry race the still-shutting-down process for that
        // port, surfacing "Cannot start the OAuth redirect server".
        if (cancelled) {
          reject(new Error('Login cancelled.'));
          return;
        }

        if (isSfNotFound(err, stderr)) {
          reject(new Error(SF_NOT_FOUND_MESSAGE));
          return;
        }

        const parsed = extractJson(stdout);
        if (!parsed) {
          reject(new Error(
            `Failed to parse "sf org login web --json" output: ${(err && err.message) || stderr || 'no JSON found'}`
          ));
          return;
        }
        if (parsed.status && parsed.status !== 0) {
          reject(new Error(parsed.message || `sf org login web failed (status ${parsed.status})`));
          return;
        }

        const result = parsed.result || {};
        resolve({
          username: result.username,
          alias: result.alias || null,
          instanceUrl: result.instanceUrl,
        });
      }
    );

    if (cancellationToken) {
      cancellationToken.onCancellationRequested(() => {
        cancelled = true;
        killProcessTree(child);
      });
    }
  });
}

/**
 * Pull the last top-level `{...}` JSON object out of a string. The CLI
 * sometimes prefixes valid JSON output with plugin/update warning lines —
 * if one of those lines itself contains a "{", the first one isn't
 * necessarily where the real payload starts, so keep trying subsequent
 * "{" occurrences until one actually parses.
 */
function extractJson(text) {
  if (!text) return null;
  let start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  while (start !== -1 && start <= end) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      start = text.indexOf('{', start + 1);
    }
  }
  return null;
}

module.exports = { listSalesforceCliOrgs, loginToNewOrgViaCli, quoteWindowsArg };
