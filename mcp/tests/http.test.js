// SPDX-License-Identifier: AGPL-3.0-only
// The server as the desktop app runs it (app.js): it holds the port, lets the
// app's window in from app://scanruler, and answers agents over HTTP at /mcp
// with the pairing token — each session a server of its own over the one link.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { once } from 'node:events'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { agentSetup, startAppServer } from '../src/app.js'
import { bearerMatches } from '../src/http.js'
import { fakePage } from './fakePage.js'

const TOKEN = 'a-test-token-of-some-length'
const dir = mkdtempSync(join(tmpdir(), 'scanruler-mcp-http-'))
const was = process.env.SCANRULER_MCP_CONFIG_DIR
let server
let port

before(async () => {
  process.env.SCANRULER_MCP_CONFIG_DIR = dir
  server = startAppServer({ outDir: dir, showWindow: async () => true, port: 0, token: TOKEN })
  await once(server.http, 'listening')
  port = server.http.address().port
})
after(async () => {
  await server.close()
  if (was === undefined) delete process.env.SCANRULER_MCP_CONFIG_DIR
  else process.env.SCANRULER_MCP_CONFIG_DIR = was
  rmSync(dir, { recursive: true, force: true })
})

const url = () => `http://127.0.0.1:${port}/mcp`
const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
const post = (headers, body = initialize) =>
  fetch(url(), { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body })

async function connect() {
  const client = new Client({ name: 'test', version: '1' })
  const transport = new StreamableHTTPClientTransport(new URL(url()), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } })
  await client.connect(transport)
  return { client, transport }
}

const status = async (client) => JSON.parse((await client.callTool({ name: 'scanruler_status', arguments: {} })).content[0].text)

test('the bearer token is compared whole', () => {
  assert.ok(bearerMatches(`Bearer ${TOKEN}`, TOKEN))
  assert.ok(bearerMatches(`bearer ${TOKEN} `, TOKEN))
  assert.ok(!bearerMatches(`Bearer ${TOKEN}x`, TOKEN))
  assert.ok(!bearerMatches(TOKEN, TOKEN))
  assert.ok(!bearerMatches(undefined, TOKEN))
})

test('the endpoint wants the token, and no web page', async () => {
  assert.equal((await post({})).status, 401)
  assert.equal((await post({ authorization: 'Bearer wrong-token-of-some-length' })).status, 401)
  assert.equal((await post({ authorization: `Bearer ${TOKEN}`, origin: 'https://scanruler.com' })).status, 403)
  assert.equal((await post({ authorization: `Bearer ${TOKEN}`, 'mcp-session-id': 'gone' })).status, 404)
  const get = await fetch(url(), { headers: { authorization: `Bearer ${TOKEN}` } })
  assert.equal(get.status, 400)
  // The page's hello is still answered beside it.
  assert.equal((await fetch(`http://127.0.0.1:${port}/scanruler-mcp`)).status, 200)
})

test('a request that is no initialize makes no session', async () => {
  const before = server.link.listenerCount('connected')
  const res = await post({ authorization: `Bearer ${TOKEN}` }, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }))
  assert.equal(res.status, 400)
  assert.equal(server.link.listenerCount('connected'), before)
})

test('an agent over HTTP drives the app’s window, which connects from app://scanruler', async () => {
  const { client } = await connect()
  const first = await status(client)
  assert.equal(first.connected, false)
  assert.equal(first.server.role, 'holder')
  assert.equal(first.server.host, 'desktop')

  const { page, welcome } = await fakePage(port, {
    token: TOKEN,
    origin: 'app://scanruler',
    answer: (name) => ({ ran: name }),
  })
  assert.ok(welcome)
  const now = await status(client)
  assert.equal(now.connected, true)
  assert.equal(now.page.origin, 'app://scanruler')

  const { tools } = await client.listTools()
  const tool = tools.find((t) => t.name === 'session_state')
  assert.ok(tool, 'the page’s commands are listed')
  await client.callTool({ name: 'session_state', arguments: {} })
  assert.equal(page.runs.at(-1).name, 'session.state')
  page.close()
  await client.close()
})

test('a session that ends takes its listeners off the link', async () => {
  const before = server.link.listenerCount('connected')
  const { client, transport } = await connect()
  assert.ok(server.link.listenerCount('connected') > before)
  await transport.terminateSession()
  await client.close()
  assert.equal(server.link.listenerCount('connected'), before)
})

test('the setup an agent is given names the endpoint and the token', () => {
  const setup = agentSetup({ port: 7317, token: TOKEN })
  assert.equal(setup.url, 'http://127.0.0.1:7317/mcp')
  assert.match(setup.claudeCode, /--transport http scanruler http:\/\/127\.0\.0\.1:7317\/mcp --header "Authorization: Bearer a-test-token/)
})
