// input: Host-clock turn activity from events and session payloads
// output: The same activity on this device's clock
// pos: Every entry of TurnActivity into renderer state goes through here

import type { Session, TurnActivity } from '../../shared/types'

/**
 * A remote Host's clock can differ from ours, so timers must not mix the two.
 * Delivery time varies between snapshots, so a turn keeps its first offset;
 * otherwise its timers would jump back and forth. A larger change means one of
 * the clocks was adjusted.
 */
export function toLocalClock(activity: TurnActivity, now: number, previous?: TurnActivity): TurnActivity {
  const measured = now - activity.observedAt
  const kept = previous && previous.turnStartedAt - activity.turnStartedAt
  const offset = kept !== undefined && Math.abs(kept - measured) < 1_000 ? kept : measured
  const shift = <T extends number | undefined>(time: T) => (time === undefined ? time : time + offset) as T
  return {
    ...activity,
    observedAt: shift(activity.observedAt),
    turnStartedAt: shift(activity.turnStartedAt),
    silentSince: shift(activity.silentSince),
    model: { ...activity.model, startedAt: shift(activity.model.startedAt) },
    tools: activity.tools.map(tool => ({
      ...tool,
      startedAt: shift(tool.startedAt),
      lastOutputAt: shift(tool.lastOutputAt),
    })),
    retry: activity.retry && { ...activity.retry, resumesAt: shift(activity.retry.resumesAt) },
    compactingSince: shift(activity.compactingSince),
    awaitingUserSince: shift(activity.awaitingUserSince),
    stoppingSince: shift(activity.stoppingSince),
  }
}

/** For session payloads, taken as soon as the Host's response arrives. */
export function withLocalTurnActivity<T extends Session | null>(session: T, now = Date.now()): T {
  if (!session?.turnActivity) return session
  return { ...session, turnActivity: toLocalClock(session.turnActivity, now) }
}

/** For live events. `null` means the turn has settled. */
export function applyTurnActivity(session: Session, activity: TurnActivity | null, now = Date.now()): Session {
  return { ...session, turnActivity: activity ? toLocalClock(activity, now, session.turnActivity) : undefined }
}
