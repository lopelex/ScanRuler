// SPDX-License-Identifier: AGPL-3.0-only
// Opening the pairing link in the user's default browser, so that
// scanruler_open can bring up a ScanRuler tab that is already paired with
// this server — nothing for the user to copy or click but the browser's own
// question whether the site may reach this computer.

import { spawn } from 'node:child_process'

/** A link safe to hand to the shell that opens it: http(s), and none of the
 *  characters cmd.exe reads inside quotes (`%`, `"`, `^`) or spaces. */
const SAFE = /^https?:\/\/[\w.:/#=?&~-]+$/

/** The program and its arguments that open `url` in the default browser. */
export function openCommand(url, platform = process.platform) {
  // `start` is cmd's; its first quoted argument is a window title, hence "".
  if (platform === 'win32') return { command: 'cmd', args: ['/d', '/c', 'start', '""', `"${url}"`], verbatim: true }
  if (platform === 'darwin') return { command: 'open', args: [url], verbatim: false }
  return { command: 'xdg-open', args: [url], verbatim: false }
}

/** Open `url` in the default browser. Resolves true once the opener has
 *  started — whether a browser came up is for the caller to find out (the
 *  page connecting) — and false when the link is not one to open or the
 *  opener could not be started. */
export function openInBrowser(url, platform = process.platform) {
  if (!SAFE.test(url)) return Promise.resolve(false)
  const { command, args, verbatim } = openCommand(url, platform)
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true, windowsVerbatimArguments: verbatim })
    } catch {
      resolve(false)
      return
    }
    child.once('error', () => resolve(false))
    child.once('spawn', () => {
      child.unref()
      resolve(true)
    })
  })
}

/** The desktop app to start in place of a browser tab: SCANRULER_APP_LAUNCH,
 *  the program and its arguments as a JSON array, which the app's `--mcp`
 *  sets for the copy it runs. Null when not set or not such an array. */
export function appLaunch(env = process.env) {
  try {
    const launch = JSON.parse(env.SCANRULER_APP_LAUNCH ?? '')
    if (!Array.isArray(launch) || launch.length === 0 || !launch.every((a) => typeof a === 'string')) return null
    return { command: launch[0], args: launch.slice(1) }
  } catch {
    return null
  }
}

/** Start the desktop app, on its own: true once it has started. Its window
 *  pairs itself; a second start of a running app only brings it forward. */
export function openApp({ command, args }, env = process.env) {
  // This copy runs as Node inside the app's own binary; the app it starts
  // must not.
  const { ELECTRON_RUN_AS_NODE: _, SCANRULER_APP_LAUNCH: __, ...rest } = env
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: false, env: rest })
    } catch {
      resolve(false)
      return
    }
    child.once('error', () => resolve(false))
    child.once('spawn', () => {
      child.unref()
      resolve(true)
    })
  })
}
