// SPDX-License-Identifier: AGPL-3.0-only
// ScanRuler as a desktop app: the built web app (dist/) in an Electron window.
//
// The app is served from an app:// protocol of its own rather than file://,
// where module workers and the WebAssembly fetches do not load. Each response
// carries the headers the hosted app gets from dist/_headers (so the workers
// that need 'unsafe-eval' get it, and no other script does) plus cross-origin
// isolation (see headers.mjs). The page runs sandboxed with no Node in it:
// it is the same code as the website and needs nothing more.
//
//   npm run desktop                           build, then open the window
//   SCANRULER_URL=http://localhost:5173/ npm --prefix desktop start
//                                             the dev server instead of dist/
//   <app> --mcp [options]                     scanruler-mcp on stdio, for an agent
//
// The agent server is part of the app: the main process holds its port, the
// window is paired with it as it opens, and agents reach it over HTTP at /mcp
// or on stdio through `--mcp` (scanruler-mcp's app.js and main.js).
import { app, BrowserWindow, dialog, protocol, shell } from 'electron'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { contentType, headersFor, ISOLATION, parseHeaders } from './headers.mjs'

const require = createRequire(import.meta.url)

const SCHEME = 'app'
const HOST = 'scanruler'
const ORIGIN = `${SCHEME}://${HOST}`

/** Where the built app is: beside the app when packaged, else the repo's dist/. */
const DIST = process.env.SCANRULER_DIST
  ?? (app.isPackaged ? join(process.resourcesPath, 'dist') : fileURLToPath(new URL('../dist/', import.meta.url)))
const DEV_URL = process.env.SCANRULER_URL

// The portable Windows build (electron-builder's launcher sets these) unpacks
// itself to a temporary folder on every start, so what it keeps goes beside
// the .exe, the app's settings and the agent server's token alike: carried on
// a stick, it takes them along. Set before the single-instance lock, which
// lives in the userData folder. Where the .exe cannot write (a read-only
// share, Program Files), the per-user folders are used as before.
const PORTABLE_DIR = app.isPackaged ? process.env.PORTABLE_EXECUTABLE_DIR : undefined
if (PORTABLE_DIR) {
  const data = join(PORTABLE_DIR, 'ScanRuler data')
  try {
    mkdirSync(join(data, 'app'), { recursive: true })
    app.setPath('userData', join(data, 'app'))
    process.env.SCANRULER_MCP_CONFIG_DIR ??= join(data, 'scanruler-mcp')
  } catch (e) {
    process.stderr.write(`Cannot keep the settings beside the program (${e instanceof Error ? e.message : e}); using the user's folders.\n`)
  }
}

// Before the app is ready: a standard, secure scheme is what lets the page
// use module workers, fetch, IndexedDB (the crash recovery) and a real origin
// for the Content-Security-Policy's 'self'.
protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true },
  },
])

/** A request's path decoded once, the same for the file and its headers (an
 *  escaped name must not miss its worker's policy); null if it is malformed. */
function decodedPath(pathname) {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return null
  }
}

/** The file under DIST a decoded path names, or null if it would leave DIST. */
function fileFor(path) {
  const relative = normalize(path).replace(/^[\\/]+/, '')
  const file = join(DIST, relative)
  return file === DIST || file.startsWith(DIST.endsWith(sep) ? DIST : DIST + sep) ? file : null
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/** The header rules of dist/_headers. Without them the app would run with no
 *  Content-Security-Policy at all, so a build without the file does not start. */
function headerRules() {
  const path = join(DIST, '_headers')
  try {
    return parseHeaders(readFileSync(path, 'utf8'))
  } catch (e) {
    dialog.showErrorBox('ScanRuler cannot start', `${path} could not be read (${e instanceof Error ? e.message : e}). Build the app first: npm run build.`)
    app.exit(1)
    return null
  }
}

function serve() {
  const rules = headerRules()
  if (!rules) return false
  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url)
    if (url.host !== HOST) return new Response('Not found', { status: 404 })
    let path = url.pathname === '/' ? '/index.html' : decodedPath(url.pathname)
    let file = path === null ? null : fileFor(path)
    // As on Cloudflare (not_found_handling: single-page-application): a miss
    // is a stale asset name or a deep link, and the app beats a bare 404.
    if (!file || !(await isFile(file))) {
      path = '/index.html'
      file = join(DIST, 'index.html')
    }
    const body = await readFile(file)
    return new Response(body, {
      headers: { ...headersFor(rules, path), ...ISOLATION, 'content-type': contentType(file) },
    })
  })
  return true
}

/** Whether a URL is the app itself, which the window may navigate to. By
 *  scheme and host, not by prefix (localhost:51730 is not localhost:5173);
 *  not by URL.origin either, which is 'null' for app:// outside Chromium. */
