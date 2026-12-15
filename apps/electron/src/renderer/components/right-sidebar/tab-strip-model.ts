// input: Open tab descriptors, manual order memory, scroll geometry, and search query
// output: Pure tab-order reconciliation, drag reorder, search filtering, overflow detection, and active-tab scroll alignment
// pos: Framework-free tab strip state engine shared by WorkspaceTabStrip and NovelDocumentTabStrip

import { reorderTabPaths } from '@/lib/writing-workspace'

export interface WorkspaceTabItem {
  id: string
  title: string
  tooltip?: string
  subtitle?: string
  dirty?: boolean
  revealPath?: string
}

export interface TabOverflowCheckInput {
  scrollWidth: number
  clientWidth: number
  tabCount: number
  /** Sum of actual tab widths in DOM (unaffected by scrollWidth >= clientWidth floor). */
  contentWidth?: number
  /** Width of the overflow trigger when mounted, regained once hidden (default 36px). */
  triggerWidth?: number
  currentlyOverflowing?: boolean
  hysteresisPx?: number
}

export interface ActiveTabScrollInput {
  tabLeft: number
  tabWidth: number
  scrollLeft: number
  clientWidth: number
}

export function syncTabIdsOrder(
  incomingIds: readonly string[],
  previousOrder: readonly string[],
): string[] {
  const incomingSet = new Set(incomingIds)
  const kept = previousOrder.filter((id) => incomingSet.has(id))
  const keptSet = new Set(kept)
  for (const id of incomingIds) {
    if (!keptSet.has(id)) {
      kept.push(id)
      keptSet.add(id)
    }
  }
  return kept
}

export function orderTabItems<T extends { id: string }>(
  items: readonly T[],
  orderedIds: readonly string[],
): T[] {
  if (orderedIds.length === 0) return [...items]
  const byId = new Map(items.map((item) => [item.id, item]))
  const ordered: T[] = []
  const seen = new Set<string>()
  for (const id of orderedIds) {
    const item = byId.get(id)
    if (item && !seen.has(id)) {
      ordered.push(item)
      seen.add(id)
    }
  }
  for (const item of items) {
    if (!seen.has(item.id)) {
      ordered.push(item)
      seen.add(item.id)
    }
  }
  return ordered
}

export function reorderTabItems(
  ids: readonly string[],
  sourceId: string,
  targetId: string,
  position: 'before' | 'after' = 'before',
): string[] {
  return reorderTabPaths(ids, sourceId, targetId, position)
}

export function filterTabItems<T extends Pick<WorkspaceTabItem, 'id' | 'title' | 'tooltip' | 'subtitle'>>(
  items: readonly T[],
  query: string,
): T[] {
  const normalized = query.trim().toLocaleLowerCase()
  if (!normalized) return [...items]
  return items.filter((item) => (
    item.title.toLocaleLowerCase().includes(normalized)
    || (item.subtitle?.toLocaleLowerCase().includes(normalized) ?? false)
    || (item.tooltip?.toLocaleLowerCase().includes(normalized) ?? false)
  ))
}

/**
 * Determines whether the overflow trigger should be visible.
 * Uses actual tab `contentWidth` (since Chromium clamps `scrollWidth >= clientWidth`)
 * plus trigger-regain hysteresis so closing tabs cleanly exits overflow without jitter.
 */
export function shouldShowTabOverflow({
  scrollWidth,
  clientWidth,
  tabCount,
  contentWidth,
  triggerWidth = 36,
  currentlyOverflowing = false,
  hysteresisPx,
}: TabOverflowCheckInput): boolean {
  if (tabCount <= 1 || clientWidth <= 0) return false
  if (contentWidth !== undefined) {
    if (!currentlyOverflowing) {
      return Math.max(scrollWidth, contentWidth) > clientWidth + 1
    }
    const regainedWidth = clientWidth + Math.max(0, triggerWidth)
    const buffer = hysteresisPx ?? 8
    return contentWidth > Math.max(0, regainedWidth - buffer) + 1
  }
  const fallbackHysteresis = hysteresisPx ?? 36
  if (currentlyOverflowing) {
    return scrollWidth > Math.max(0, clientWidth - fallbackHysteresis) + 1
  }
  return scrollWidth > clientWidth + 1
}

/**
 * Computes the minimum horizontal scrollLeft adjustment needed to ensure the
 * active tab sits cleanly within the visible scrollport.
 */
export function computeScrollLeftForActiveTab({
  tabLeft,
  tabWidth,
  scrollLeft,
  clientWidth,
}: ActiveTabScrollInput): number | null {
  if (clientWidth <= 0 || tabWidth <= 0) return null
  const tabRight = tabLeft + tabWidth
  const viewportLeft = scrollLeft
  const viewportRight = scrollLeft + clientWidth

  if (tabLeft < viewportLeft) {
    return Math.max(0, tabLeft)
  }
  if (tabRight > viewportRight) {
    return Math.max(0, tabRight - clientWidth)
  }
  return null
}

export function getCloseOtherTabIds(ids: readonly string[], keepId: string): string[] {
  return ids.filter((id) => id !== keepId)
}
