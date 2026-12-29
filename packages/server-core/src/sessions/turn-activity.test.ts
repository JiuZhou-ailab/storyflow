// input: Pi lifecycle events through the real adapter, plus SessionManager turns with a scripted agent
// output: State projection, retry cleanup, publish throttling and memory-only snapshot regression checks
// pos: Contract tests for the Host-owned turn activity

import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent, SubagentProgress } from '@craft-agent/core/types'
import { PiEventAdapter } from '@craft-agent/shared/agent/backend/pi/event-adapter'
import { PI_SUBAGENT_DETAILS_KIND } from '@craft-agent/shared/agent/backend/pi/subagent-contract'
import type { SessionEvent, TurnActivity } from '@craft-agent/shared/protocol'
import { getSessionFilePath } from '@craft-agent/shared/sessions/storage'
import { createManagedSession, SessionManager } from './SessionManager'
import {
  PROGRESS_PUBLISH_INTERVAL_MS,
  reduceTurnActivity,
  startTurnActivity,
  TurnActivityTracker,
  type TurnActivityInput,
  type TurnActivityState,
} from './turn-activity'

/** Feeds raw Pi events through the real adapter with a hand-driven clock. */
class PiTurn {
  now = 1_000
  state: TurnActivityState = startTurnActivity(1_000)
  private readonly adapter = new PiEventAdapter()

  constructor() {
    this.adapter.startTurn()
  }

  pi(event: Record<string, unknown>, afterMs = 1_000): TurnActivityState {
    this.now += afterMs
    for (const output of this.adapter.adaptEvent(event as never)) {
      this.state = reduceTurnActivity(this.state, output, this.now)
    }
    return this.state
  }

  model(assistantMessageEvent: Record<string, unknown>, afterMs?: number): TurnActivityState {
    return this.pi({ type: 'message_update', assistantMessageEvent }, afterMs)
  }

  connect(afterMs?: number): TurnActivityState {
    return this.pi({ type: 'message_start', message: { role: 'assistant', content: [] } }, afterMs)
  }

  host(input: TurnActivityInput, afterMs = 1_000): TurnActivityState {
    this.now += afterMs
    this.state = reduceTurnActivity(this.state, input, this.now)
    return this.state
  }
}

const bash = (id: string, command = 'bun test') =>
  ({ type: 'tool_execution_start', toolCallId: id, toolName: 'bash', args: { command } })
const toolEnd = (id: string) =>
  ({ type: 'tool_execution_end', toolCallId: id, toolName: 'bash', result: { content: [{ type: 'text', text: 'ok' }] } })
const bashOutput = (id: string, text: string) =>
  ({ type: 'tool_execution_update', toolCallId: id, partialResult: { content: [{ type: 'text', text }] } })

const subagent = (id: string) =>
  ({ type: 'tool_execution_start', toolCallId: id, toolName: 'subagent', args: { task: 'Write', capability: 'read_only' } })
const subagentProgress = (id: string, progress: SubagentProgress) =>
  ({ type: 'tool_execution_update', toolCallId: id, partialResult: { content: [], details: { kind: PI_SUBAGENT_DETAILS_KIND, progress } } })

