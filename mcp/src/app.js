// SPDX-License-Identifier: AGPL-3.0-only
// The server as the desktop app runs it, in its main process: it holds the
// port its own window connects to, paired from the start, and answers agents
// over HTTP at /mcp (http.js). An agent that starts scanruler-mcp on stdio
// besides — the app's `--mcp` — finds the port held and sends its calls
// through this one, as any second copy does (relay.js); one that got the
// port first holds it instead, and the app relays through it until it stops.

import { readFileSync } from 'node:fs'
import { configDir, DEFAULT_PORT, loadConfig, loadFolders, loadLastProject, loadRemembered, portStateDir, saveFolders, saveLastProject, saveRemembered } from './config.js'
import { MCP_PATH, mcpOverHttp } from './http.js'
import { originAllowed } from './link.js'
import { createMcpServer } from './mcp.js'
import { SharedLink } from './relay.js'
import { httpServer } from './serve.js'

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

/** The port the app holds: SCANRULER_MCP_PORT, else the usual one. */
export function appPort(env = process.env) {
  const port = Number(env.SCANRULER_MCP_PORT || DEFAULT_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`SCANRULER_MCP_PORT ${env.SCANRULER_MCP_PORT} is not a port.`)
  return port
}

/** The pairing token, the one every copy of the server on this computer uses. */
export function appToken(env = process.env) {
  return env.SCANRULER_MCP_TOKEN || loadConfig().token
}

/** What the agents are told to set up, for the app's port and token. */
export function agentSetup({ port, token, launcher }) {
  const url = `http://127.0.0.1:${port}${MCP_PATH}`
  return {
    url,
    header: `Authorization: Bearer ${token}`,
    claudeCode: `claude mcp add --transport http scanruler ${url} --header "Authorization: Bearer ${token}"`,
    ...(launcher ? { stdio: { command: launcher.command, args: launcher.args } } : {}),
  }
}

/**
 * Start the server in the app.
 * @param {{ outDir: string, showWindow: () => Promise<boolean>, log?: (line: string) => void,
 *   port?: number, token?: string }} options — `showWindow` brings the app's
 *   window up (scanruler_open), true when there is one.
 * @returns {{ port: number, token: string, link: SharedLink, http: import('node:http').Server, close(): Promise<void> }}
 */
export function startAppServer({ outDir, showWindow, log = () => {}, port = appPort(), token = appToken() }) {
  const stateDir = portStateDir(port)
  const config = { file: `${configDir()}/config.json` }
  // The endpoint answers only once the port is held, after `mcp` is made.
  const http = httpServer({ allowOrigin: (origin) => originAllowed(origin), version: VERSION, handle: (req, res) => mcp.handle(req, res) })
  const link = new SharedLink({ http, port, token, version: VERSION, log })
  const connectHelp = () =>
    (link.error ? `${link.error} ` : '') +
    'The ScanRuler window connects by itself; if it is closed, scanruler_open opens it. The first time, ScanRuler warns that what the agent reads goes to the agent and its model, and connects only once the warning is accepted.'
  const mcp = mcpOverHttp({
    token,
    link,
    log,
    makeServer: (view) =>
      createMcpServer({
        link: view,
        version: VERSION,
        cwd: outDir,
        outDir,
        connectHelp,
        serverInfo: () => ({ name: 'scanruler-mcp', version: VERSION, backend: 'page', host: 'desktop', port, role: link.role, ...(link.role === 'relay' ? { holder: { version: link.holderVersion ?? null } } : {}), tools: 'full', outDir, config: config.file, ...(link.error ? { error: link.error } : {}) }),
        remembered: { load: () => loadRemembered(), save: (commands) => saveRemembered(commands) },
        folderStore: { load: () => loadFolders(stateDir), save: (folders) => saveFolders(folders, stateDir), loadProject: () => loadLastProject(stateDir), saveProject: (project) => saveLastProject(project, stateDir) },
        openPage: showWindow,
        // The window is there or opens at once: no grace for a tab to find
        // its way back.
        openGraceMs: 2_000,
        log,
      }),
  })
  link.on('role', (role) =>
    log(role === 'holder'
      ? `Listening on 127.0.0.1:${port}: the window, and agents at http://127.0.0.1:${port}${MCP_PATH}.`
      : `Port ${port} is held by another scanruler-mcp (an agent's); the window connects to it.`),
  )
  link.start()
  return {
    port,
    token,
    link,
    http,
    async close() {
      await mcp.close()
      link.close()
    },
  }
}
