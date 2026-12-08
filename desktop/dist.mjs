// SPDX-License-Identifier: AGPL-3.0-only
// Package the desktop app with electron-builder: an installer or image for
// this platform (or the ones named: --linux, --win, --mac) in release/.
// electron-builder is run through npx at a fixed version rather than kept as
// a dependency: it is a build tool only, nothing of it goes into the app,
// and some of its own dependencies carry licenses outside the project's list.
// The version is the app's, which lives only in the root package.json.
//
// Prereqs: npm run build (dist/), npm --prefix mcp ci, npm --prefix desktop ci.
//   npm --prefix desktop run dist [-- --linux|--win|--mac]
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const BUILDER = 'electron-builder@26.18.0'
const here = fileURLToPath(new URL('.', import.meta.url))
const root = new URL('../', import.meta.url)
const { version } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
if (!existsSync(new URL('dist/_headers', root))) {
  process.stderr.write('dist/ is not built: run npm run build first.\n')
  process.exit(1)
}
const result = spawnSync('npx', ['--yes', BUILDER, '--publish', 'never', `-c.extraMetadata.version=${version}`, ...process.argv.slice(2)], {
  cwd: here,
  stdio: 'inherit',
  shell: process.platform === 'win32',
})
process.exit(result.status ?? 1)
