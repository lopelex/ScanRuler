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
import { app, BrowserWindow, dialog, protocol, shell } from 'electron'
import { readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { contentType, headersFor, ISOLATION, parseHeaders } from './headers.mjs'

const SCHEME = 'app'
const HOST = 'scanruler'
const ORIGIN = `${SCHEME}://${HOST}`

/** Where the built app is: beside the app when packaged, else the repo's dist/. */
const DIST = process.env.SCANRULER_DIST
  ?? (app.isPackaged ? join(process.resourcesPath, 'dist') : fileURLToPath(new URL('../dist/', import.meta.url)))
const DEV_URL = process.env.SCANRULER_URL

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

function openWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    backgroundColor: '#1b1d21',
    title: 'ScanRuler',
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
  void win.loadURL(DEV_URL ?? `${ORIGIN}/`)
  return win
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows()
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })
  app.whenReady().then(() => {
    if (!DEV_URL && !serve()) return
    openWindow()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) openWindow()
    })
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
