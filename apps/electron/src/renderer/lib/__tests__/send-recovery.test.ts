import { expect, test } from 'bun:test'
import type { Session } from '../../../shared/types'
import { reconcileFailedSend, recoverFailedSend } from '../send-recovery'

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

/** Runs a failed send on an idle conversation; `during` is what the Host reports while it is looked up. */
async function recover(during: (session: Session) => Partial<Session>, host: Partial<Session> | null = { messages: [prior], isProcessing: false }) {
  let session: Session = current
  let notify = () => {}
  const updateSession = (update: (session: Session) => Partial<Session>) => {
    session = { ...session, ...update(session) }
    notify()
  }
  const outcome = await recoverFailedSend({
    getSession: () => session,
    updateSession,
    subscribe: listener => { notify = listener; return () => { notify = () => {} } },
    loadHost: async () => { updateSession(during); return host && { ...current, ...host } },
    optimisticMessageId: 'new',
    wasProcessing: false,
    errorMessage: { role: 'error', id: 'error', content: 'failed', timestamp: 2 },
  })
  return { outcome, isProcessing: session.isProcessing, ids: session.messages.map(message => message.id) }
}

test('a title update during the lookup does not keep the preview\'s busy flag', async () => {
  for (const host of [undefined, null]) {
    expect(await recover(() => ({ name: 'new title' }), host))
      .toEqual({ outcome: 'unknown', isProcessing: false, ids: ['prior', 'error'] })
  }
})

test('a run that starts during the lookup outranks the older Host answer', async () => {
  expect((await recover(() => ({ isProcessing: true }))).isProcessing).toBe(true)
})

test('a confirmation during the lookup counts as sent', async () => {
  expect(await recover(session => ({
    isProcessing: true,
    messages: session.messages.map(message => message.id === 'new' ? { ...message, isPending: false } : message),
  }))).toEqual({ outcome: 'accepted', isProcessing: true, ids: ['prior', 'new'] })
})

test('a durable Host lookup confirms a lost response without a reconnect', async () => {
  for (const isPending of [undefined, true, false]) {
    const result = await recover(() => ({}), { messages: [prior, { ...preview, isPending }] })
    expect(result.outcome).toBe(isPending === false ? 'accepted' : 'unknown')
    expect(result.ids.includes('error')).toBe(isPending !== false)
  }
})
