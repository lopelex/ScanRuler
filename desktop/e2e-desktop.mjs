// SPDX-License-Identifier: AGPL-3.0-only
// The desktop app, end to end: Electron opens the built app from app://, the
// page is cross-origin isolated, each worker script gets the policy
// dist/_headers gives it, and the sample scan opens through the normal import
// path, workers and all. The agent server in the app: the window pairs with
// it by itself, and an agent reaches it over HTTP at /mcp with the token.
//
// Prereqs: npm run build (dist/), npm --prefix desktop install.
//   node desktop/e2e-desktop.mjs          (on Linux without a display: xvfb-run -a …)
// Env: ELECTRON_EXTRA_ARGS, e.g. --no-sandbox in a container run as root.
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { check, fail, finish, freePort, sleep } from '../scripts/e2e-lib.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const electron = createRequire(import.meta.url)('electron')
const port = await freePort()
// The agent server on a port and with a token of the test's own, not the
// person's.
const agentPort = await freePort()
const configDir = mkdtempSync(join(tmpdir(), 'scanruler-desktop-e2e-'))
const extra = (process.env.ELECTRON_EXTRA_ARGS ?? '').split(/\s+/).filter(Boolean)
const child = spawn(electron, [here, `--remote-debugging-port=${port}`, ...extra], {
  stdio: ['ignore', 'inherit', 'inherit'],
  env: { ...process.env, SCANRULER_MCP_PORT: String(agentPort), SCANRULER_MCP_CONFIG_DIR: configDir },
})
const exited = new Promise((resolve) => child.once('exit', resolve))

let browser
const consoleErrors = []
try {
  let endpoint
  for (let i = 0; i < 120 && !endpoint; i++) {
    endpoint = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json(), () => null)
    if (!endpoint) await sleep(500)
  }
  if (!endpoint) throw new Error('Electron never opened its debugging port')
  browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null })
  const target = await browser.waitForTarget((t) => t.url().startsWith('app://scanruler/'), { timeout: 30_000 })
  const page = await target.page()
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()))
  page.on('pageerror', (e) => consoleErrors.push(String(e)))

  await page.waitForSelector('[data-test=start-pane]', { timeout: 60_000 })
  check(true, 'the app opens from app://scanruler/')
  check(await page.evaluate(() => crossOriginIsolated && typeof SharedArrayBuffer === 'function'), 'and is cross-origin isolated, with SharedArrayBuffer')

  // Each worker's own response, as the page sees it.
  const workers = readdirSync(fileURLToPath(new URL('../dist/assets/', import.meta.url))).filter((f) => /Worker-[\w-]+\.js$/.test(f))
  const policies = await page.evaluate(
    (names) => Promise.all(names.map((n) => fetch(`/assets/${n}`).then((r) => [n, r.headers.get('content-security-policy') ?? '']))),
    workers,
  )
  const evaluating = /^(meshWorker|reWorker|reHelperWorker)-/
  for (const [name, csp] of policies) {
    const allowed = csp.includes("'unsafe-eval'")
    check(Boolean(csp) && allowed === evaluating.test(name), `${name}: ${allowed ? 'may' : 'may not'} evaluate code`)
  }
  const typeOf = (path) => page.evaluate((p) => fetch(p).then((r) => r.headers.get('content-type') ?? ''), path)
  check((await typeOf('/no/such/page')).startsWith('text/html'), 'a miss is answered with the app, as on Cloudflare')
  check((await typeOf('/foo%zz')).startsWith('text/html'), 'and so is a path that does not decode')
  const mesh = workers.find((n) => n.startsWith('meshWorker-'))
  if (mesh) {
    const escaped = `/assets/${mesh.replace('-', '%2D')}`
    const csp = await page.evaluate((p) => fetch(p).then((r) => r.headers.get('content-security-policy') ?? ''), escaped)
    check(csp.includes("'unsafe-eval'"), `an escaped worker name keeps its policy: ${escaped}`)
  }

  // The window opened paired; the first time, the warning stands between.
  const warning = await page.waitForSelector('[data-test=agent-data-warning]', { timeout: 10_000 }).catch(() => null)
  if (warning) await page.click('[data-test=agent-data-accept]')
  const token = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).token
  const status = await agentStatus(agentPort, token)
  check(status.connected === true && status.page?.origin === 'app://scanruler', 'the window pairs with the app’s own agent server')
  check(status.server?.host === 'desktop' && status.server?.role === 'holder', 'which an agent reaches over HTTP at /mcp')
  const refused = await fetch(`http://127.0.0.1:${agentPort}/mcp`, { method: 'POST' })
  check(refused.status === 401, 'and not without the token')

  await page.click('[data-test=start-sample]')
  await page.waitForFunction(() => /288,582 triangles/.test(document.querySelector('.file-info')?.textContent ?? ''), { timeout: 120_000 })
  check(true, 'the sample scan opens')
} catch (e) {
  fail(`threw: ${e instanceof Error ? e.stack : String(e)}`)
} finally {
  // finish() closes what it is given; Browser.close over the debugging port
  // does not always come back from Electron, so closing is ending the process.
  const closing = { pages: () => browser.pages(), close: () => browser.disconnect() }
  if (browser) await finish(closing, consoleErrors)
  else process.exitCode = 1
  // SIGKILL: a quit would stop at the leave-unsaved-work question, the scan being open.
  child.kill('SIGKILL')
  await exited
  rmSync(configDir, { recursive: true, force: true })
}

/** scanruler_status over the app's /mcp, as an agent asks it; retried while
 *  the window is still on its way to connecting. */
async function agentStatus(agentPort, token) {
  const url = `http://127.0.0.1:${agentPort}/mcp`
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  const call = async (body, session) => {
    const res = await fetch(url, { method: 'POST', headers: { ...headers, ...(session ? { 'mcp-session-id': session } : {}) }, body: JSON.stringify(body) })
    const text = await res.text()
    const data = text.split('\n').find((line) => line.startsWith('data: '))
    return { session: res.headers.get('mcp-session-id'), message: data ? JSON.parse(data.slice(6)) : null }
  }
  const { session } = await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-desktop', version: '1' } } })
  await fetch(url, { method: 'POST', headers: { ...headers, 'mcp-session-id': session }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
  let status = null
  for (let i = 0; i < 40; i++) {
    const { message } = await call({ jsonrpc: '2.0', id: 2 + i, method: 'tools/call', params: { name: 'scanruler_status', arguments: {} } }, session)
    status = JSON.parse(message.result.content[0].text)
    if (status.connected) break
    await sleep(500)
  }
  return status
}
