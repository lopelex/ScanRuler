// SPDX-License-Identifier: AGPL-3.0-only
// --allow-origin takes a URL; the browser sends a bare origin, so a
// trailing slash, a path or an uppercase host still admits the page.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { originAllowed } from '../src/link.js'

test('an allowed origin given as a URL matches the Origin header', () => {
  assert.equal(originAllowed('https://x.example', ['https://x.example/']), true)
  assert.equal(originAllowed('https://x.example', ['https://X.example/app/']), true)
  assert.equal(originAllowed('https://y.example', ['https://x.example/']), false)
  assert.equal(originAllowed('https://x.example', ['not a url']), false)
})

test('the desktop app and other custom schemes are matched as Chromium sends them', () => {
  assert.equal(originAllowed('app://scanruler'), true)
  assert.equal(originAllowed('app://other'), false)
  assert.equal(originAllowed('myapp://host', ['myapp://host/']), true)
  assert.equal(originAllowed('myapp://host', ['myapp:nohost']), false)
})
