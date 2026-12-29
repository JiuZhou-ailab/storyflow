// input: Agent events, user prompts/replies and stop requests for a running turn
// output: In-memory turn activity snapshots, published on step changes and throttled on progress
// pos: Host owner of live execution state; SessionManager only forwards facts, nothing here is persisted

import type { AgentEvent } from '@craft-agent/core/types'
import type { ModelPhase, RunningTool, SessionEvent, TurnActivity } from '@craft-agent/shared/protocol'
import type { ManagedSession } from './managed-session'

/**
 * Progress within one step is republished at most this often. It must stay well
 * below the smallest client stall threshold (30 s).
 */
export const PROGRESS_PUBLISH_INTERVAL_MS = 5_000

export interface TurnActivityState extends Omit<TurnActivity, 'observedAt'> {
  /** Prompts the user has not answered yet. */
  pendingPrompts: string[]
}

export type TurnActivityInput =
  | AgentEvent
  | { type: 'user_prompted'; requestId: string }
  /** `startsTools`: Pi runs no tool of the batch while a permission is pending. */
  | { type: 'user_replied'; requestId: string; startsTools?: boolean }
  | { type: 'stop_requested' }

const waitingForModel = (startedAt: number): TurnActivityState['model'] => ({
  phase: 'waiting',
  startedAt,
  hasOutput: false,
})

export function startTurnActivity(now: number): TurnActivityState {
  return {
    turnStartedAt: now,
    silentSince: now,
    model: waitingForModel(now),
    tools: [],
    pendingPrompts: [],
  }
}

function withModelOutput(
  state: TurnActivityState,
  now: number,
  phase: ModelPhase,
  toolName?: string,
): TurnActivityState {
  const { model } = state
  const samePhase = model.phase === phase && model.toolName === toolName
  return {
    ...state,
    silentSince: now,
    // Pi reports a successful retry only after the whole reply, so output ends the retry state.
    retry: undefined,
    model: samePhase && model.hasOutput
      ? model
      : { phase, startedAt: samePhase ? model.startedAt : now, hasOutput: true, ...(toolName && { toolName }) },
  }
}

function updateTool(state: TurnActivityState, id: string, patch: Partial<RunningTool>): TurnActivityState {
  if (!state.tools.some(tool => tool.id === id)) return state
  return { ...state, tools: state.tools.map(tool => tool.id === id ? { ...tool, ...patch } : tool) }
}

/** Advance the state by one fact. Returns the same reference when nothing changed. */
export function reduceTurnActivity(
  state: TurnActivityState,
  input: TurnActivityInput,
  now: number,
): TurnActivityState {
  // Events still draining after a stop are not new steps.
  if (state.stoppingSince !== undefined) return state

  switch (input.type) {
    case 'stop_requested':
      return { ...state, stoppingSince: now }

    case 'user_prompted':
      if (state.pendingPrompts.includes(input.requestId)) return state
      return {
        ...state,
        pendingPrompts: [...state.pendingPrompts, input.requestId],
        awaitingUserSince: state.awaitingUserSince ?? now,
      }

    case 'user_replied': {
      if (!state.pendingPrompts.includes(input.requestId)) return state
      const pendingPrompts = state.pendingPrompts.filter(id => id !== input.requestId)
      if (pendingPrompts.length > 0) return { ...state, pendingPrompts }
      // Pi asks about the whole batch before it runs any of it. Progress proves that the batch
      // was already running, so the prompt came from inside a subtask and no timer restarts.
      const alreadyRunning = state.tools.some(tool => tool.subtask)
      return {
        ...state,
        pendingPrompts,
        awaitingUserSince: undefined,
        silentSince: now,
        tools: input.startsTools
          ? state.tools.map(tool => ({
              ...tool,
              startedAt: alreadyRunning ? tool.startedAt : now,
              lastOutputAt: now,
            }))
          : state.tools,
      }
    }

    case 'text_delta':
      return withModelOutput(state, now, input.isIntermediate ? 'thinking' : 'responding')

    case 'tool_start':
      return {
        ...state,
        retry: undefined,
        silentSince: now,
        tools: [
          ...state.tools.filter(tool => tool.id !== input.toolUseId),
          { id: input.toolUseId, name: input.toolName, startedAt: now, lastOutputAt: now },
        ],
      }

    case 'tool_result': {
      const tools = state.tools.filter(tool => tool.id !== input.toolUseId)
      if (tools.length === state.tools.length) return state
      return {
        ...state,
        tools,
        silentSince: now,
        model: tools.length === 0 ? waitingForModel(now) : state.model,
      }
    }

    case 'subagent_progress': {
      const { startedAt, ...subtask } = input.progress
      return updateTool(state, input.toolUseId, { startedAt, subtask, lastOutputAt: now })
    }

    case 'activity':
      return reduceSignal(state, input.signal, now)

    default:
      return state
  }
}

