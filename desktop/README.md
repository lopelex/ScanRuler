<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# ScanRuler desktop (prototype)

The built web app (`dist/`) in an Electron window. Nothing in `src/` or
`plugins/` knows about it: the page is the same code as the website, run
sandboxed with no Node in it.

```bash
npm --prefix desktop install   # Electron itself is fetched on the first start
npm run desktop                # build dist/, then open the window
SCANRULER_URL=http://localhost:5173/ npm --prefix desktop start   # against npm run dev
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

## Not done yet

- Packaging, signing and updates (`electron-builder` or Electron Forge, a
  further dependency to agree on first).
- The agent link: `scanruler-mcp` accepts pages by origin, and `app://`
  is not one it knows (`mcp/src/link.js`).
- Opening a file from the command line or a file association.
