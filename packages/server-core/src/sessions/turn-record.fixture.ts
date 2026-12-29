// input: The step sequence of a session transcript, without its text
// output: The same turns replayed through the real Pi adapter and SessionManager, as persisted
// pos: Test fixture for turn measurements and interruption reasons (#688)

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent, StoredMessage } from '@craft-agent/core/types'
import { getSessionFilePath } from '@craft-agent/shared/sessions/storage'
import { PiEventAdapter } from '../../../shared/src/agent/backend/pi/event-adapter.ts'
import { SessionManager, createManagedSession } from './SessionManager.ts'

/** Stands in for every prompt, reply, command and tool result. */
export const BODY = 'BODY-MUST-NOT-BE-RECORDED'
export const TOOL_MS = 1234

export interface ReplayTurn {
  /** One model call and one tool per step. */
  steps: Array<{ text?: boolean; error?: boolean }>
  /**
   * reply: a final answer. crash: Pi exits during a call. hang-call and
   * hang-tool: the turn waits there until the Host stops it.
   */
  end: 'reply' | 'crash' | 'hang-call' | 'hang-tool'
}

interface ManagerInternals {
  sessions: Map<string, ReturnType<typeof createManagedSession>>
  sendEvent(event: { type: string }): void
  getOrCreateAgentLocked(): Promise<unknown>
}

