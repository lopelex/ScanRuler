// SPDX-License-Identifier: AGPL-3.0-only
// The app's icon, build/icon.png, made from the site's mark
// (public/scanruler-mark.svg) at 1024 px — electron-builder makes the
// Windows .ico and the macOS .icns from it, and the window takes it on Linux.
// Rendered by Electron itself, so no image tool is needed: run it again when
// the mark changes, and commit the result.
//
//   npx --prefix desktop electron desktop/make-icon.mjs     (xvfb-run -a … without a display)
import { app, BrowserWindow } from 'electron'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SIZE = 1024
const svg = readFileSync(new URL('../public/scanruler-mark.svg', import.meta.url), 'utf8')
  .replace(/width="\d+" height="\d+"/, `width="${SIZE}" height="${SIZE}"`)
const out = fileURLToPath(new URL('build/icon.png', import.meta.url))

app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  try {
    await render()
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : e}\n`)
    process.exitCode = 1
  }
  app.quit()
})

/** Drawn on a canvas of its own size, not captured from a window: a window
 *  as tall as the icon is cut to the screen on most displays. */
async function render() {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } })
  await win.loadURL('data:text/html;charset=utf-8,<!doctype html><title>icon</title>')
  const png = await win.webContents.executeJavaScript(`(async () => {
    const img = new Image()
    img.src = 'data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}'
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = ${SIZE}
    canvas.getContext('2d').drawImage(img, 0, 0, ${SIZE}, ${SIZE})
    return canvas.toDataURL('image/png')
  })()`)
  mkdirSync(new URL('build/', import.meta.url), { recursive: true })
  writeFileSync(out, Buffer.from(png.slice(png.indexOf(',') + 1), 'base64'))
  win.destroy()
  process.stdout.write(`${out}: ${SIZE}×${SIZE}\n`)
}