describe('turn activity projection', () => {
  it('walks waiting, connected, thinking, tool preparation, running, waiting and replying', () => {
    const turn = new PiTurn()
    expect(turn.state.model).toEqual({ phase: 'waiting', startedAt: 1_000, hasOutput: false })

    // A connection is not output, so the silence clock keeps running.
    expect(turn.connect(4_000)).toMatchObject({
      silentSince: 1_000,
      model: { phase: 'connected', startedAt: 5_000, hasOutput: false },
    })
    expect(turn.model({ type: 'thinking_start', contentIndex: 0 })).toMatchObject({
      silentSince: 1_000,
      model: { phase: 'thinking', startedAt: 6_000, hasOutput: false },
    })
    expect(turn.model({ type: 'thinking_delta', contentIndex: 0, delta: 'hm' })).toMatchObject({
      silentSince: 7_000,
      model: { phase: 'thinking', startedAt: 6_000, hasOutput: true },
    })

    const partial = { content: [{ type: 'toolCall', name: 'write', arguments: {} }] }
    expect(turn.model({ type: 'toolcall_start', contentIndex: 0, partial })).toMatchObject({
      silentSince: 8_000,
      model: { phase: 'preparing_tool', toolName: 'Write', startedAt: 8_000, hasOutput: true },
    })
    expect(turn.model({ type: 'toolcall_delta', contentIndex: 0, delta: '{', partial })).toMatchObject({
      silentSince: 9_000,
      model: { phase: 'preparing_tool', startedAt: 8_000 },
    })

    expect(turn.pi(bash('a')).tools).toEqual([{ id: 'a', name: 'Bash', startedAt: 10_000, lastOutputAt: 10_000 }])
    expect(turn.pi(toolEnd('a'))).toMatchObject({
      tools: [],
      silentSince: 11_000,
      model: { phase: 'waiting', startedAt: 11_000, hasOutput: false },
    })

    turn.connect()
    expect(turn.model({ type: 'text_delta', contentIndex: 0, delta: 'Hi' }).model).toEqual(
      { phase: 'responding', startedAt: 13_000, hasOutput: true })
  })

  it('keeps parallel tools as a list and waits for the model only after the last one', () => {
    const turn = new PiTurn()
    turn.pi(bash('a'))
    turn.pi(bash('b'))
    expect(turn.pi(bashOutput('b', 'line'))).toMatchObject({
      tools: [{ id: 'a', lastOutputAt: 2_000 }, { id: 'b', startedAt: 3_000, lastOutputAt: 4_000 }],
      // Command output refreshes its own tool, not the turn-wide progress.
      silentSince: 3_000,
    })
    const phaseStart = turn.state.model.startedAt
    expect(turn.pi(toolEnd('a'))).toMatchObject({ tools: [{ id: 'b' }], model: { startedAt: phaseStart } })
    expect(turn.pi(toolEnd('b'))).toMatchObject({ tools: [], model: { phase: 'waiting', startedAt: 6_000 } })
  })

  it('shows how far each subtask is, timed from the start of its own run', () => {
    const turn = new PiTurn()
    turn.pi(subagent('a'))
    turn.pi(subagent('b'))
    turn.pi(subagentProgress('a', { step: 1, filesWritten: 0, startedAt: 3_500 }))
    expect(turn.pi(subagentProgress('a', { step: 2, currentTool: 'bash', filesWritten: 1, startedAt: 3_500 }))).toMatchObject({
      tools: [
        // Product tool names, as everywhere else in the snapshot.
        { id: 'a', startedAt: 3_500, lastOutputAt: 5_000, subtask: { step: 2, currentTool: 'Bash', filesWritten: 1 } },
        // Still in the queue.
        { id: 'b', name: 'subagent', startedAt: 3_000, lastOutputAt: 3_000 },
      ],
      silentSince: 3_000,
    })
    expect(turn.state.tools[1]).not.toHaveProperty('subtask')
    // The child tool ended, so its name goes.
    expect(turn.pi(subagentProgress('a', { step: 3, filesWritten: 1, startedAt: 3_500 })).tools[0]!.subtask)
      .toEqual({ step: 3, filesWritten: 1 })
    const ended = turn.pi(toolEnd('a'))
    expect(turn.pi(subagentProgress('a', { step: 4, filesWritten: 1, startedAt: 3_500 }))).toBe(ended)
  })

  it('never carries command text, arguments or paths', () => {
    const turn = new PiTurn()
    turn.pi(bash('a', 'deploy --token secret /home/me/project'))
    turn.pi(bashOutput('a', 'secret output'))
    expect(JSON.stringify(turn.state)).not.toMatch(/secret|home|deploy/)
  })

  // Pi emits a successful auto_retry_end only after the whole recovered reply.
  it.each([
    ['connection', (turn: PiTurn) => turn.connect()],
    ['text', (turn: PiTurn) => turn.model({ type: 'text_delta', contentIndex: 0, delta: 'Hi' })],
    ['thinking', (turn: PiTurn) => turn.model({ type: 'thinking_delta', contentIndex: 0, delta: 'Hm' })],
    ['tool call', (turn: PiTurn) => turn.model({ type: 'toolcall_start', contentIndex: 0, partial: { content: [] } })],
    ['tool start', (turn: PiTurn) => turn.pi(bash('a'))],
    ['retry end', (turn: PiTurn) => turn.pi({ type: 'auto_retry_end', success: true, attempt: 1 })],
    ['retry failure', (turn: PiTurn) => turn.pi({ type: 'auto_retry_end', success: false, attempt: 1 })],
  ])('drops the retry state on %s', (_name, recover) => {
    const turn = new PiTurn()
    expect(turn.pi({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 5_000 })).toMatchObject({
      retry: { attempt: 1, maxAttempts: 3, resumesAt: 7_000 },
      // The scheduled delay is not model silence.
      silentSince: 7_000,
      model: { phase: 'waiting', startedAt: 7_000 },
    })
    expect(recover(turn).retry).toBeUndefined()
  })

  it('tracks compaction and returns to waiting afterwards', () => {
    const turn = new PiTurn()
    expect(turn.pi({ type: 'compaction_start', reason: 'threshold' }).compactingSince).toBe(2_000)
    const done = turn.pi({ type: 'compaction_end', result: {}, aborted: false }, 90_000)
    expect(done.compactingSince).toBeUndefined()
    expect(done).toMatchObject({ silentSince: 92_000, model: { phase: 'waiting', startedAt: 92_000 } })
  })

  it('does not count time spent waiting for the user as tool time or silence', () => {
    const turn = new PiTurn()
    turn.pi(bash('a'))
    expect(turn.host({ type: 'user_prompted', requestId: 'p1' }).awaitingUserSince).toBe(3_000)
    turn.host({ type: 'user_prompted', requestId: 'p2' })
    expect(turn.host({ type: 'user_replied', requestId: 'p1', startsTools: true }).awaitingUserSince).toBe(3_000)
    const resumed = turn.host({ type: 'user_replied', requestId: 'p2', startsTools: true }, 600_000)
    expect(resumed.awaitingUserSince).toBeUndefined()
    expect(resumed.silentSince).toBe(605_000)
    expect(resumed.tools).toEqual([{ id: 'a', name: 'Bash', startedAt: 605_000, lastOutputAt: 605_000 }])
  })

  it('keeps the running time of the batch when a tool inside a subtask asked the user', () => {
    const turn = new PiTurn()
    turn.pi(subagent('a'))
    turn.pi(bash('b'), 0)
    turn.pi(subagentProgress('a', { step: 1, filesWritten: 0, startedAt: 2_500 }))
    turn.host({ type: 'user_prompted', requestId: 'p1' })
    const resumed = turn.host({ type: 'user_replied', requestId: 'p1', startsTools: true }, 600_000)
    expect(resumed).toMatchObject({ awaitingUserSince: undefined, tools: [{ id: 'a', startedAt: 2_500 }, { id: 'b', startedAt: 2_000 }] })
    expect(resumed.tools.map(tool => tool.lastOutputAt)).toEqual([604_000, 604_000])
  })

  it('drops an unanswered prompt once the model continues', () => {
    const turn = new PiTurn()
    turn.host({ type: 'user_prompted', requestId: 'p1' })
    expect(turn.connect()).toMatchObject({ pendingPrompts: [], awaitingUserSince: undefined })
  })

  it('ignores events that drain after a stop request', () => {
    const turn = new PiTurn()
    const stopping = turn.host({ type: 'stop_requested' })
    expect(stopping.stoppingSince).toBe(2_000)
    expect(turn.model({ type: 'text_delta', contentIndex: 0, delta: 'late' })).toBe(stopping)
    expect(turn.host({ type: 'stop_requested' })).toBe(stopping)
  })
})

