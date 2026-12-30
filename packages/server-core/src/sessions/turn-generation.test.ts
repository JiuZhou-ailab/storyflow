// input: Fake agent turns and deterministic gates across stop cleanup and abort
// output: Regression coverage for generation ownership, queue order, and provider errors
// pos: Guards SessionManager turn completion and invalidation persistence
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager, createManagedSession } from './SessionManager'
import { getSessionFilePath } from '@craft-agent/shared/sessions/storage'

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(r => { resolve = r })
  return { promise, resolve }
}
let root: string
let manager: SessionManager
let internal: any
let managed: ReturnType<typeof createManagedSession>
let events: any[]
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'turn-generation-')))
  mkdirSync(join(root, '.craft-agent'))
  writeFileSync(join(root, '.craft-agent/config.json'), JSON.stringify({ id: 'directory', name: 'Test', slug: 'test', createdAt: 1, updatedAt: 1 }))
  manager = new SessionManager((_id, session) => session.workspace)
  internal = manager
  managed = createManagedSession({ id: 'turn-test', name: 'Test' }, { id: 'ws', name: 'Test', slug: 'test', rootPath: root, directoryConfigId: 'directory', createdAt: 1 }, { messagesLoaded: true })
  internal.sessions.set(managed.id, managed)
  events = []
  internal.sendEvent = (event: any) => events.push(event)
})
afterEach(async () => {
  await manager.flushAllSessions()
  manager.cleanup()
  rmSync(root, { recursive: true, force: true })
})
function installChat(chat: (...args: any[]) => AsyncGenerator<any>, hooks: { interruptForHandoff?: () => void } = {}) {
  const agent = {
    getModel: () => 'test-model',
    setAllSources() {},
    getSessionId: () => undefined,
    dispose() {},
    forceAbort() {},
    interruptForHandoff: hooks.interruptForHandoff ?? (() => {}),
    waitForNativeTurn: async () => {},
    chat,
  }
  managed.agent = agent as never
  internal.getOrCreateAgentLocked = async () => agent
}

it('queues sends during async completion cleanup and reserves replay admission', async () => {
  const started = gate(), finish = gate(), cleaning = gate(), clear = gate(), allDone = gate()
  const chats: string[] = []
  let active = 0, maxActive = 0
  installChat(async function* (message: string) {
    active++; maxActive = Math.max(maxActive, active); chats.push(message)
    try {
      if (message === 'first') { started.resolve(); await finish.promise }
      yield { type: 'text_complete', text: `reply:${message}` }
      yield { type: 'complete' }
    } finally { active--; if (message === 'third') allDone.resolve() }
  })
  let firstClear = true
  internal.browserPaneManager = {
    async clearVisualsForSession() { if (firstClear) { firstClear = false; cleaning.resolve(); await clear.promise } },
    unbindAllForSession() {},
  }
  const first = manager.sendMessage(managed.id, 'first')
  await started.promise
  await manager.sendMessage(managed.id, 'second')
  finish.resolve()
  await cleaning.promise
  await manager.sendMessage(managed.id, 'third')
  expect(chats).toEqual(['first'])
  expect(managed.isProcessing).toBe(true)
  clear.resolve()
  await first
  await allDone.promise
  expect(chats).toEqual(['first', 'second', 'third'])
  expect(maxActive).toBe(1)
  expect(events.some(event => event.type === 'typed_error')).toBe(false)
})

it('drains a timed-out iterator before the next chat and ignores its stale stop', async () => {
  const started = gate(), abort = gate(), nextStarted = gate(), finishNext = gate(), done = gate()
  const chats: string[] = []
  installChat(async function* (message: string) {
    chats.push(message)
    if (message === 'first') {
      started.resolve(); await abort.promise
      throw new DOMException('late abort', 'AbortError')
    }
    nextStarted.resolve(); await finishNext.promise
    try { yield { type: 'complete' } } finally { done.resolve() }
  })
  const first = manager.sendMessage(managed.id, 'first')
  await started.promise
  const generation = managed.processingGeneration
  await manager.sendMessage(managed.id, 'second')
  await internal.onProcessingStopped(managed.id, 'timeout', generation)
  // Replay admission can advance, but shared Pi chat must not overlap the old iterator.
  await manager.sendMessage(managed.id, 'third')
  expect(chats).toEqual(['first'])
  abort.resolve()
  await first
  await nextStarted.promise
  expect(managed.processingGeneration).toBeGreaterThan(generation)
  await internal.onProcessingStopped(managed.id, 'interrupted', generation)
  expect(managed.isProcessing).toBe(true)
  managed.messageQueue = []
  finishNext.resolve()
  await done.promise
  expect(chats).toEqual(['first', 'second'])
})

