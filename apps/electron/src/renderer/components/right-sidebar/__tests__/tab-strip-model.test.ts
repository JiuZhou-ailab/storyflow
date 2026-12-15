// input: Pure tab-strip order, filter, overflow hysteresis, and scroll alignment helpers
// output: Unit regression coverage for multi-tab state transitions
// pos: Fast CI verification for tab strip invariants

import { describe, expect, it } from 'bun:test'
import {
  computeScrollLeftForActiveTab,
  filterTabItems,
  getCloseOtherTabIds,
  orderTabItems,
  reorderTabItems,
  shouldShowTabOverflow,
  syncTabIdsOrder,
} from '../tab-strip-model'

describe('tab-strip-model', () => {
  it('reconciles incoming tab ids while preserving user-reordered positions', () => {
    const synced = syncTabIdsOrder(['a', 'b', 'c', 'd'], ['c', 'a', 'removed', 'b'])
    expect(synced).toEqual(['c', 'a', 'b', 'd'])
  })

  it('orders items according to ordered ids and appends unseen items', () => {
    const items = [
      { id: 'a', title: 'A' },
      { id: 'b', title: 'B' },
      { id: 'c', title: 'C' },
    ]
    expect(orderTabItems(items, ['c', 'a']).map((i) => i.id)).toEqual(['c', 'a', 'b'])
  })

  it('reorders tabs before or after a target tab', () => {
    expect(reorderTabItems(['a', 'b', 'c', 'd'], 'd', 'b', 'before')).toEqual(['a', 'd', 'b', 'c'])
    expect(reorderTabItems(['a', 'b', 'c', 'd'], 'a', 'c', 'after')).toEqual(['b', 'c', 'a', 'd'])
    expect(reorderTabItems(['a', 'b', 'c'], 'a', 'a', 'before')).toEqual(['a', 'b', 'c'])
  })

  it('filters open tabs by title, subtitle, or tooltip case-insensitively', () => {
    const items = [
      { id: '1', title: 'Chapter 1', subtitle: 'story/ch1.md' },
      { id: '2', title: 'Outline', subtitle: 'global/outline.md' },
      { id: '3', title: 'Notes', tooltip: 'free/notes-draft.md' },
    ]
    expect(filterTabItems(items, '  OUTLINE ').map((i) => i.id)).toEqual(['2'])
    expect(filterTabItems(items, 'ch1').map((i) => i.id)).toEqual(['1'])
    expect(filterTabItems(items, 'draft').map((i) => i.id)).toEqual(['3'])
    expect(filterTabItems(items, '')).toHaveLength(3)
  })

  it('detects overflow with content-width exit hysteresis and avoids false positives when scrollWidth === clientWidth', () => {
    expect(shouldShowTabOverflow({ scrollWidth: 400, clientWidth: 400, tabCount: 1 })).toBe(false)
    expect(shouldShowTabOverflow({ scrollWidth: 500, clientWidth: 400, contentWidth: 500, tabCount: 5 })).toBe(true)
    expect(shouldShowTabOverflow({
      scrollWidth: 472,
      clientWidth: 472,
      contentWidth: 506,
      triggerWidth: 36,
      tabCount: 5,
      currentlyOverflowing: true,
    })).toBe(true)
    // Closing down from 12 tabs to 2 tabs (2 * 112 = 224) leaves scrollWidth=clientWidth=472 in Chromium;
    // contentWidth cleanly exits overflow immediately.
    expect(shouldShowTabOverflow({
      scrollWidth: 472,
      clientWidth: 472,
      contentWidth: 224,
      triggerWidth: 36,
      tabCount: 2,
      currentlyOverflowing: true,
    })).toBe(false)
    // Closing down near boundary (regained = 436 + 36 = 472, buffer = 8 -> threshold 464) exits cleanly without oscillation
    expect(shouldShowTabOverflow({
      scrollWidth: 454,
      clientWidth: 436,
      contentWidth: 454,
      triggerWidth: 36,
      tabCount: 4,
      currentlyOverflowing: true,
    })).toBe(false)
    expect(shouldShowTabOverflow({ scrollWidth: 380, clientWidth: 400, tabCount: 5, currentlyOverflowing: true })).toBe(true)
    expect(shouldShowTabOverflow({ scrollWidth: 350, clientWidth: 400, tabCount: 5, currentlyOverflowing: true })).toBe(false)
  })

  it('computes scrollLeft adjustment only when the active tab falls outside the viewport', () => {
    expect(computeScrollLeftForActiveTab({ tabLeft: 120, tabWidth: 120, scrollLeft: 100, clientWidth: 300 })).toBeNull()
    expect(computeScrollLeftForActiveTab({ tabLeft: 40, tabWidth: 120, scrollLeft: 100, clientWidth: 300 })).toBe(40)
    expect(computeScrollLeftForActiveTab({ tabLeft: 360, tabWidth: 120, scrollLeft: 100, clientWidth: 300 })).toBe(180)
  })

  it('collects only non-kept tab ids for close-others', () => {
    expect(getCloseOtherTabIds(['a', 'b', 'c'], 'b')).toEqual(['a', 'c'])
  })
})
