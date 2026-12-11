import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  PROCESSING_STALL_THRESHOLD_MS,
  advanceProcessingProgressTracker,
  getInitialProcessingProgressTimestamp,
  getProcessingProgressSignature,
  isProcessingStalled,
} from '../processing-stall'
import type { Message, Session } from '../../../../shared/types'

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    workspaceId: 'ws-1',
    workspaceName: 'Test',
    messages: [],
    isProcessing: true,
    lastMessageAt: 100_000,
    ...overrides,
  }
}

describe('processing-stall detection', () => {
  it('returns null progress signature when not processing', () => {
    const messages: Message[] = [{ id: 'u1', role: 'user', content: 'hi', timestamp: 100 }]
    expect(getProcessingProgressSignature(makeSession({ isProcessing: false }), messages)).toBeNull()
  })

  it('changes signature on streaming text, tool activity, task progress, status, and token updates', () => {
    const baseMessages: Message[] = [
      { id: 'u1', role: 'user', content: 'hello', timestamp: 1000 },
      { id: 'a1', role: 'assistant', content: 'Hel', isStreaming: true, timestamp: 1100 },
    ]
    const session = makeSession()

    const sig1 = getProcessingProgressSignature(session, baseMessages)
    const sigDelta = getProcessingProgressSignature(session, [
      baseMessages[0]!,
      { ...baseMessages[1]!, content: 'Hello world' },
    ])
    expect(sigDelta).not.toBe(sig1)

    const sigToolStart = getProcessingProgressSignature(session, [
      ...baseMessages,
      { id: 't1', role: 'tool', content: '', toolName: 'Bash', toolUseId: 'tu-1', toolStatus: 'executing', timestamp: 1200 },
    ])
    expect(sigToolStart).not.toBe(sigDelta)

    const sigTaskProgress = getProcessingProgressSignature(session, [
      ...baseMessages,
      { id: 't1', role: 'tool', content: '', toolName: 'Task', toolUseId: 'tu-1', toolStatus: 'backgrounded', elapsedSeconds: 5, timestamp: 1200 },
    ])
    const sigTaskProgressNext = getProcessingProgressSignature(session, [
      ...baseMessages,
      { id: 't1', role: 'tool', content: '', toolName: 'Task', toolUseId: 'tu-1', toolStatus: 'backgrounded', elapsedSeconds: 10, timestamp: 1200 },
    ])
    expect(sigTaskProgressNext).not.toBe(sigTaskProgress)

    const sigStatus = getProcessingProgressSignature(
      makeSession({ currentStatus: { message: 'Retrying...', statusType: 'retrying' } }),
      baseMessages,
    )
    expect(sigStatus).not.toBe(sig1)

    const sigTokens = getProcessingProgressSignature(
      makeSession({ tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 1200, costUsd: 0 } }),
      baseMessages,
    )
    expect(sigTokens).not.toBe(sig1)
  })

  it('derives initial progress timestamp from latest turn activity and clamps future clocks', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'hello', timestamp: 10_000 },
      { id: 't1', role: 'tool', content: '', toolStatus: 'completed', timestamp: 25_000 },
    ]
    expect(getInitialProcessingProgressTimestamp(makeSession({ lastMessageAt: 15_000 }), messages, 90_000)).toBe(25_000)
    expect(getInitialProcessingProgressTimestamp(makeSession({ lastMessageAt: 120_000 }), messages, 90_000)).toBe(90_000)
    expect(getInitialProcessingProgressTimestamp(makeSession({ lastMessageAt: 0 }), [], 90_000)).toBe(90_000)
  })

  it('triggers stall only after PROCESSING_STALL_THRESHOLD_MS without progress and resets on new progress', () => {
    const messages: Message[] = [{ id: 'u1', role: 'user', content: 'hello', timestamp: 100_000 }]
    const session = makeSession({ lastMessageAt: 100_000 })

    const t0 = 100_000
    const tracker1 = advanceProcessingProgressTracker(null, {
      session,
      transcriptMessages: messages,
      wasIdleOnSameSession: true,
      now: t0,
    })
    expect(isProcessingStalled(tracker1, t0 + PROCESSING_STALL_THRESHOLD_MS - 1)).toBe(false)
    expect(isProcessingStalled(tracker1, t0 + PROCESSING_STALL_THRESHOLD_MS)).toBe(true)

    const tProgress = t0 + PROCESSING_STALL_THRESHOLD_MS + 5_000
    const tracker2 = advanceProcessingProgressTracker(tracker1, {
      session,
      transcriptMessages: [
        ...messages,
        { id: 'a1', role: 'assistant', content: 'Working', isStreaming: true, timestamp: tProgress },
      ],
      now: tProgress,
    })
    expect(isProcessingStalled(tracker2, tProgress)).toBe(false)
    expect(isProcessingStalled(tracker2, tProgress + PROCESSING_STALL_THRESHOLD_MS - 1)).toBe(false)
    expect(isProcessingStalled(tracker2, tProgress + PROCESSING_STALL_THRESHOLD_MS)).toBe(true)
  })

  it('flags an already-stuck session immediately after switching to it', () => {
    const now = 200_000
    const messages: Message[] = [{ id: 'u1', role: 'user', content: 'hello', timestamp: 120_000 }]
    const tracker = advanceProcessingProgressTracker(null, {
      session: makeSession({ id: 'session-2', lastMessageAt: 120_000 }),
      transcriptMessages: messages,
      now,
    })
    expect(isProcessingStalled(tracker, now)).toBe(true)
  })

  it('pauses stall tracking during structured prompts or message loading and resets on resume', () => {
    const messages: Message[] = [{ id: 'u1', role: 'user', content: 'hello', timestamp: 100_000 }]
    const session = makeSession({ lastMessageAt: 100_000 })

    expect(advanceProcessingProgressTracker(null, {
      session,
      transcriptMessages: messages,
      messagesLoading: true,
      now: 200_000,
    })).toBeNull()

    expect(advanceProcessingProgressTracker(null, {
      session,
      transcriptMessages: messages,
      hasStructuredPrompt: true,
      now: 200_000,
    })).toBeNull()

    const resumed = advanceProcessingProgressTracker(null, {
      session,
      transcriptMessages: messages,
      wasStructuredPromptOpen: true,
      now: 200_000,
    })
    expect(resumed?.lastProgressAt).toBe(200_000)
    expect(isProcessingStalled(resumed, 200_000)).toBe(false)
  })

  it('wires stall detection into ChatDisplay ProcessingIndicator without duplicating the stop button', () => {
    const chatDisplaySource = readFileSync(new URL('../ChatDisplay.tsx', import.meta.url), 'utf-8')
    expect(chatDisplaySource).toContain('getProcessingProgressSignature')
    expect(chatDisplaySource).toContain("t('chat.processing.stalled')")
    expect(chatDisplaySource).toContain('hasStructuredPrompt={Boolean(structuredInput)}')
  })
})
