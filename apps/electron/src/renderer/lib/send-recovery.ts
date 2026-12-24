import type { Session } from '../../shared/types'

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
