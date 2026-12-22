/*
Copyright (c) 2026, salesforce.com, inc.
All rights reserved.
Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
For full license text, see LICENSE.txt file in the repo root or http://www.apache.org/licenses/LICENSE-2.0
*/

export function getImportsAndDeclarations() {
  return `
import { test, expect } from '@playwright/test';
import { execFile, exec } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

// --- Config provider (do not edit) ---
const config = {
      get(key) {
            const envKey = \`SALESFORCE_UI_SCRIPT_RECORDER_\${key.toUpperCase()}\`;
            const value = process.env[envKey];
            if (!value) {
                  throw new Error(\`Missing config "\${key}". Set environment variable \${envKey} before running the test.\`);
            }
            return value;
      }
};

// --- Delay utility (do not edit) ---
const delay = (ms) => {
      return new Promise((resolve) => setTimeout(resolve, ms));
};

// --- Browser configuration (do not edit) ---
test.use({
      launchOptions: {
            args: ['--disable-notifications', '--deny-permission-prompts'],
      },
      permissions: [],
});

// --- Salesforce CLI org login (do not edit) ---
// When SALESFORCE_UI_SCRIPT_RECORDER_ORG is set, this logs the browser
// into that org via the Salesforce CLI's already-authenticated session
// (no username/password/MFA needed) before the recorded steps run. The
// CLI issues a fresh, short-lived login URL on every run, so nothing is
// stored — if the env var is unset, this is a no-op and the recorded
// steps below (with any saved auth-state / credential fills) run as-is.
async function loginViaSalesforceCliOrg(page) {
      const org = process.env.SALESFORCE_UI_SCRIPT_RECORDER_ORG;
      if (!org) return;

      let stdout;
      try {
            ({ stdout } = await runSf(['org', 'open', '-o', org, '--url-only']));
      } catch (err) {
            // Through cmd.exe (Windows) a missing "sf" isn't ENOENT: it's cmd's
            // own error on stderr plus a non-zero exit. Match that message for
            // "sf" specifically, so real sf failures such as "org not found"
            // aren't reported as a missing CLI.
            const notFound = err.code === 'ENOENT'
                  || (process.platform === 'win32'
                        && (err.code === 9009 || /'sf' is not recognized as an internal or external command/i.test(err.stderr || '')));
            if (notFound) {
                  throw new Error('Salesforce CLI ("sf") not found on PATH. Install it and run "sf org login web" to authenticate, then try again.');
            }
            throw err;
      }

      const url = extractUrl(stdout);
      if (!url) {
            throw new Error(\`"sf org open -o \${org} --url-only" did not return a URL. Run "sf org login web -o \${org}" and try again.\`);
      }
      await page.goto(url);
}

// On Windows the Salesforce CLI is a .cmd shim, which Node can only launch
// through cmd.exe (plain execFile('sf') fails with ENOENT), so each argument is
// quoted here first. Fails closed on what can't be quoted reliably for cmd.exe:
// a double quote, % and ! (expanded even inside quotes) and control characters.
function quoteWindowsArg(arg) {
      if (/["%!\\x00-\\x1f]/.test(arg)) {
            throw new Error('Unsupported character in Salesforce CLI argument: ' + JSON.stringify(arg));
      }
      if (/^[\\w.:@/+-]+$/.test(arg)) return arg;
      return '"' + arg.replace(/\\\\+$/, (m) => m + m) + '"';
}

async function runSf(args) {
      if (process.platform !== 'win32') return execFileAsync('sf', args);
      // One pre-quoted command string through exec(), not execFile(..., { shell: true }),
      // which Node 24 flags with a DEP0190 deprecation warning.
      return execAsync(['sf', ...args.map(quoteWindowsArg)].join(' '), {
            windowsHide: true,
            // Don't let a stray sf.cmd in the working directory shadow the real CLI.
            env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
      });
}

// "sf org open --url-only" no longer includes the URL in its --json result
// (only orgId/username) since the URL is a live session credential — it's
// only printed in the plain-text output. That output can also contain an
// unrelated docs link inside its warning banner, so take the *last*
// http(s) URL on stdout, which is always the actual login link.
function extractUrl(text) {
      if (!text) return null;
      const matches = text.match(/https?:\\/\\/\\S+/g);
      return matches ? matches[matches.length - 1] : null;
}

test.beforeEach(async ({ page }) => {
      await loginViaSalesforceCliOrg(page);
});

`
}