describe('TurnActivityTracker', () => {
  const text = (): AgentEvent => ({ type: 'text_delta', text: 'x' })

  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it('publishes step changes at once and progress at most every five seconds with the latest time', () => {
    const published: Array<TurnActivity | null> = []
    const tracker = new TurnActivityTracker((_managed, activity) => published.push(activity))
    const managed = createManagedSession({ id: 's' }, { id: 'w', name: 'w', rootPath: '/tmp', createdAt: 1 } as never)
    tracker.begin(managed)
    tracker.apply(managed, text())
    expect(published.map(activity => activity?.model.phase)).toEqual(['waiting', 'responding'])

    const start = Date.now()
    for (let elapsed = 0; elapsed < 12_000; elapsed += 100) {
      tracker.apply(managed, text())
      jest.advanceTimersByTime(100)
    }
    expect(published.length - 2).toBe(Math.floor(12_000 / PROGRESS_PUBLISH_INTERVAL_MS))

    // Output stops here. The trailing publish still delivers the exact last progress time.
    const lastDeltaAt = start + 11_900
    jest.advanceTimersByTime(60_000)
    expect(published.at(-1)?.silentSince).toBe(lastDeltaAt)
    const settled = published.length
    jest.advanceTimersByTime(60_000)
    expect(published).toHaveLength(settled)

    // Every step of a subtask is shown at once, like on its tool card.
    tracker.apply(managed, { type: 'tool_start', toolName: 'subagent', toolUseId: 'a', input: {} })
    for (const step of [1, 2]) {
      tracker.apply(managed, { type: 'subagent_progress', toolUseId: 'a', progress: { step, filesWritten: 0, startedAt: start } })
      expect(published.at(-1)?.tools[0]?.subtask?.step).toBe(step)
    }

    tracker.apply(managed, text())
    tracker.end(managed)
    expect(published.at(-1)).toBeNull()
    jest.advanceTimersByTime(60_000)
    expect(published.at(-1)).toBeNull()
  })
})

