// SPDX-License-Identifier: AGPL-3.0-only
// The response headers of the hosted app, for the desktop app's own protocol.
// Cloudflare sends what dist/_headers (from public/_headers) says; the desktop
// app reads the same file, so a policy is written once and a worker that needs
// 'unsafe-eval' gets it here too. The rules apply the way Cloudflare applies
// them: in order, every matching path rule adds its headers, `! Name` drops a
// header an earlier rule set, and `*` matches any run of characters.

/** @typedef {{ test: RegExp, set: [string, string][], drop: string[] }} HeaderRule */

/** @param {string} text the _headers file @returns {HeaderRule[]} */
export function parseHeaders(text) {
  /** @type {HeaderRule[]} */
  const rules = []
  /** @type {HeaderRule | null} */
  let rule = null
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    if (/^\S/.test(line)) {
      const pattern = line.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
      rule = { test: new RegExp(`^${pattern}$`), set: [], drop: [] }
      rules.push(rule)
      continue
    }
    if (!rule) continue
    const drop = /^\s*!\s*([\w-]+)\s*$/.exec(line)
    if (drop) {
      rule.drop.push(drop[1].toLowerCase())
      continue
    }
    const header = /^\s*([\w-]+):\s*(.*)$/.exec(line)
    if (header) rule.set.push([header[1].toLowerCase(), header[2].trim()])
  }
  return rules
}

/** The headers `path` (e.g. `/assets/meshWorker-abc.js`) is served with.
 *  @param {HeaderRule[]} rules @param {string} path @returns {Record<string, string>} */
export function headersFor(rules, path) {
  /** @type {Record<string, string>} */
  const out = {}
  for (const rule of rules) {
    if (!rule.test.test(path)) continue
    for (const name of rule.drop) delete out[name]
    // Two values for one header are joined, as an HTTP server would send both
    // lines; for a CSP that is a second policy, which is why _headers drops first.
    for (const [name, value] of rule.set) out[name] = out[name] ? `${out[name]}, ${value}` : value
  }
  return out
}

/** Headers the desktop app adds to every response. Cross-origin isolation
 *  gives the page SharedArrayBuffer, which the alignment's helper workers need
 *  (src/core/deviation/icpPool.ts) and the hosted app does not send for want of
 *  every third-party fetch then needing CORS. `credentialless` rather than
 *  `require-corp`, so a no-cors load from elsewhere still works, without
 *  cookies. */
export const ISOLATION = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'credentialless',
}

/** @type {Record<string, string>} */
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
}

/** The Content-Type for a file name; anything unlisted (a sample scan) is bytes.
 *  @param {string} name @returns {string} */
export function contentType(name) {
  const dot = name.lastIndexOf('.')
  return (dot >= 0 && TYPES[name.slice(dot).toLowerCase()]) || 'application/octet-stream'
}
