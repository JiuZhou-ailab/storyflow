// input: Turn activity snapshots and a hand-driven clock
// output: Step, timer, stall threshold, minimum display time and copy regression checks
// pos: Contract tests for the display rules behind ProcessingIndicator

import { describe, expect, it } from 'bun:test'
import en from '@craft-agent/shared/i18n/locales/en.json'
import type { TurnActivity } from '../../../../shared/types'
import {
  describeTurnActivity,
  nextTurnActivityDisplay,
  type TurnActivityDisplay,
} from '../turn-activity-view'

const START = 1_000_000
const SECOND = 1_000
const MINUTE = 60 * SECOND

function activity(overrides: Partial<TurnActivity> = {}): TurnActivity {
  return {
    observedAt: START,
    turnStartedAt: START,
    silentSince: START,
    model: { phase: 'waiting', startedAt: START, hasOutput: false },
    tools: [],
    ...overrides,
  }
}

const model = (phase: TurnActivity['model']['phase'], hasOutput = false, toolName?: string): Partial<TurnActivity> =>
  ({ model: { phase, startedAt: START, hasOutput, ...(toolName && { toolName }) } })
const tool = (name: string, id = name, startedAt = START, lastOutputAt = startedAt) => ({ id, name, startedAt, lastOutputAt })

/** Key without its namespace, plus the hint in the same form. */
function shown(value: TurnActivity, elapsedMs = 0) {
  const view = describeTurnActivity(value, START + elapsedMs)
  const short = (key?: string) => key?.replace('chat.turnActivity.', '')
  return { ...view, label: short(view.label.key), hint: short(view.hint?.key), tone: view.hint?.tone }
}

describe('step shown for each state', () => {
  it.each([
    ['waiting', activity()],
    ['connected', activity(model('connected'))],
    ['thinking', activity(model('thinking'))],
    ['responding', activity(model('responding', true))],
    ['preparingWrite', activity(model('preparing_tool', true, 'Write'))],
    ['preparingCommand', activity(model('preparing_tool', true, 'Bash'))],
    ['preparingModelCall', activity(model('preparing_tool', true, 'call_llm'))],
    ['preparingTool', activity(model('preparing_tool', true, 'Read'))],
    ['runningCommand', activity({ tools: [tool('Bash')] })],
    ['runningRead', activity({ tools: [tool('Read')] })],
    ['runningWrite', activity({ tools: [tool('Write')] })],
    ['runningEdit', activity({ tools: [tool('MultiEdit')] })],
    ['runningSearch', activity({ tools: [tool('Grep')] })],
    ['runningWeb', activity({ tools: [tool('WebSearch')] })],
    ['runningModelCall', activity({ tools: [tool('mcp__session__call_llm')] })],
    ['runningSubagent', activity({ tools: [tool('subagent')] })],
    ['runningTool', activity({ tools: [tool('mcp__linear__create_issue')] })],
    ['compacting', activity({ compactingSince: START })],
    ['awaitingUser', activity({ awaitingUserSince: START, tools: [tool('Bash')] })],
    ['stopping', activity({ stoppingSince: START, awaitingUserSince: START, tools: [tool('Bash')] })],
  ] as const)('%s', (label, value) => {
    expect(shown(value, 8 * SECOND)).toMatchObject({ label, elapsedMs: 8 * SECOND })
  })

  it('counts a retry down, then counts the retry itself up', () => {
    const value = activity({ retry: { attempt: 1, maxAttempts: 3, resumesAt: START + 5 * SECOND }, silentSince: START + 5 * SECOND })
    const waiting = describeTurnActivity(value, START + 2 * SECOND)
    expect(waiting).toMatchObject({
      label: { key: 'chat.turnActivity.retryIn', params: { attempt: 1, maxAttempts: 3 } },
      announcement: { key: 'chat.turnActivity.retryScheduled' },
      countdownMs: 3 * SECOND,
    })
    expect(waiting.elapsedMs).toBeUndefined()
    const retrying = shown(value, 7 * SECOND)
    expect(retrying).toMatchObject({ label: 'retrying', elapsedMs: 2 * SECOND })
    expect(retrying.countdownMs).toBeUndefined()
  })

  it('shows the longest-running tool and how many others run beside it', () => {
    const value = activity({ tools: [tool('Bash', 'a'), tool('Read', 'b', START + SECOND), tool('Grep', 'c', START + SECOND)] })
    expect(shown(value, 3 * SECOND)).toMatchObject({ label: 'runningCommand', elapsedMs: 3 * SECOND, otherTools: 2 })
  })

  it('shows the progress of the longest-running subtask without treating it as a new step', () => {
    const running = (step: number) => activity({
      tools: [{ ...tool('subagent', 'a'), subtask: { step, currentTool: 'Bash', filesWritten: 3 } }, tool('subagent', 'b', START + SECOND)],
    })
    const display = nextTurnActivityDisplay(null, running(6), undefined, START)
    expect(display.view).toMatchObject({ subtask: { step: 6, currentTool: 'Bash', filesWritten: 3 }, otherTools: 1 })
    const later = nextTurnActivityDisplay(display, running(7), undefined, START + 100)
    expect(later).toMatchObject({ view: { id: display.view.id, subtask: { step: 7 } }, shownSince: START })
  })

  it('adds the turn total only when it differs from the step time', () => {
    expect(shown(activity(), 9 * SECOND).turnElapsedMs).toBeUndefined()
    const later = activity({ tools: [tool('Bash', 'a', START + 20 * SECOND)] })
    expect(shown(later, 30 * SECOND)).toMatchObject({ elapsedMs: 10 * SECOND, turnElapsedMs: 30 * SECOND })
  })

  it('never shows negative times', () => {
    expect(shown(activity(), -200).elapsedMs).toBe(0)
  })
})