describe('SessionManager turn activity', () => {
  let root: string
  let manager: SessionManager
  let events: SessionEvent[]

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'turn-activity-')))
    mkdirSync(join(root, '.craft-agent'))
    writeFileSync(join(root, '.craft-agent', 'config.json'), JSON.stringify({
      id: 'activity-directory', name: 'Test', slug: 'activity', createdAt: 1, updatedAt: 1,
    }))
    manager = new SessionManager((_workspaceId, session) => session.workspace)
    events = []
    manager.setEventSink((_channel, _target, event) => { events.push(event) })
  })
  afterEach(() => {
    manager.cleanup()
    rmSync(root, { recursive: true, force: true })
  })

  function setup(chat: () => AsyncGenerator<AgentEvent>, agent: Record<string, unknown> = {}) {
    const workspace = {
      id: 'activity-workspace', slug: 'activity', name: 'Test', rootPath: root, createdAt: 1,
      directoryConfigId: 'activity-directory',
    }
    const managed = createManagedSession({ id: 'activity-session' }, workspace, { messagesLoaded: true })
    ;(manager as any).sessions.set(managed.id, managed)
    managed.agent = {
      getModel: () => 'test-model', setAllSources() {}, getSessionId: () => undefined, dispose() {}, forceAbort() {},
      ...agent, chat,
    } as never
    ;(manager as any).getOrCreateAgentLocked = async () => managed.agent
    return managed
  }

  const activities = () => events.flatMap(event => event.type === 'turn_activity' ? [event.activity] : [])

  it('exposes the live snapshot to reloaded clients, clears it at the end and never writes it to disk', async () => {
    const running = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const managed = setup(async function* () {
      yield { type: 'activity', signal: { kind: 'model_connected' } }
      yield { type: 'tool_start', toolName: 'Bash', toolUseId: 'a', input: { command: 'sleep 9' } }
      running.resolve()
      await finish.promise
      yield { type: 'tool_result', toolName: 'Bash', toolUseId: 'a', result: 'ok', isError: false }
      yield { type: 'text_complete', text: 'done' }
      yield { type: 'complete' }
    })
    const sent = manager.sendMessage(managed.id, 'go')
    await running.promise

    // Switching sessions or refreshing the window restores the original start times.
    const first = (await manager.getSession(managed.id))!.turnActivity!
    await Bun.sleep(15)
    const second = manager.getSessions(managed.workspace.id)[0]!.turnActivity!
    expect(first.tools).toMatchObject([{ id: 'a', name: 'Bash' }])
    expect(second.tools).toEqual(first.tools)
    expect(second.turnStartedAt).toBe(first.turnStartedAt)
    expect(second.observedAt).toBeGreaterThan(first.observedAt)
    expect(first).not.toHaveProperty('pendingPrompts')
    await manager.flushSession(managed.id)
    const onDisk = () => readFileSync(getSessionFilePath(root, managed.id), 'utf8')
    expect(onDisk()).not.toContain('turnActivity')

    finish.resolve()
    await sent
    expect(activities().map(activity => activity && (activity.tools[0]?.name ?? activity.model.phase)))
      .toEqual(['waiting', 'connected', 'Bash', 'waiting', null])
    expect(manager.getSessions(managed.workspace.id)[0]).not.toHaveProperty('turnActivity')
    await manager.flushSession(managed.id)
    expect(onDisk()).not.toContain('turnActivity')
  })

  it('reports stopping from the request until the session settles', async () => {
    const running = Promise.withResolvers<void>()
    const drained = Promise.withResolvers<void>()
    const managed = setup(async function* () {
      yield { type: 'text_delta', text: 'partial' }
      running.resolve()
      await drained.promise
      yield { type: 'complete' }
    })
    const sent = manager.sendMessage(managed.id, 'go')
    await running.promise
    await manager.cancelProcessing(managed.id)

    const order = events.map(event => event.type === 'turn_activity' && event.activity?.stoppingSince ? 'stopping' : event.type)
    expect(order.indexOf('stopping')).toBeGreaterThan(-1)
    expect(order.indexOf('stopping')).toBeLessThan(order.indexOf('interrupted'))
    expect(manager.getSessions(managed.workspace.id)[0]).toMatchObject({
      isProcessing: false,
      turnActivity: { stoppingSince: expect.any(Number) },
    })

    drained.resolve()
    await sent
    expect(activities().at(-1)).toBeNull()
  })

  it('waits for the user from the prompt to the reply', async () => {
    const asked = Promise.withResolvers<void>()
    const replied = Promise.withResolvers<void>()
    const managed = setup(async function* () {
      yield { type: 'tool_start', toolName: 'Bash', toolUseId: 'a', input: { command: 'rm x' } }
      ;(manager as any).pendingPermissionRequests.set('p1', { sessionId: managed.id, type: 'bash' })
      ;(manager as any).sendEvent({
        type: 'permission_request',
        sessionId: managed.id,
        request: { requestId: 'p1', sessionId: managed.id, toolName: 'Bash', description: 'rm x' },
      }, managed.workspace.id)
      asked.resolve()
      await replied.promise
      yield { type: 'complete' }
    }, { hasPendingPermission: () => true, respondToPermission: () => replied.resolve() })
    const sent = manager.sendMessage(managed.id, 'go')
    await asked.promise
    expect(activities().at(-1)?.awaitingUserSince).toBeNumber()

    expect(manager.respondToPermission(managed.id, 'p1', true, false)).toBe(true)
    expect(activities().at(-1)?.awaitingUserSince).toBeUndefined()
    await sent
  })

  it('does not publish for a session that was removed while progress was pending', () => {
    const managed = setup(async function* () {})
    ;(manager as any).turnActivity.begin(managed)
    ;(manager as any).sessions.delete(managed.id)
    events.length = 0
    ;(manager as any).turnActivity.end(managed)
    expect(events).toEqual([])
  })
})
