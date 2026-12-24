import { expect, test } from 'bun:test'
import type { Session } from '../../../shared/types'
import { reconcileFailedSend } from '../send-recovery'

const prior = { role: 'user', id: 'prior', content: 'same', timestamp: 1 } as const
const preview = { ...prior, id: 'new', isPending: true, isQueued: true }
const current = { messages: [prior, preview], isProcessing: true } as Session

test('queue failure rolls back only this preview and uses live Host processing state', () => {
  for (const isProcessing of [true, false]) {
    const host = { ...current, messages: [prior], isProcessing }
    expect(reconcileFailedSend(current, host, 'new', true)).toEqual({ messages: [prior], isProcessing })
  }
  expect(reconcileFailedSend(current, null, 'new', true).isProcessing).toBe(true)
  expect(reconcileFailedSend(current, null, 'new', false).isProcessing).toBe(false)
})

test('a lost response reconciles by message id even when another message has identical text', () => {
  const saved = { ...prior, id: 'new' }
  const host = { ...current, messages: [prior, saved] }
  expect(reconcileFailedSend(current, host, 'new', false).messages).toEqual([prior, saved])
})
