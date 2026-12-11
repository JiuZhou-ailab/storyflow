// input: Active session state, non-queued transcript messages, loading/prompt flags, and current clock
// output: Pure progress signature and stall-tracker transitions for ProcessingIndicator
// pos: Keeps chat stall detection deterministic and testable without mounting ChatDisplay

import type { Message, Session } from '../../../shared/types'

export const PROCESSING_STALL_THRESHOLD_MS = 60_000

export interface ProcessingProgressTracker {
  sessionId: string
  signature: string
  lastProgressAt: number
}

export interface AdvanceProcessingProgressInput {
  session: Pick<Session, 'id' | 'isProcessing' | 'lastMessageAt' | 'currentStatus' | 'tokenUsage'> | null | undefined
  transcriptMessages: readonly Message[]
  messagesLoading?: boolean
  hasStructuredPrompt?: boolean
  wasIdleOnSameSession?: boolean
  wasStructuredPromptOpen?: boolean
  now?: number
}

function findActiveTurnStartIndex(transcriptMessages: readonly Message[]): number {
  for (let index = transcriptMessages.length - 1; index >= 0; index--) {
    const message = transcriptMessages[index]
    if (message?.role === 'user' && !message.isQueued && !message.isStoppedQueue) {
      return index
    }
  }
  return 0
}

/**
 * Compute a compact signature of observable active-turn progress.
 * Returns null when the session is not actively processing.
 */
export function getProcessingProgressSignature(
  session: Pick<Session, 'isProcessing' | 'currentStatus' | 'tokenUsage'> | null | undefined,
  transcriptMessages: readonly Message[],
): string | null {
  if (!session?.isProcessing) return null

  const turnStart = findActiveTurnStartIndex(transcriptMessages)
  const parts: string[] = [
    String(transcriptMessages.length),
    session.currentStatus?.statusType ?? '',
    session.currentStatus?.message ?? '',
    String(session.tokenUsage?.contextTokens ?? 0),
  ]

  for (let index = turnStart; index < transcriptMessages.length; index++) {
    const message = transcriptMessages[index]
    if (!message) continue
    parts.push([
      message.id,
      message.role,
      typeof message.content === 'string' ? message.content.length : 0,
      message.isStreaming ? '1' : '0',
      message.toolStatus ?? '',
      typeof message.toolResult === 'string' ? message.toolResult.length : 0,
      message.elapsedSeconds ?? '',
      message.toolInput ? '1' : '0',
    ].join(':'))
  }

  return parts.join('|')
}

/**
 * Derive the baseline progress timestamp when attaching to a session
 * that is already processing (e.g., switching panels or finishing lazy-load).
 */
export function getInitialProcessingProgressTimestamp(
  session: Pick<Session, 'lastMessageAt'>,
  transcriptMessages: readonly Message[],
  now = Date.now(),
): number {
  let latest = typeof session.lastMessageAt === 'number' && Number.isFinite(session.lastMessageAt)
    ? session.lastMessageAt
    : 0

  const turnStart = findActiveTurnStartIndex(transcriptMessages)
  for (let index = turnStart; index < transcriptMessages.length; index++) {
    const ts = transcriptMessages[index]?.timestamp
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > latest) {
      latest = ts
    }
  }

  if (latest <= 0) return now
  return Math.min(now, latest)
}

/**
 * Advance the stall-detection tracker purely from the current render inputs.
 */
export function advanceProcessingProgressTracker(
  previous: ProcessingProgressTracker | null,
  {
    session,
    transcriptMessages,
    messagesLoading = false,
    hasStructuredPrompt = false,
    wasIdleOnSameSession = false,
    wasStructuredPromptOpen = false,
    now = Date.now(),
  }: AdvanceProcessingProgressInput,
): ProcessingProgressTracker | null {
  if (!session?.isProcessing || messagesLoading || hasStructuredPrompt) {
    return null
  }

  const signature = getProcessingProgressSignature(session, transcriptMessages)
  if (signature === null) return null

  if (!previous || previous.sessionId !== session.id) {
    const lastProgressAt = (wasIdleOnSameSession || wasStructuredPromptOpen)
      ? now
      : getInitialProcessingProgressTimestamp(session, transcriptMessages, now)
    return {
      sessionId: session.id,
      signature,
      lastProgressAt,
    }
  }

  if (previous.signature === signature) {
    return previous
  }

  return {
    sessionId: session.id,
    signature,
    lastProgressAt: now,
  }
}

export function isProcessingStalled(
  tracker: ProcessingProgressTracker | null,
  now = Date.now(),
  thresholdMs = PROCESSING_STALL_THRESHOLD_MS,
): boolean {
  if (!tracker) return false
  return now - tracker.lastProgressAt >= thresholdMs
}
