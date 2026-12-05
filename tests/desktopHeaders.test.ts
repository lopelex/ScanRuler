// SPDX-License-Identifier: AGPL-3.0-only
// The desktop app serves dist/ with the headers public/_headers gives the
// hosted app. Read the way Cloudflare reads it, the page keeps the strict
// policy and only the workers that load an Emscripten build may evaluate code.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { contentType, headersFor, parseHeaders } from '../desktop/headers.mjs'

const rules = parseHeaders(readFileSync(new URL('../public/_headers', import.meta.url), 'utf8'))
const csp = (path: string) => headersFor(rules, path)['content-security-policy'] ?? ''

describe('desktop headers', () => {
  it('gives the page the strict policy', () => {
    expect(csp('/index.html')).toMatch(/script-src 'self' 'wasm-unsafe-eval';/)
    expect(csp('/index.html')).not.toContain("'unsafe-eval'")
    expect(headersFor(rules, '/index.html')['x-content-type-options']).toBe('nosniff')
  })

  it('replaces it, not joins it, for the workers that evaluate code', () => {
    for (const worker of ['meshWorker-a1.js', 'reWorker-b2.js', 'reHelperWorker-c3.js']) {
      const policy = csp(`/assets/${worker}`)
      expect(policy).toContain("'unsafe-eval'")
      expect(policy).not.toContain(', ')
    }
    expect(csp('/assets/deviationWorker-d4.js')).not.toContain("'unsafe-eval'")
  })

  it('names the types the browser is strict about', () => {
    expect(contentType('/x/occt.wasm')).toBe('application/wasm')
    expect(contentType('/assets/a.js')).toMatch(/^text\/javascript/)
    expect(contentType('/samples/part.3mf')).toBe('application/octet-stream')
  })
})
