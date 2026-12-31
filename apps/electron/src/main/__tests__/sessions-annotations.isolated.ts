// input: Mocked Electron runtime and SessionManager annotation operations
// output: Isolated annotation validation regression coverage
// pos: Main-process SessionManager safety guard without real app services

import { describe, expect, it, mock } from 'bun:test'
import type { AnnotationV1 } from '@craft-agent/core/types'

mock.module('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
  },
}))

mock.module('../logger', () => ({
  sessionLog: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  isDebugMode: false,
  getLogFilePath: () => '/tmp/main.log',
}))

mock.module('../notifications', () => ({
  updateBadgeCount: () => {},
}))

const { SessionManager } = await import('@craft-agent/server-core/sessions')

function makeAnnotation(id: string, extraMeta?: Record<string, unknown>): AnnotationV1 {
  return {
    id,
    schemaVersion: 1,
    createdAt: Date.now(),
    intent: 'highlight',
    body: [{ type: 'highlight' }],
    target: {
      source: { sessionId: 'session-1', messageId: 'msg-1' },
      selectors: [
        { type: 'text-position', start: 0, end: 5 },
        { type: 'text-quote', exact: 'hello' },
      ],
    },
    ...(extraMeta ? { meta: extraMeta } : {}),
  }
}

function createHarness(initialAnnotations: AnnotationV1[] = [], options: { present?: boolean; runtimeState?: string } = {}) {
  const managed = {
    id: 'session-1',
    workspace: { id: 'ws-1' },
    messages: [{ id: 'msg-1', content: 'hello world', annotations: initialAnnotations }],
    ...(options.runtimeState ? { runtimeState: options.runtimeState } : {}),
  }

  let persistCalls = 0
  const events: Array<{ event: any; workspaceId: string }> = []

  // Real construction: SessionManager has no constructor body, so this is
  // cheap — and per-instance stubs below shadow the prototype methods.
  const manager = new SessionManager((_workspaceId, candidate) => candidate.workspace) as any
  manager.sessions = new Map(options.present === false ? [] : [['session-1', managed]])
  manager.persistSession = () => { persistCalls += 1 }
  manager.sendEvent = (event: any, workspaceId: string) => {
    events.push({ event, workspaceId })
  }

  return {
    manager,
    managed,
    get persistCalls() {
      return persistCalls
    },
    events,
  }
}

describe('SessionManager annotation validation', () => {
  it('rejects add when per-message annotation limit is reached', async () => {
    const existing = Array.from({ length: 200 }, (_, i) => makeAnnotation(`ann-${i}`))
    const h = createHarness(existing)

    await expect(h.manager.addMessageAnnotation('session-1', 'msg-1', makeAnnotation('ann-over-limit')))
      .rejects.toThrow('ANNOTATION_LIMIT_REACHED')

    expect(h.managed.messages[0].annotations).toHaveLength(200)
    expect(h.persistCalls).toBe(0)
    expect(h.events).toHaveLength(0)
  })

  it('keeps an oversized draft failure and accepts a shortened retry', async () => {
    const h = createHarness([])
    const oversizedMeta = { blob: 'x'.repeat(40 * 1024) }

    await expect(h.manager.addMessageAnnotation('session-1', 'msg-1', makeAnnotation('ann-big', oversizedMeta)))
      .rejects.toThrow('ANNOTATION_TOO_LARGE')

    expect(h.managed.messages[0].annotations).toHaveLength(0)
    expect(h.persistCalls).toBe(0)
    expect(h.events).toHaveLength(0)

    await h.manager.addMessageAnnotation('session-1', 'msg-1', makeAnnotation('ann-short'))
    expect(h.managed.messages[0].annotations).toHaveLength(1)
    expect(h.persistCalls).toBe(1)
  })

  it('rejects add when the target message no longer exists', async () => {
    const h = createHarness([])

    await expect(h.manager.addMessageAnnotation('session-1', 'missing-message', makeAnnotation('ann-missing')))
      .rejects.toThrow('ANNOTATION_MESSAGE_NOT_FOUND')
  })

  it('accepts an idempotent duplicate annotation', async () => {
    const annotation = makeAnnotation('ann-duplicate')
    const h = createHarness([annotation])

    await h.manager.addMessageAnnotation('session-1', 'msg-1', { ...annotation })

    expect(h.managed.messages[0].annotations).toEqual([annotation])
    expect(h.persistCalls).toBe(0)
    expect(h.events).toHaveLength(0)
  })

  it('rejects update patch with empty selectors array', async () => {
    const existing = [makeAnnotation('ann-1')]
    const h = createHarness(existing)

    await expect(h.manager.updateMessageAnnotation('session-1', 'msg-1', 'ann-1', {
      target: {
        source: { sessionId: 'session-1', messageId: 'msg-1' },
        selectors: [],
      },
    })).rejects.toThrow('ANNOTATION_INVALID_PAYLOAD')

    expect(h.managed.messages[0].annotations).toHaveLength(1)
    expect(h.managed.messages[0].annotations[0]?.id).toBe('ann-1')
    expect(h.persistCalls).toBe(0)
    expect(h.events).toHaveLength(0)
  })

  it('rejects an oversized annotation update', async () => {
    const h = createHarness([makeAnnotation('ann-1')])

    await expect(h.manager.updateMessageAnnotation('session-1', 'msg-1', 'ann-1', {
      meta: { blob: 'x'.repeat(40 * 1024) },
    })).rejects.toThrow('ANNOTATION_TOO_LARGE')

    expect(h.persistCalls).toBe(0)
    expect(h.events).toHaveLength(0)
  })

  it('treats removing an already absent annotation as success', async () => {
    const h = createHarness([])

    await h.manager.removeMessageAnnotation('session-1', 'msg-1', 'ann-already-gone')

    expect(h.persistCalls).toBe(0)
    expect(h.events).toHaveLength(0)
  })

  it('still rejects removal when the message is missing', async () => {
    const h = createHarness([])

    await expect(h.manager.removeMessageAnnotation('session-1', 'missing-message', 'ann-gone'))
      .rejects.toThrow('ANNOTATION_MESSAGE_NOT_FOUND')
  })

  it('handles update and delete failures without an unhandled rejection', async () => {
    const h = createHarness([])
    let unhandled = 0
    const onUnhandled = () => { unhandled += 1 }
    process.on('unhandledRejection', onUnhandled)
    try {
      await Promise.all([
        h.manager.updateMessageAnnotation('session-1', 'missing-message', 'ann-gone', {}).catch(() => undefined),
        h.manager.removeMessageAnnotation('session-1', 'missing-message', 'ann-gone').catch(() => undefined),
      ])
      await Promise.resolve()
      expect(unhandled).toBe(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  for (const state of ['missing', 'invalidating'] as const) {
    for (const operation of ['add', 'update', 'remove'] as const) {
      it(`rejects ${operation} when the session is ${state}`, async () => {
        const h = createHarness([], {
          present: state !== 'missing',
          runtimeState: state === 'invalidating' ? 'invalidating' : undefined,
        })
        const invoke = operation === 'add'
          ? h.manager.addMessageAnnotation('session-1', 'msg-1', makeAnnotation('ann-unavailable'))
          : operation === 'update'
            ? h.manager.updateMessageAnnotation('session-1', 'msg-1', 'ann-unavailable', {})
            : h.manager.removeMessageAnnotation('session-1', 'msg-1', 'ann-unavailable')

        await expect(invoke).rejects.toThrow('ANNOTATION_SESSION_NOT_FOUND')
        expect(h.persistCalls).toBe(0)
        expect(h.events).toHaveLength(0)
      })
    }
  }
})
