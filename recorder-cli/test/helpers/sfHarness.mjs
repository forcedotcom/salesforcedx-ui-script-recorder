// Runs calls into one of the sf-cli wrappers in a plain Node process, outside
// Jest: Jest's sandboxed `process.env` is a copy that child processes never see,
// and its module system isn't the one that ships.
//
// usage: node sfHarness.mjs <esm|cjs> <module path> <calls json> [cancel-once-this-file-exists]
// prints one JSON line: an array with a { ok, value | message } entry per call.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const [kind, modulePath, callsJson, cancelOnFile] = process.argv.slice(2)

let mod
if (kind === 'cjs') {
  const require = createRequire(import.meta.url)
  // The extension prepends /usr/local/bin, /opt/homebrew/bin, ... to PATH. Keep a
  // real `sf` installed there from shadowing the fake one.
  require(path.join(path.dirname(modulePath), 'resolve-node.js')).getExtendedPath = () => process.env.PATH
  mod = require(modulePath)
} else {
  mod = await import(pathToFileURL(modulePath).href)
}

// A cancellation token that fires once `cancelOnFile` exists, i.e. once the
// fake sf is up and running.
const token = {
  onCancellationRequested(fn) {
    const timer = setInterval(() => {
      if (fs.existsSync(cancelOnFile)) {
        clearInterval(timer)
        fn()
      }
    }, 50)
  }
}

const results = []
for (const { fn, args = [], withCancelToken } of JSON.parse(callsJson)) {
  try {
    results.push({ ok: true, value: await mod[fn](...(withCancelToken ? [token, ...args] : args)) })
  } catch (err) {
    results.push({ ok: false, message: err.message })
  }
}
console.log(JSON.stringify(results))
