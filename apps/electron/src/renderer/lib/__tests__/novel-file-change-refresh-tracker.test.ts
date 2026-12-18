import { describe, expect, it } from 'bun:test'
import { createNovelFileChangeRefreshTracker } from '../novel-file-change-refresh-tracker'

describe('novel file-change refresh tracker', () => {
  it('bounds completed keys while retaining the newest keys', () => {
    const tracker = createNovelFileChangeRefreshTracker(2)

    tracker.markCompleted('root\none')
    tracker.markCompleted('root\ntwo')
    tracker.markCompleted('root\nthree')

    expect(tracker.completedSize).toBe(2)
    expect(tracker.hasCompleted('root\none')).toBe(false)
    expect(tracker.hasCompleted('root\ntwo')).toBe(true)
    expect(tracker.hasCompleted('root\nthree')).toBe(true)
  })

  it('does not start the same refresh twice while it is pending', () => {
    const tracker = createNovelFileChangeRefreshTracker(2)

    expect(tracker.beginPending('root\nsignature')).toBe(true)
    expect(tracker.beginPending('root\nsignature')).toBe(false)
    expect(tracker.isPending('root\nsignature')).toBe(true)

    tracker.finishPending('root\nsignature')

    expect(tracker.isPending('root\nsignature')).toBe(false)
    expect(tracker.beginPending('root\nsignature')).toBe(true)
  })

  it('does not restart a completed refresh until its bounded entry is evicted', () => {
    const tracker = createNovelFileChangeRefreshTracker(1)

    expect(tracker.beginPending('root\none')).toBe(true)
    tracker.finishPending('root\none')
    tracker.markCompleted('root\none')
    expect(tracker.beginPending('root\none')).toBe(false)

    tracker.markCompleted('root\ntwo')
    expect(tracker.beginPending('root\none')).toBe(true)
  })
})