describe('stall thresholds', () => {
  const thresholds: Array<[string, TurnActivity, number, string, 'notice' | 'warning']> = [
    ['waiting for the first token', activity(), 30 * SECOND, 'hintResponseSlow', 'notice'],
    ['connected without output', activity(model('connected')), 30 * SECOND, 'hintResponseSlow', 'notice'],
    ['still no output', activity(), 90 * SECOND, 'hintResponseVerySlow', 'warning'],
    ['thinking stopped', activity(model('thinking', true)), 60 * SECOND, 'hintOutputInterrupted', 'warning'],
    ['text stopped', activity(model('responding', true)), 60 * SECOND, 'hintOutputInterrupted', 'warning'],
    ['tool arguments stopped', activity(model('preparing_tool', true, 'Write')), 60 * SECOND, 'hintOutputInterrupted', 'warning'],
    ['silent command', activity({ tools: [tool('Bash')] }), 5 * MINUTE, 'hintCommandSilent', 'warning'],
    ['silent subtask', activity({ tools: [tool('subagent')] }), 5 * MINUTE, 'hintSubagentSilent', 'warning'],
    ['other silent tool', activity({ tools: [tool('call_llm')] }), 5 * MINUTE, 'hintToolSilent', 'warning'],
  ]
  it.each(thresholds)('%s', (_name, value, thresholdMs, hint, tone) => {
    expect(shown(value, thresholdMs - 1).hint).not.toBe(hint)
    expect(shown(value, thresholdMs)).toMatchObject({ hint, tone })
  })

  it('measures from the last progress, not from the start of the step', () => {
    const streaming = activity({ ...model('responding', true), silentSince: START + 10 * MINUTE })
    expect(shown(streaming, 10 * MINUTE + 59 * SECOND).hint).toBeUndefined()
    expect(shown(streaming, 11 * MINUTE).hint).toBe('hintOutputInterrupted')

    const command = activity({ tools: [tool('Bash', 'a', START, START + 4 * MINUTE)] })
    expect(shown(command, 8 * MINUTE).hint).toBeUndefined()
    expect(shown(command, 9 * MINUTE).hint).toBe('hintCommandSilent')
  })

  it('starts the response threshold when a retry resumes', () => {
    const value = activity({ retry: { attempt: 1, maxAttempts: 3, resumesAt: START + MINUTE }, silentSince: START + MINUTE })
    expect(shown(value, 59 * SECOND).hint).toBeUndefined()
    expect(shown(value, 90 * SECOND)).toMatchObject({ label: 'retrying', hint: 'hintResponseSlow' })
  })

  it.each([
    ['the user', activity({ awaitingUserSince: START, tools: [tool('Bash')] })],
    ['compaction', activity({ compactingSince: START })],
    ['stopping', activity({ stoppingSince: START })],
  ])('never reports a stall while waiting for %s', (_name, value) => {
    expect(shown(value, 60 * MINUTE).hint).toBeUndefined()
  })
})

