// input: Turn activity on the local clock and the current time
// output: The one step to show, its timers, and a stall hint when the silence threshold for that step has passed
// pos: Pure display rules behind ProcessingIndicator

import type { RunningTool, TurnActivity } from '../../../shared/types'

const RESPONSE_SLOW_MS = 30_000
const RESPONSE_VERY_SLOW_MS = 90_000
const OUTPUT_INTERRUPTED_MS = 60_000
const TOOL_SILENT_MS = 5 * 60_000

/** Steps can change several times a second. Each one stays readable for this long. */
export const MIN_STEP_MS = 1_000

type Text = { key: string; params?: Record<string, string | number> }

export interface TurnActivityView {
  /** Identity of the step. A new id restarts the minimum display time. */
  id: string
  label: Text
  /** Remaining time to interpolate into the label as `duration`. */
  countdownMs?: number
  /** Screen reader text when the label itself contains a running time. */
  announcement?: Text
  elapsedMs?: number
  /** Set only when the turn has been running longer than the current step. */
  turnElapsedMs?: number
  otherTools: number
  /** Progress of the subtask that is shown. It changes within the step, so it is not part of the id. */
  subtask?: RunningTool['subtask']
  hint?: { key: string; tone: 'notice' | 'warning' }
}

type ToolCategory =
  'Command' | 'Read' | 'Write' | 'Edit' | 'Search' | 'Web' | 'ModelCall' | 'Subagent' | 'Tool'

const TOOL_CATEGORIES: Record<string, ToolCategory> = {
  Bash: 'Command',
  Read: 'Read',
  Write: 'Write',
  Edit: 'Edit',
  MultiEdit: 'Edit',
  NotebookEdit: 'Edit',
  Grep: 'Search',
  Find: 'Search',
  Glob: 'Search',
  Ls: 'Search',
  WebFetch: 'Web',
  WebSearch: 'Web',
  subagent: 'Subagent',
}

/** Tools whose arguments are long enough for the preparation to be worth naming. */
const NAMED_PREPARATION = new Set<ToolCategory>(['Command', 'Write', 'Edit', 'ModelCall', 'Subagent'])

function categorizeTool(name: string | undefined): ToolCategory {
  if (!name) return 'Tool'
  // Session tools may carry an MCP prefix.
  if (name.endsWith('call_llm')) return 'ModelCall'
  return TOOL_CATEGORIES[name] ?? 'Tool'
}

const text = (name: string, params?: Text['params']): Text => ({ key: `chat.turnActivity.${name}`, params })

function modelHint(activity: TurnActivity, now: number): TurnActivityView['hint'] {
  const silentMs = now - activity.silentSince
  if (activity.model.hasOutput) {
    return silentMs >= OUTPUT_INTERRUPTED_MS
      ? { key: 'chat.turnActivity.hintOutputInterrupted', tone: 'warning' }
      : undefined
  }
  if (silentMs >= RESPONSE_VERY_SLOW_MS) return { key: 'chat.turnActivity.hintResponseVerySlow', tone: 'warning' }
  if (silentMs >= RESPONSE_SLOW_MS) return { key: 'chat.turnActivity.hintResponseSlow', tone: 'notice' }
  return undefined
}

function toolHint(tool: RunningTool, category: ToolCategory, now: number): TurnActivityView['hint'] {
  if (now - tool.lastOutputAt < TOOL_SILENT_MS) return undefined
  const subject = category === 'Command' || category === 'Subagent' ? category : 'Tool'
  return { key: `chat.turnActivity.hint${subject}Silent`, tone: 'warning' }
}

function describeModel({ model }: TurnActivity): Text {
  if (model.phase !== 'preparing_tool') return text(model.phase)
  const category = categorizeTool(model.toolName)
  return text(`preparing${NAMED_PREPARATION.has(category) ? category : 'Tool'}`)
}

/** Pick the step that explains why the user is waiting. */
export function describeTurnActivity(activity: TurnActivity, now: number): TurnActivityView {
  const step = (
    id: string,
    startedAt: number,
    label: Text,
    extra?: Partial<TurnActivityView>,
  ): TurnActivityView => ({
    id,
    label,
    elapsedMs: Math.max(0, now - startedAt),
    turnElapsedMs: startedAt - activity.turnStartedAt >= 1_000 ? now - activity.turnStartedAt : undefined,
    otherTools: 0,
    ...extra,
  })

  if (activity.stoppingSince !== undefined) {
    return step('stopping', activity.stoppingSince, text('stopping'))
  }
  if (activity.awaitingUserSince !== undefined) {
    return step('awaitingUser', activity.awaitingUserSince, text('awaitingUser'))
  }
  if (activity.retry) {
    const { attempt, maxAttempts, resumesAt } = activity.retry
    const params = { attempt, maxAttempts }
    return now < resumesAt
      ? step(`retryIn:${attempt}`, resumesAt, text('retryIn', params), {
          countdownMs: resumesAt - now,
          announcement: text('retryScheduled', params),
          elapsedMs: undefined,
        })
      : step(`retrying:${attempt}`, resumesAt, text('retrying', params), { hint: modelHint(activity, now) })
  }
  if (activity.compactingSince !== undefined) {
    return step('compacting', activity.compactingSince, text('compacting'))
  }
  const [tool, ...others] = activity.tools
  if (tool) {
    const category = categorizeTool(tool.name)
    return step(`tool:${tool.id}`, tool.startedAt, text(`running${category}`), {
      otherTools: others.length,
      subtask: tool.subtask,
      hint: toolHint(tool, category, now),
    })
  }
  const { phase, startedAt, toolName = '' } = activity.model
  return step(`model:${phase}:${toolName}`, startedAt, describeModel(activity), {
    hint: modelHint(activity, now),
  })
}

export interface TurnActivityDisplay {
  view: TurnActivityView
  shownSince: number
}

const FALLBACK_ID = 'working'

/**
 * Advance what is on screen. `activity` is absent until the Host confirms a
 * send, and always for Hosts that predate turn activity.
 */
export function nextTurnActivityDisplay(
  previous: TurnActivityDisplay | null,
  activity: TurnActivity | undefined,
  turnStartedAt: number | undefined,
  now: number,
): TurnActivityDisplay {
  const view: TurnActivityView = activity
    ? describeTurnActivity(activity, now)
    : {
        id: FALLBACK_ID,
        label: text('working'),
        elapsedMs: turnStartedAt === undefined ? undefined : Math.max(0, now - turnStartedAt),
        otherTools: 0,
      }
  if (previous?.view.id === view.id) return { view, shownSince: previous.shownSince }

  const mustShowNow = !activity
    || activity.stoppingSince !== undefined
    || activity.awaitingUserSince !== undefined
  if (previous && !mustShowNow && previous.view.id !== FALLBACK_ID && now - previous.shownSince < MIN_STEP_MS) {
    return previous
  }
  return { view, shownSince: now }
}
