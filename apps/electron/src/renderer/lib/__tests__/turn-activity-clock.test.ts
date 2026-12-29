// input: Host-clock snapshots with a skewed clock and varying delivery time
// output: Local-clock conversion and turn settlement checks
// pos: Unit tests for the entry point of TurnActivity into renderer state

import { describe, expect, it } from 'bun:test'
import type { Session, TurnActivity } from '../../../shared/types'
import { applyTurnActivity, withLocalTurnActivity } from '../turn-activity-clock'

const HOST = 5_000_000
const LOCAL = 1_000_000

const snapshot = (observedAt: number, overrides: Partial<TurnActivity> = {}): TurnActivity => ({
  observedAt,
  turnStartedAt: HOST,
  silentSince: HOST + 1_000,
  model: { phase: 'waiting', startedAt: HOST + 1_000, hasOutput: false },
  tools: [{ id: 'a', name: 'Bash', startedAt: HOST + 2_000, lastOutputAt: HOST + 3_000 }],
  retry: { attempt: 1, maxAttempts: 3, resumesAt: HOST + 9_000 },
  compactingSince: HOST + 4_000,
  awaitingUserSince: HOST + 5_000,
  stoppingSince: HOST + 6_000,
  ...overrides,
})
const session = { id: 's', workspaceId: 'w', workspaceName: 'W', messages: [], isProcessing: true, lastMessageAt: 0 } as Session

describe('turn activity clock', () => {
  it('moves every Host timestamp to the local clock', () => {
    const converted = withLocalTurnActivity({ ...session, turnActivity: snapshot(HOST + 10_000) }, LOCAL + 10_000)
    expect(converted.turnActivity).toEqual({
      observedAt: LOCAL + 10_000,
      turnStartedAt: LOCAL,
      silentSince: LOCAL + 1_000,
      model: { phase: 'waiting', startedAt: LOCAL + 1_000, hasOutput: false },
      tools: [{ id: 'a', name: 'Bash', startedAt: LOCAL + 2_000, lastOutputAt: LOCAL + 3_000 }],
      retry: { attempt: 1, maxAttempts: 3, resumesAt: LOCAL + 9_000 },
      compactingSince: LOCAL + 4_000,
      awaitingUserSince: LOCAL + 5_000,
      stoppingSince: LOCAL + 6_000,
    })
  })

  it('keeps timers still when delivery time varies within a turn', () => {
    const first = applyTurnActivity(session, snapshot(HOST + 1_000), LOCAL + 1_020)
    const second = applyTurnActivity(first, snapshot(HOST + 6_000), LOCAL + 6_400)
    expect(second.turnActivity?.turnStartedAt).toBe(first.turnActivity!.turnStartedAt)
    expect(second.turnActivity?.tools).toEqual(first.turnActivity!.tools)
  })

  it('follows an adjusted clock and a new turn', () => {
    const first = applyTurnActivity(session, snapshot(HOST + 1_000), LOCAL + 1_000)
    expect(applyTurnActivity(first, snapshot(HOST + 2_000), LOCAL + 62_000).turnActivity?.turnStartedAt).toBe(LOCAL + 60_000)
    const nextTurn = snapshot(HOST + 90_000, { turnStartedAt: HOST + 90_000 })
    expect(applyTurnActivity(first, nextTurn, LOCAL + 90_000).turnActivity?.turnStartedAt).toBe(LOCAL + 90_000)
  })

  it('clears the activity when the turn settles and leaves idle payloads alone', () => {
    const running = applyTurnActivity(session, snapshot(HOST), LOCAL)
    expect(applyTurnActivity(running, null).turnActivity).toBeUndefined()
    expect(withLocalTurnActivity(session)).toBe(session)
    expect(withLocalTurnActivity(null)).toBeNull()
  })
})