it('surfaces a provider error containing aborted as an error', async () => {
  installChat(async function* () { throw new Error('provider transaction aborted by upstream overload') })
  await manager.sendMessage(managed.id, 'request')
  expect(events).toContainEqual(expect.objectContaining({ type: 'error', error: 'provider transaction aborted by upstream overload' }))
  expect(managed.isProcessing).toBe(false)
})

it('ends browser steps on Stop, after the abort is sent, and starts the next turn fresh', async () => {
  const started = gate(), release = gate()
  const order: string[] = []
  const signals: AbortSignal[] = []
  installChat(async function* (message: string) {
    signals.push(managed.turnStop!.signal)
    if (message === 'first') {
      started.resolve(); await release.promise
      yield { type: 'tool_start', toolName: 'browser_tool', toolUseId: 'late', input: { command: 'snapshot' } }
    }
    yield { type: 'complete' }
  })
  ;(managed.agent as any).forceAbort = () => order.push(`abort sent, step stopped: ${managed.turnStop!.signal.aborted}`)
  internal.browserPaneManager = {
    async clearVisualsForSession() {},
    unbindAllForSession() {},
    getOrCreateForSession: () => order.push('page requested'),
    setAgentControl: () => order.push('control claimed'),
    markAgentControlStopping: () => order.push(`marked, step stopped: ${managed.turnStop!.signal.aborted}`),
  }
  const first = manager.sendMessage(managed.id, 'first')
  await started.promise
  const stopping = manager.cancelProcessing(managed.id)
  await Bun.sleep(0)
  release.resolve()
  await Promise.all([first, stopping])
  // The late tool start does not claim the page again.
  expect(order).toEqual(['abort sent, step stopped: false', 'marked, step stopped: true'])

  await manager.sendMessage(managed.id, 'second')
  expect(signals.map(signal => signal.aborted)).toEqual([true, false])
})

it('stops for the user again in a later turn, although control of a window was never given back', async () => {
  let interrupted = 0
  installChat(async function* () {
    await internal.handleBrowserHumanTakeover(managed.id, true, { awaitingUser: true })
    yield { type: 'complete' }
  }, { interruptForHandoff: () => { interrupted += 1 } })
  await manager.sendMessage(managed.id, 'first')
  await manager.sendMessage(managed.id, 'second')
  expect(interrupted).toBe(2)
  expect(events.filter(event => event.type === 'info')).toHaveLength(2)
})

it('does not start a continuation when takeover did not interrupt an active turn', async () => {
  let continuations = 0
  internal.sendMessage = async () => { continuations += 1 }

  await internal.handleBrowserHumanTakeover(managed.id, true)
  await internal.handleBrowserHumanTakeover(managed.id, false)

  expect(continuations).toBe(0)
  expect(internal.browserTakeoverTurns.has(managed.id)).toBe(false)
})

it('says that a step waits for the user when the agent stopped at one', async () => {
  await internal.handleBrowserHumanTakeover(managed.id, true, { awaitingUser: true })
  const waiting = events.filter(event => event.type === 'info').at(-1)
  await internal.handleBrowserHumanTakeover(managed.id, false)
  await internal.handleBrowserHumanTakeover(managed.id, true)
  const taken = events.filter(event => event.type === 'info').at(-1)

  expect(waiting).toMatchObject({ message: 'Waiting for you to confirm this step or complete it yourself.' })
  expect(taken).toMatchObject({ message: 'You have control. AI tool calls are paused.' })
})

it('continues once after returning control only when takeover interrupted the same turn', async () => {
  const started = gate(), release = gate()
  const chats: string[] = []
  let interrupted = 0
  let resumeCount = 0
  installChat(async function* (message: string) {
    chats.push(message)
    if (message === 'first') {
      started.resolve()
      await release.promise
    } else {
      resumeCount += 1
    }
    yield { type: 'complete' }
  }, { interruptForHandoff: () => { interrupted += 1 } })

  const first = manager.sendMessage(managed.id, 'first')
  await started.promise
  await internal.handleBrowserHumanTakeover(managed.id, true)
  release.resolve()
  await first
  await internal.handleBrowserHumanTakeover(managed.id, false)

  expect(interrupted).toBe(1)
  expect(chats).toEqual(['first', expect.any(String)])
  expect(resumeCount).toBe(1)
  expect(internal.browserTakeoverTurns.has(managed.id)).toBe(false)
})

