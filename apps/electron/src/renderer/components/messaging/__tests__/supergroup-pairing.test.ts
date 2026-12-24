// input: Telegram supergroup pairing dialog
// output: Deadline checks for polling and clipboard actions
// pos: Renderer pairing lifecycle contract

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

test('supergroup pairing enforces the deadline even when timers run late', () => {
  const source = readFileSync(new URL('../TelegramSupergroupPairingDialog.tsx', import.meta.url), 'utf8')
  expect(source).toContain('disabled={expired}')
  expect(source).toContain('if (!pairCommand || !expiresAt || Date.now() >= expiresAt) return')
  expect(source).toContain('if (!open || !code || !expiresAt || expired) return')
  expect(source).toContain('if (cancelled || Date.now() >= expiresAt) return')
  expect(source).toContain('setGeneration(value => value + 1)')
})