describe('minimum display time', () => {
  const labelOf = (display: TurnActivityDisplay) => display.view.label.key.replace('chat.turnActivity.', '')

  it('keeps a step readable for a second and then shows the latest one', () => {
    let display = nextTurnActivityDisplay(null, activity(), undefined, START)
    const read = activity({ tools: [tool('Read', 'a', START + 100)] })
    display = nextTurnActivityDisplay(display, read, undefined, START + 100)
    expect(labelOf(display)).toBe('waiting')
    const search = activity({ tools: [tool('Grep', 'b', START + 600)] })
    display = nextTurnActivityDisplay(display, search, undefined, START + 999)
    expect(labelOf(display)).toBe('waiting')
    display = nextTurnActivityDisplay(display, search, undefined, START + 1_000)
    expect(labelOf(display)).toBe('runningSearch')
    expect(display.shownSince).toBe(START + 1_000)
  })

  it.each([
    ['stopping', activity({ stoppingSince: START + 100 })],
    ['awaitingUser', activity({ awaitingUserSince: START + 100 })],
  ])('shows %s at once', (label, value) => {
    const display = nextTurnActivityDisplay(null, activity(), undefined, START)
    expect(labelOf(nextTurnActivityDisplay(display, value, undefined, START + 100))).toBe(label)
  })

  it('shows a neutral state with the turn time until the Host reports, then switches at once', () => {
    const fallback = nextTurnActivityDisplay(null, undefined, START - 5 * SECOND, START)
    expect(labelOf(fallback)).toBe('working')
    expect(fallback.view.elapsedMs).toBe(5 * SECOND)
    expect(labelOf(nextTurnActivityDisplay(fallback, activity(), START, START + 10))).toBe('waiting')
  })

  it('does not restart when another snapshot of the same step arrives', () => {
    const display = nextTurnActivityDisplay(null, activity(model('responding', true)), undefined, START)
    const again = nextTurnActivityDisplay(display, activity({ ...model('responding', true), silentSince: START + 5 * SECOND }), undefined, START + 5 * SECOND)
    expect(again.shownSince).toBe(START)
    expect(again.view.id).toBe(display.view.id)
  })
})

describe('copy', () => {
  // The i18n coverage script skips keys that are built at runtime.
  it('resolves every label, announcement and hint the rules can produce', () => {
    const phases = ['waiting', 'connected', 'thinking', 'responding'] as const
    const tools = ['Bash', 'Read', 'Write', 'Edit', 'Grep', 'WebFetch', 'call_llm', 'subagent', 'other']
    const values = [
      ...phases.flatMap(phase => [activity(model(phase)), activity(model(phase, true))]),
      ...tools.flatMap(name => [activity(model('preparing_tool', true, name)), activity({ tools: [tool(name)] })]),
      activity({ retry: { attempt: 1, maxAttempts: 3, resumesAt: START + MINUTE } }),
      activity({ compactingSince: START }),
      activity({ awaitingUserSince: START }),
      activity({ stoppingSince: START }),
    ]
    const keys = new Set(['chat.turnActivity.working'])
    for (const value of values) {
      for (const elapsedMs of [0, 30 * SECOND, MINUTE, 90 * SECOND, 6 * MINUTE]) {
        const view = describeTurnActivity(value, START + elapsedMs)
        for (const key of [view.label.key, view.announcement?.key, view.hint?.key]) if (key) keys.add(key)
      }
    }
    expect([...keys].filter(key => !(key in en))).toEqual([])
    // The remaining keys are read by ProcessingIndicator itself.
    const direct = ['durationHours', 'durationMinutes', 'durationSeconds', 'moreTools', 'turnTotal']
    const unused = Object.keys(en)
      .filter(key => key.startsWith('chat.turnActivity.') && !keys.has(key))
      .map(key => key.replace('chat.turnActivity.', ''))
    expect(unused).toEqual(direct)
  })
})