it('does not continue after the user sends a new message during takeover', async () => {
  const started = gate(), release = gate(), followUpStarted = gate()
  const chats: string[] = []
  let resumeCount = 0
  installChat(async function* (message: string) {
    chats.push(message)
    if (message === 'first') {
      started.resolve()
      await release.promise
    } else if (message === 'user follow-up') {
      followUpStarted.resolve()
    } else {
      resumeCount += 1
    }
    yield { type: 'complete' }
  })

  const first = manager.sendMessage(managed.id, 'first')
  await started.promise
  await internal.handleBrowserHumanTakeover(managed.id, true)
  const followUp = manager.sendMessage(managed.id, 'user follow-up')
  release.resolve()
  await followUpStarted.promise
  await Promise.all([first, followUp])
  await internal.handleBrowserHumanTakeover(managed.id, false)

  expect(chats).toEqual(['first', 'user follow-up'])
  expect(resumeCount).toBe(0)
})

it('does not resume when a real user send marks takeover cancelled', async () => {
  const chats: string[] = []
  let resumeCount = 0
  installChat(async function* (message: string) {
    chats.push(message)
    if (message !== 'user follow-up') {
      resumeCount += 1
    }
    yield { type: 'complete' }
  })

  // Seed an interrupted takeover, then let the real user send run after the
  // interrupted turn has stopped. This isolates the cancelled guard from the
  // generation and processing guards below it.
  managed.isProcessing = true
  await internal.handleBrowserHumanTakeover(managed.id, true)
  const takeoverGeneration = managed.processingGeneration
  managed.isProcessing = false
  await manager.sendMessage(managed.id, 'user follow-up')
  expect(internal.browserTakeoverTurns.get(managed.id)?.cancelled).toBe(true)

  // Keep the other release guards neutral so this assertion protects cancelled itself.
  managed.isProcessing = false
  managed.processingGeneration = takeoverGeneration
  await internal.handleBrowserHumanTakeover(managed.id, false)

  expect(chats).toEqual(['user follow-up'])
  expect(resumeCount).toBe(0)
  expect(internal.browserTakeoverTurns.has(managed.id)).toBe(false)
})

it('does not continue when takeover is released with resume false', async () => {
  const started = gate(), release = gate()
  const chats: string[] = []
  let resumeCount = 0
  installChat(async function* (message: string) {
    chats.push(message)
    if (message === 'first') {
      started.resolve()
      await release.promise
    } else {
      resumeCount += 1
    }
    yield { type: 'complete' }
  })

  const first = manager.sendMessage(managed.id, 'first')
  await started.promise
  await internal.handleBrowserHumanTakeover(managed.id, true)
  release.resolve()
  await first
  await internal.handleBrowserHumanTakeover(managed.id, false, { resume: false })

  expect(chats).toEqual(['first'])
  expect(resumeCount).toBe(0)
  expect(internal.browserTakeoverTurns.has(managed.id)).toBe(false)
})

it('cancels takeover continuation through the real cancelProcessing path', async () => {
  const started = gate(), release = gate()
  const chats: string[] = []
  let resumeCount = 0
  installChat(async function* (message: string) {
    chats.push(message)
    if (message === 'first') {
      started.resolve()
      await release.promise
    } else {
      resumeCount += 1
    }
    yield { type: 'complete' }
  })

  const first = manager.sendMessage(managed.id, 'first')
  await started.promise
  await internal.handleBrowserHumanTakeover(managed.id, true)
  const stopping = manager.cancelProcessing(managed.id)
  release.resolve()
  await Promise.all([first, stopping])
  await internal.handleBrowserHumanTakeover(managed.id, false)

  expect(chats).toEqual(['first'])
  expect(resumeCount).toBe(0)
  expect(internal.browserTakeoverTurns.has(managed.id)).toBe(false)
})

it('does not resume when the interrupted turn generation is stale', async () => {
  const started = gate(), release = gate()
  const chats: string[] = []
  let resumeCount = 0
  installChat(async function* (message: string) {
    chats.push(message)
    if (message === 'first') {
      started.resolve()
      await release.promise
    } else {
      resumeCount += 1
    }
    yield { type: 'complete' }
  })

  const first = manager.sendMessage(managed.id, 'first')
  await started.promise
  await internal.handleBrowserHumanTakeover(managed.id, true)
  release.resolve()
  await first
  managed.processingGeneration += 1
  await internal.handleBrowserHumanTakeover(managed.id, false)

  expect(chats).toEqual(['first'])
  expect(resumeCount).toBe(0)
  expect(internal.browserTakeoverTurns.has(managed.id)).toBe(false)
})