function isApp(url) {
  try {
    const to = new URL(url)
    const home = new URL(DEV_URL ?? `${ORIGIN}/`)
    return to.protocol === home.protocol && to.host === home.host
  } catch {
    return false
  }
}

/** Links the system opens for the page: the web, and the imprint's mail and
 *  phone links. Anything else (file:, javascript:, a custom handler) stays shut. */
const EXTERNAL = new Set(['http:', 'https:', 'mailto:', 'tel:'])
function openOutside(url) {
  try {
    if (EXTERNAL.has(new URL(url).protocol)) void shell.openExternal(url)
  } catch {
    // Not a URL; nothing to open.
  }
}

/** The app's icon (make-icon.mjs): the window's on Linux, where nothing else
 *  gives it one; Windows and macOS take theirs from the packaged app. */
const ICON = fileURLToPath(new URL('build/icon.png', import.meta.url))

function openWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    backgroundColor: '#1b1d21',
    title: 'ScanRuler',
    icon: ICON,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  win.removeMenu()
  // Links out of the app (the docs, GitHub, the imprint's address) open in the
  // person's browser or mail app, never in this window, which keeps only the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    openOutside(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (isApp(url)) return
    event.preventDefault()
    openOutside(url)
  })
  // The page asks to stay when there is unsaved work (src/app/useRecovery.ts).
  // A browser puts that question to the person; Electron only keeps the
  // window open, with no word why, so the question is asked here.
  win.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['Leave', 'Stay'],
      defaultId: 1,
      cancelId: 1,
      message: 'Leave ScanRuler?',
      detail: 'Changes since the project was last saved will be lost.',
    })
    if (choice === 0) event.preventDefault()
  })
  // Paired as it opens: the hash switches the page's agent connection on
  // with this port and token (src/commands/agentLink.ts), once the person
  // has accepted the warning about what an agent reads.
  const home = new URL(DEV_URL ?? `${ORIGIN}/`)
  if (agent) home.hash = `agent=${agent.port}:${agent.token}`
  void win.loadURL(home.href)
  return win
}

/** The agent server in this process, once started. */
let agent = null

async function startAgentServer() {
  try {
    const { startAppServer } = await import('scanruler-mcp/src/app.js')
    agent = startAppServer({
      outDir: app.getPath('documents'),
      showWindow: async () => {
        const [win] = BrowserWindow.getAllWindows()
        if (!win) openWindow()
        else {
          if (win.isMinimized()) win.restore()
          win.show()
          win.focus()
        }
        return true
      },
      log: (line) => process.stderr.write(`[scanruler-mcp] ${line}\n`),
    })
  } catch (e) {
    // The app stands without it: measuring needs no agent.
    process.stderr.write(`[scanruler-mcp] The agent server did not start: ${e instanceof Error ? e.message : e}\n`)
  }
}

/** `--mcp`: scanruler-mcp on stdio for an agent, run as Node by this very
 *  binary (ELECTRON_RUN_AS_NODE), with no window. It finds the port held by
 *  the running app and sends its calls through it; with no app running,
 *  scanruler_open starts it (SCANRULER_APP_LAUNCH). This process stays as
 *  long as the server does: the agent watches the process it started. */
function runMcp(switches, args) {
  app.dock?.hide()
  const bin = require.resolve('scanruler-mcp/bin/scanruler-mcp.js')
  // The app as this was started — its switches (--no-sandbox ...) too.
  // An AppImage runs from a mount that goes with the process that made it,
  // and the portable Windows build from a folder its launcher removes: the
  // app is started from the image or the .exe itself, not from in there.
  const exe = (app.isPackaged && (process.env.APPIMAGE || process.env.PORTABLE_EXECUTABLE_FILE)) || process.execPath
  const launch = [exe, ...(app.isPackaged ? [] : [fileURLToPath(new URL('.', import.meta.url))]), ...switches]
  const child = spawn(process.execPath, [bin, ...args], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SCANRULER_MCP_NO_UPDATE: '1', SCANRULER_APP_LAUNCH: JSON.stringify(launch) },
  })
  child.once('exit', (code) => app.exit(code ?? 0))
  child.once('error', (e) => {
    process.stderr.write(`[scanruler-mcp] ${e.message}\n`)
    app.exit(1)
  })
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
}

const MCP_AT = process.argv.indexOf('--mcp')
if (MCP_AT >= 0) {
  app.disableHardwareAcceleration()
  runMcp(process.argv.slice(app.isPackaged ? 1 : 2, MCP_AT), process.argv.slice(MCP_AT + 1))
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows()
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })
  app.whenReady().then(async () => {
    if (!DEV_URL && !serve()) return
    await startAgentServer()
    openWindow()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) openWindow()
    })
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('will-quit', () => {
    void agent?.close()
  })
}
