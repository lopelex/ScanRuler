// SPDX-License-Identifier: AGPL-3.0-only
// The MCP server over Streamable HTTP, on the port the page connects to: what
// the desktop app offers an agent besides stdio, so an agent can reach the
// app it has open without starting a server of its own. Each MCP session gets
// a server of its own (mcp.js keeps its jobs and listing per server) over a
// view of the one link, so a session that ends takes its listeners with it.
//
// Every request presents the pairing token as a bearer token. A request from
// a browser page (one with an Origin header) is turned away whatever it
// carries: the endpoint is for agents, and the page has its WebSocket.

import { randomUUID, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { waitForPage } from './link.js'

/** Where the endpoint is. */
export const MCP_PATH = '/mcp'

const EVENTS = ['connected', 'disconnected', 'commands', 'visibility']

/** A link as one MCP server sees it: the same page, run and waitForPage, and
 *  the page events for as long as it is open; close() takes its listeners
 *  off the link. */
export function linkView(link) {
  const view = new EventEmitter()
  const passOn = EVENTS.map((event) => {
    const listener = (...args) => view.emit(event, ...args)
    link.on(event, listener)
    return [event, listener]
  })
  Object.defineProperties(view, {
    connected: { get: () => link.connected },
    page: { get: () => link.page },
    backend: { get: () => link.backend },
  })
  view.run = (...args) => link.run(...args)
  view.waitForPage = (timeoutMs) => waitForPage(view, timeoutMs)
  view.close = () => {
    for (const [event, listener] of passOn) link.off(event, listener)
  }
  return view
}

/** Whether `header` is `Bearer <token>`, compared in constant time. */
export function bearerMatches(header, token) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '')
  if (!m) return false
  const given = Buffer.from(m[1])
  const want = Buffer.from(token)
  return given.length === want.length && timingSafeEqual(given, want)
}

function refuse(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

/**
 * The endpoint, for httpServer's `handle`.
 * @param {{ token: string, link: import('./relay.js').SharedLink,
 *   makeServer: (link: ReturnType<typeof linkView>) => import('@modelcontextprotocol/sdk/server/index.js').Server,
 *   log?: (line: string) => void }} options
 * @returns {{ handle(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<boolean>, close(): Promise<void>, readonly sessions: number }}
 */
export function mcpOverHttp({ token, link, makeServer, log = () => {} }) {
  /** @type {Map<string, { transport: StreamableHTTPServerTransport, end(): Promise<void> }>} */
  const sessions = new Map()

  const open = async () => {
    const view = linkView(link)
    const server = makeServer(view)
    let ended = false
    const end = async () => {
      if (ended) return
      ended = true
      view.close()
      if (transport.sessionId) sessions.delete(transport.sessionId)
      await server.close().catch(() => {})
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, end })
        log(`An agent connected over HTTP (${sessions.size} now).`)
      },
    })
    transport.onclose = () => void end()
    await server.connect(transport)
    return { transport, end }
  }

  return {
    get sessions() {
      return sessions.size
    },
    async handle(req, res) {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== MCP_PATH) return false
      if (req.headers.origin) {
        refuse(res, 403, 'This endpoint is for agents, not for web pages.')
        return true
      }
      if (!bearerMatches(req.headers.authorization, token)) {
        res.setHeader('www-authenticate', 'Bearer')
        refuse(res, 401, 'Give the pairing token: Authorization: Bearer <token> (scanruler-mcp --pair prints it).')
        return true
      }
      const id = req.headers['mcp-session-id']
      const known = typeof id === 'string' ? sessions.get(id) : undefined
      if (known) {
        await known.transport.handleRequest(req, res)
        return true
      }
      if (typeof id === 'string') {
        // A session this copy does not know: the app restarted since. The
        // client starts a new one on a 404.
        refuse(res, 404, 'No such session; start a new one.')
        return true
      }
      if (req.method !== 'POST') {
        refuse(res, 400, 'Start a session with an initialize request.')
        return true
      }
      const session = await open()
      await session.transport.handleRequest(req, res)
      // Not an initialize request after all: the transport refused it and
      // made no session, so nothing holds this one.
      if (!session.transport.sessionId) await session.end()
      return true
    },
    async close() {
      await Promise.all([...sessions.values()].map((s) => s.end()))
    },
  }
}