it('does not resume when the interrupted turn is stop-requested', async () => {
  const started = gate(), release = gate()
  const chats: string[] = []
  let resumeCount = 0
  installChat(async function* (message: string) {
    chats.push(message)
    if (message === 'first') {
      started.resolve()
      await release.promise
    } else {
      resumeCount += 1
    }
    yield { type: 'complete' }
  })

  const first = manager.sendMessage(managed.id, 'first')
  await started.promise
  await internal.handleBrowserHumanTakeover(managed.id, true)
  release.resolve()
  await first
  managed.stopRequested = true
  await internal.handleBrowserHumanTakeover(managed.id, false)

  expect(chats).toEqual(['first'])
  expect(resumeCount).toBe(0)
  expect(internal.browserTakeoverTurns.has(managed.id)).toBe(false)
})

it('restores deferred writes across an invalidation epoch and resumes queued work', async () => {
  managed.runtimeState = 'invalidating'
  managed.runtimeEpoch = 1
  managed.messages.push({ id: 'reply', role: 'assistant', content: 'completed during exclusive operation', timestamp: 1 })
  internal.persistSession(managed)
  // A later shutdown/invalidation owner still owes this same live object's write.
  managed.runtimeEpoch = 2
  const claim = { sessions: [managed], runtimeEpochs: new Map([[managed.id, 2]]), workspace: managed.workspace, rootKeys: [], token: Symbol() }
  internal.projectLifecycle.restoreProjectInvalidation(claim)
  await manager.flushSession(managed.id)
  expect(readFileSync(getSessionFilePath(root, managed.id), 'utf8')).toContain('completed during exclusive operation')
  const replayed = gate()
  installChat(async function* () { try { yield { type: 'complete' } } finally { replayed.resolve() } })
  managed.messages.push({ id: 'queued', role: 'user', content: 'queued request', isQueued: true, timestamp: 2 })
  internal.projectLifecycle.releaseProjectTransition(claim)
  await replayed.promise
  expect(managed.messages.find(message => message.id === 'queued')?.isQueued).toBeFalsy()
})

it('unrefs stop fallback timers and clears them on a new turn, disposal, and cleanup', async () => {
  managed.isProcessing = true
  managed.agent = { forceAbort() {}, dispose() {} } as never
  await manager.cancelProcessing(managed.id)
  expect(internal.stopTimers.get(managed).hasRef()).toBe(false)
  internal.setProcessing(managed, true)
  expect(internal.stopTimers.has(managed)).toBe(false)
  await manager.cancelProcessing(managed.id)
  await internal.disposeManagedAgentRuntime(managed, 'test')
  expect(internal.stopTimers.has(managed)).toBe(false)
  managed.isProcessing = true
  await manager.cancelProcessing(managed.id)
  manager.cleanup()
  expect(internal.stopTimers.size).toBe(0)
  managed.isProcessing = false
})

it('flushes a deferred write when shutdown acquires a newer runtime epoch', async () => {
  managed.runtimeState = 'invalidating'
  managed.runtimeEpoch = 1
  managed.messages.push({ id: 'deferred', role: 'assistant', content: 'durable on shutdown', timestamp: 1 })
  internal.persistSession(managed)
  managed.runtimeState = undefined
  await manager.shutdown()
  expect(managed.runtimeEpoch).toBe(2)
  expect(readFileSync(getSessionFilePath(root, managed.id), 'utf8')).toContain('durable on shutdown')
})

it('persists an in-flight reply and an interruption notice during shutdown', async () => {
  managed.isProcessing = true
  managed.streamingText = 'reply that was still arriving'
  installChat(async function* () { await new Promise<void>(() => {}) })

  await manager.shutdown()

  const persisted = readFileSync(getSessionFilePath(root, managed.id), 'utf8')
  expect(persisted).toContain('reply that was still arriving')
  expect(persisted).toContain('Response interrupted')
})

it('publishes Stop immediately but keeps completion behind native settlement', async () => {
  const settled = gate()
  internal.persistSession(managed)
  await manager.flushAllSessions()
  managed.isProcessing = true
  managed.agent = { forceAbort() {}, waitForNativeTurn: () => settled.promise, dispose() {} } as never
  const stopping = manager.cancelProcessing(managed.id)
  const fallback = internal.onProcessingStopped(managed.id, 'timeout', managed.processingGeneration)
  await new Promise(resolve => setImmediate(resolve))
  expect(managed.isProcessing).toBe(true)
  await stopping
  expect(events.map(event => event.type)).toEqual(['interrupted'])
  expect(internal.queuedMessagePublications.has(managed)).toBe(false)
  await manager.setPendingPlanExecution(managed.id, 'draft.md')
  expect(manager.getPendingPlanExecution(managed.id)?.planPath).toBe('draft.md')
  settled.resolve()
  await Promise.all([stopping, fallback])
  expect(events.map(event => event.type)).toEqual(['interrupted', 'complete'])
  expect(managed.isProcessing).toBe(false)
})
