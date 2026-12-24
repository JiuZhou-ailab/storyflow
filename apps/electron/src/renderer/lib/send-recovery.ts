import type { Message, Session } from '../../shared/types'
import type { SessionSendResult } from '../contexts/session-creation-transaction'

export function reconcileFailedSend(
  current: Session,
  host: Session | null,
  optimisticId: string | undefined,
  wasProcessing: boolean,
) {
  const match = host?.messages.find(message => message.role === 'user' && message.id === optimisticId)
  const messages = current.messages.flatMap(message => {
    if (message.id !== optimisticId || !message.isPending) return [message]
    return match ? [match] : []
  })
  const otherPending = messages.some(message => message.role === 'user' && message.isPending)
  return {
    messages,
    isProcessing: otherPending || (host?.isProcessing ?? (wasProcessing && current.isProcessing)),
  }
}

/**
 * Work out what happened to a send whose RPC failed. GET_MESSAGES includes Host memory before the
 * durability flush, so a matching ID alone cannot stand in for the lost result.
 */
export async function recoverFailedSend({
  getSession,
  updateSession,
  subscribe,
  loadHost,
  optimisticMessageId,
  wasProcessing,
  errorMessage,
}: {
  getSession: () => Session | null | undefined
  updateSession: (update: (session: Session) => Partial<Session>) => void
  /** Called after every change to the session; returns the unsubscribe function. */
  subscribe: (listener: () => void) => () => void
  /** Omitted before preview or when a first send was explicitly refused. */
  loadHost?: () => Promise<Session | null>
  optimisticMessageId: string | undefined
  wasProcessing: boolean
  errorMessage: Message
}): Promise<SessionSendResult> {
  const isConfirmed = () => Boolean(optimisticMessageId && getSession()?.messages.some(message =>
    message.id === optimisticMessageId && message.role === 'user' && message.isPending === false))
  if (isConfirmed()) return 'accepted'

  let host: Session | null = null
  let runStateChanged = false
  if (loadHost) {
    // Take back the preview's busy flag first. What changes it from here on is a real run event;
    // a title update also replaces the session object but says nothing about the run.
    updateSession(session => ({
      isProcessing: session.isProcessing && (wasProcessing || session.messages.some(message =>
        message.id !== optimisticMessageId && message.role === 'user' && message.isPending)),
    }))
    let isProcessing = getSession()?.isProcessing
    const unsubscribe = subscribe(() => {
      const next = getSession()?.isProcessing
      if (next !== isProcessing) runStateChanged = true
      isProcessing = next
    })
    host = await loadHost().catch(() => null).finally(unsubscribe)
    if (isConfirmed()) return 'accepted'
  }

  const stored = Boolean(optimisticMessageId && host?.messages.some(message =>
    message.id === optimisticMessageId && message.role === 'user' && message.isPending === false))
  updateSession(session => {
    const recovery = optimisticMessageId || loadHost
      ? reconcileFailedSend(session, host, optimisticMessageId, wasProcessing)
      : session
    return {
      isProcessing: runStateChanged ? session.isProcessing : recovery.isProcessing,
      messages: stored ? recovery.messages : [...recovery.messages, errorMessage],
    }
  })
  return stored ? 'accepted' : 'unknown'
}
