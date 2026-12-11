<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# ScanRuler desktop (prototype)

The built web app (`dist/`) in an Electron window, with the agent server
(`scanruler-mcp`, from `mcp/`) built into its main process. Nothing in `src/`
or `plugins/` knows about it: the page is the same code as the website, run
sandboxed with no Node in it.

```bash
npm --prefix mcp install       # the agent server the app takes in
npm --prefix desktop install   # Electron itself is fetched on the first start
npm run desktop                # build dist/, then open the window
SCANRULER_URL=http://localhost:5173/ npm --prefix desktop start   # against npm run dev, hot reload included
npm run desktop:dist           # build dist/, then package the app for this platform
```

## How it serves the app

`main.mjs` registers an `app://scanruler/` protocol and answers it from
`dist/`. Under `file://`, module workers and the WebAssembly fetches would not
load. Every response carries:

- the headers the hosted app gets from `dist/_headers`, read by `headers.mjs`
  the way Cloudflare reads it, so the workers that load `occt-wasm` and
  `manifold-3d` get `'unsafe-eval'` and nothing else does;
- cross-origin isolation (COOP `same-origin`, COEP `credentialless`), so the
  page has `SharedArrayBuffer` and the alignment's helper workers
  (`src/core/deviation/icpPool.ts`) run, which they do not on the website.

A path that is not a file (or does not decode) is answered with `index.html`,
as on Cloudflare. Without `dist/_headers` the app refuses to start rather than
run with no policy. Links out of the app (`http:`, `https:`, `mailto:`,
`tel:`) open in the system's browser or mail app; nothing else opens. Closing
with unsaved work asks first, as a browser does: Electron on its own would
keep the window open without saying why.

## Checking it

```bash
npm run build
node desktop/e2e-desktop.mjs                 # xvfb-run -a … on Linux without a display
```

In a container where Chromium's sandbox cannot start (the SUID helper in
`node_modules/electron/dist/chrome-sandbox` is not root-owned), add
`ELECTRON_EXTRA_ARGS=--no-sandbox` for the check only.

## The agent server in the app

The main process holds the agent port (7317, or `SCANRULER_MCP_PORT`) with
`scanruler-mcp`'s `src/app.js`, and opens the window with the pairing link in
its address, so the window connects by itself (the first time, once the
warning about what an agent reads is accepted). The token is the one every
copy of the server on this computer shares (`scanruler-mcp`'s config folder,
or `SCANRULER_MCP_TOKEN`). An agent reaches the app two ways:

- **Over HTTP**, while the app runs: `http://127.0.0.1:7317/mcp`, with the
  header `Authorization: Bearer <token>`. A request from a web page (one with
  an `Origin` header) is turned away.
- **On stdio**, with the app's own binary: `<app> --mcp` runs the server as
  Node (`ELECTRON_RUN_AS_NODE`) with no window. With the app running it sends
  its calls through the app; without, `scanruler_open` starts the app. Options
  after `--mcp` are the server's (`--tools compact`, …).

`<app> --mcp --pair` prints the port, the token and both setups, for Claude
Code as a command. With `npm --prefix desktop start`, `<app>` is
`desktop/node_modules/.bin/electron desktop`.

An AppImage run with `APPIMAGE_EXTRACT_AND_RUN=1` (where there is no FUSE)
lists what it extracts on stdout, which is the stdio channel: use the HTTP
endpoint there, or the `.deb`.

## Packaging

`desktop/dist.mjs` runs electron-builder (through npx, at a fixed version: a
build tool that ships nothing, some of whose dependencies carry licenses
outside the project's list) with the app's version from the root
`package.json`. Out of it, in `desktop/release/`: an AppImage and a `.deb` on
Linux, an NSIS installer and a portable `.exe` on Windows, a `.dmg` on
macOS — each built on its own platform (`-- --linux`, `--win`, `--mac` to
choose). `dist/` goes in beside
the app as `resources/dist`, the agent server inside it with its
dependencies.

The portable `.exe` builds on Linux too, without Wine
(`npm run desktop:dist -- --win portable`); the installer needs Wine there.
It installs nothing: each start unpacks the app to a temporary folder and
runs it from there, so it starts slower than the installed one.

What it keeps goes in a `ScanRuler data` folder beside the `.exe`, so it
travels with it: the app's settings, and the agent server's folders and
command list (a `SCANRULER_MCP_CONFIG_DIR` you set wins for those). Its
pairing token is the one the installed app or `npx scanruler-mcp` keeps for
this user, when one is there: the agent port is one per computer, and a copy
with another token is turned away by whichever holds it. Only on a computer
where none was made does it use one of its own, kept beside the `.exe`; it
reads the per-user folder but writes nothing there. Where the `.exe` cannot
write (a write-protected stick, a read-only share), it keeps everything in
the per-user folders as the installed app does (`%APPDATA%`).

The portable and the installed app keep apart settings, so each is its own
single instance: run one of them at a time, since both windows would pair
with the one agent port. Its launcher gives the app no stdin or stdout, so
`--mcp` refuses to start in it and says so: an agent reaches the portable app
over HTTP, or through the installed one's `--mcp`.

The icon, `build/icon.png`, is the site's mark rendered at 1024 px by
`make-icon.mjs`; electron-builder makes the `.ico` and `.icns` from it. Run it
again when the mark changes.

## Not done yet

- Signing (Windows, macOS notarisation) and updates.
- Opening a file from the command line or a file association.