function reduceSignal(
  state: TurnActivityState,
  signal: Extract<AgentEvent, { type: 'activity' }>['signal'],
  now: number,
): TurnActivityState {
  switch (signal.kind) {
    case 'model_connected':
      // The next model call starts only after every tool and prompt has settled.
      return {
        ...state,
        retry: undefined,
        tools: [],
        pendingPrompts: [],
        awaitingUserSince: undefined,
        model: { phase: 'connected', startedAt: now, hasOutput: false },
      }

    case 'thinking_started':
      if (state.model.phase === 'thinking') return state
      return { ...state, model: { phase: 'thinking', startedAt: now, hasOutput: state.model.hasOutput } }

    case 'tool_call_started':
      return withModelOutput(state, now, 'preparing_tool', signal.toolName)

    case 'tool_call_delta':
      return { ...state, silentSince: now }

    case 'tool_output':
      return updateTool(state, signal.toolUseId, { lastOutputAt: now })

    case 'retry_waiting': {
      const resumesAt = now + signal.delayMs
      return {
        ...state,
        retry: { attempt: signal.attempt, maxAttempts: signal.maxAttempts, resumesAt },
        silentSince: resumesAt,
        model: waitingForModel(resumesAt),
      }
    }

    case 'retry_ended':
      return state.retry ? { ...state, retry: undefined } : state

    case 'compaction_started':
      return { ...state, compactingSince: state.compactingSince ?? now }

    case 'compaction_ended':
      if (state.compactingSince === undefined) return state
      return { ...state, compactingSince: undefined, silentSince: now, model: waitingForModel(now) }
  }
}

/** True when only the time of the latest progress moved, so publishing can wait. */
function isSameStep(a: TurnActivityState, b: TurnActivityState): boolean {
  return a.model === b.model
    && a.retry === b.retry
    && a.compactingSince === b.compactingSince
    && a.awaitingUserSince === b.awaitingUserSince
    && a.stoppingSince === b.stoppingSince
    && a.tools.length === b.tools.length
    && a.tools.every((tool, index) => {
      const other = b.tools[index]!
      return tool.id === other.id && tool.startedAt === other.startedAt && tool.subtask === other.subtask
    })
}

export function snapshotTurnActivity(state: TurnActivityState, now = Date.now()): TurnActivity {
  const { pendingPrompts: _pendingPrompts, ...activity } = state
  return { ...activity, observedAt: now }
}

/** Prompts reach the user as session events; auto-approved requests never do. */
export function promptInputFrom(event: SessionEvent): TurnActivityInput | null {
  switch (event.type) {
    case 'permission_request':
    case 'user_question_request':
      return { type: 'user_prompted', requestId: event.request.requestId }
    case 'user_question_resolved':
      return { type: 'user_replied', requestId: event.requestId }
    default:
      return null
  }
}

/** Keeps `managed.turnActivity` current and publishes it without flooding clients. */
export class TurnActivityTracker {
  private readonly progressTimers = new Map<ManagedSession, ReturnType<typeof setTimeout>>()

  constructor(private readonly publish: (managed: ManagedSession, activity: TurnActivity | null) => void) {}

  begin(managed: ManagedSession): void {
    managed.turnActivity = startTurnActivity(Date.now())
    this.publishNow(managed)
  }

  apply(managed: ManagedSession, input: TurnActivityInput): void {
    const previous = managed.turnActivity
    if (!previous) return
    const next = reduceTurnActivity(previous, input, Date.now())
    if (next === previous) return
    managed.turnActivity = next
    if (!isSameStep(previous, next)) {
      this.publishNow(managed)
    } else if (!this.progressTimers.has(managed)) {
      // The trailing publish always carries the latest progress, so a client
      // never starts a stall countdown from an outdated time.
      const timer = setTimeout(() => this.publishNow(managed), PROGRESS_PUBLISH_INTERVAL_MS)
      timer.unref()
      this.progressTimers.set(managed, timer)
    }
  }

  end(managed: ManagedSession): void {
    if (!managed.turnActivity) return
    managed.turnActivity = undefined
    this.publishNow(managed)
  }

  dispose(): void {
    for (const managed of [...this.progressTimers.keys()]) this.clearTimer(managed)
  }

  private publishNow(managed: ManagedSession): void {
    this.clearTimer(managed)
    this.publish(managed, managed.turnActivity ? snapshotTurnActivity(managed.turnActivity) : null)
  }

  private clearTimer(managed: ManagedSession): void {
    clearTimeout(this.progressTimers.get(managed))
    this.progressTimers.delete(managed)
  }
}