export function createReplay(turns: ReplayTurn[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'turn-record-')))
  mkdirSync(join(root, '.craft-agent'))
  writeFileSync(join(root, '.craft-agent/config.json'), JSON.stringify({ id: 'directory', name: 'Test', slug: 'test', createdAt: 1, updatedAt: 1 }))
  const manager = new SessionManager((_id, session) => session.workspace)
  const internals = manager as unknown as ManagerInternals
  const managed = createManagedSession(
    { id: 'replay', name: 'Replay' },
    { id: 'ws', name: 'Test', slug: 'test', rootPath: root, directoryConfigId: 'directory', createdAt: 1 },
    { messagesLoaded: true },
  )
  internals.sessions.set(managed.id, managed)
  internals.sendEvent = () => {}

  const adapter = new PiEventAdapter()
  let turnIndex = 0
  let callIndex = 0
  let toolIndex = 0
  let abort = Promise.withResolvers<void>()
  let hung = Promise.withResolvers<void>()

  function* emit(event: object): Generator<AgentEvent> {
    yield* adapter.adaptEvent(event as never)
  }
  function* modelCall(stopReason: string | undefined, text = false): Generator<AgentEvent> {
    const call = { modelCallId: `call-${callIndex++}`, attempt: 0, model: 'test-model' }
    yield* emit({ type: 'model_call', call })
    if (!stopReason) return
    const usage = stopReason === 'aborted'
      ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }
      : { input: 60, output: 30, reasoning: 20, cacheRead: 40, cacheWrite: 0, totalTokens: 130, cost: { total: 0 } }
    yield* emit({ type: 'model_call', call: {
      ...call, stopReason, firstContentMs: 5, durationMs: 9,
      ...(usage.totalTokens > 0 && { usage: { inputTokens: 60, outputTokens: 30, reasoningTokens: 20, cacheReadTokens: 40, cacheCreationTokens: 0 } }),
    } })
    yield* emit({ type: 'message_end', message: {
      role: 'assistant', model: 'test-model', stopReason, usage,
      content: text ? [{ type: 'text', text: BODY }] : [],
    } })
  }
  const toolStart = () => {
    const toolCallId = `tool-${toolIndex++}`
    return { toolCallId, event: { type: 'tool_execution_start', toolCallId, toolName: 'bash', args: { command: BODY } } }
  }
  const toolEnd = (toolCallId: string, isError = false) => ({
    type: 'tool_execution_end', toolCallId, toolName: 'bash', isError, durationMs: TOOL_MS,
    result: { content: [{ type: 'text', text: BODY }] },
  })

  const agent = {
    getModel: () => 'test-model',
    setAllSources() {},
    getSessionId: () => undefined,
    dispose() { abort.resolve() },
    forceAbort() { abort.resolve() },
    interruptForHandoff() {},
    waitForNativeTurn: async () => {},
    getCurrentTurnUsage: () => adapter.getTurnUsageSnapshot(),
    getCurrentTurnModelCalls: () => adapter.getTurnModelCalls(),
    async *chat(): AsyncGenerator<AgentEvent> {
      const turn = turns[turnIndex++]!
      abort = Promise.withResolvers<void>()
      adapter.startTurn()
      yield* emit({ type: 'agent_start' })
      for (const step of turn.steps) {
        yield* emit({ type: 'turn_start' })
        yield* modelCall('toolUse', step.text)
        const { toolCallId, event } = toolStart()
        yield* emit(event)
        yield* emit(toolEnd(toolCallId, step.error))
        yield* emit({ type: 'turn_end' })
      }
      yield* emit({ type: 'turn_start' })
      if (turn.end === 'reply') {
        yield* modelCall('stop', true)
      } else if (turn.end === 'crash') {
        // PiAgentToolHost.handleSubprocessExit: an error, then the stream ends without `complete`.
        yield* modelCall(undefined)
        yield { type: 'error', message: 'Pi subprocess exited unexpectedly (signal SIGTERM)' }
        return
      } else if (turn.end === 'hang-tool') {
        yield* modelCall('toolUse')
        const { toolCallId, event } = toolStart()
        yield* emit(event)
        hung.resolve()
        await abort.promise
        yield* emit(toolEnd(toolCallId, true))
        yield* modelCall('aborted')
      } else {
        hung.resolve()
        await abort.promise
        yield* modelCall('aborted')
      }
      yield* emit({ type: 'turn_end' })
      yield* emit({ type: 'agent_settled' })
    },
  }
  managed.agent = agent as never
  internals.getOrCreateAgentLocked = async () => agent

  return {
    manager,
    managed,
    send: () => manager.sendMessage(managed.id, BODY),
    /** Send a turn that hangs, and return once it waits. `running` settles with the turn. */
    async sendAndHang() {
      hung = Promise.withResolvers<void>()
      const running = manager.sendMessage(managed.id, BODY)
      await Promise.race([hung.promise, running.then(() => { throw new Error('The turn did not hang') })])
      return { running }
    },
    async read(): Promise<StoredMessage[]> {
      await manager.flushAllSessions()
      const [, ...lines] = readFileSync(getSessionFilePath(root, managed.id), 'utf8').trim().split('\n')
      return lines.map(line => JSON.parse(line))
    },
    async dispose() {
      await manager.flushAllSessions()
      manager.cleanup()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/** Replay whole turns; hanging ones are stopped by the user. */
export async function replayTurns(turns: ReplayTurn[]): Promise<StoredMessage[]> {
  const replay = createReplay(turns)
  try {
    for (const turn of turns) {
      if (turn.end === 'hang-call' || turn.end === 'hang-tool') {
        const { running } = await replay.sendAndHang()
        await replay.manager.cancelProcessing(replay.managed.id)
        await running
      } else await replay.send()
    }
    return await replay.read()
  } finally {
    await replay.dispose()
  }
}

/** Check every record a replayed transcript must carry; returns what is missing. */
export function findRecordGaps(messages: StoredMessage[], turns: ReplayTurn[]): string[] {
  const gaps: string[] = []
  const perTurn: StoredMessage[][] = []
  for (const message of messages) {
    if (message.type === 'user') perTurn.push([])
    else perTurn.at(-1)!.push(message)
  }
  if (perTurn.length !== turns.length) gaps.push(`turns: ${perTurn.length} of ${turns.length}`)
  turns.forEach((turn, index) => {
    const turnMessages = perTurn[index] ?? []
    const gap = (text: string) => gaps.push(`turn ${index} (${turn.end}): ${text}`)
    for (const tool of turnMessages.filter(message => message.type === 'tool')) {
      if (tool.toolDuration !== TOOL_MS) gap(`${tool.toolUseId} has no duration`)
    }
    const carriers = turnMessages.filter(message => message.turnMetrics)
    const carrier = carriers[0]
    const expectedCarrier = turnMessages.findLast(message => turn.end === 'reply'
      ? message.type === 'assistant' && !message.isIntermediate
      : message.type === (turn.end === 'crash' ? 'error' : 'info'))
    if (carriers.length !== 1 || carrier !== expectedCarrier) gap('metrics are not on the expected message')
    const stopped = turn.end === 'hang-call' || turn.end === 'hang-tool'
    if (expectedCarrier?.interruptReason !== (stopped ? 'user_stop' : undefined)) gap(`reason is ${expectedCarrier?.interruptReason}`)
    const calls = carrier?.turnMetrics?.modelCalls ?? []
    const expectedCalls = turn.steps.length + (turn.end === 'hang-tool' ? 2 : 1)
    if (calls.length !== expectedCalls) gap(`${calls.length} of ${expectedCalls} model calls`)
    calls.forEach((call, callIndex) => {
      const required = ['modelCallId', 'attempt', 'model'] as Array<keyof typeof call>
      const cutOff = callIndex === calls.length - 1 && turn.end !== 'reply'
      if (!cutOff || turn.end !== 'crash') required.push('stopReason', 'firstContentMs', 'durationMs')
      if (!cutOff) required.push('usage')
      for (const field of required) if (call[field] === undefined) gap(`call ${callIndex} has no ${field}`)
      if (!cutOff && call.usage?.reasoningTokens === undefined) gap(`call ${callIndex} has no reasoning tokens`)
    })
    if (JSON.stringify(carrier?.turnMetrics ?? {}).includes(BODY)) gap('metrics contain message text')
  })
  return gaps
}
