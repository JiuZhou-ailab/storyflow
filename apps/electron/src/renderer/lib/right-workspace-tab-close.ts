// input: Active right-workspace tab closer registrations and shortcut timing guards
// output: Priority-ordered active-tab close dispatch for Cmd/Ctrl+W without double execution
// pos: Renderer bridge shared by WorkspaceTabStrip, NovelDocumentTabStrip, and useWindowCloseHandler

export interface RightWorkspaceTabCloserEntry {
  priority?: number
  isAvailable: () => boolean
  closeActiveTab: () => Promise<boolean> | boolean
}

interface RegisteredCloser {
  id: string
  order: number
  priority: number
  isAvailable: () => boolean
  closeActiveTab: () => Promise<boolean> | boolean
}

const closers = new Map<string, RegisteredCloser>()
let registrationOrder = 0
let lastShortcutHandledAt = 0

function getTopAvailableCloser(): RegisteredCloser | null {
  const candidates = [...closers.values()].filter((entry) => {
    try {
      return entry.isAvailable()
    } catch {
      return false
    }
  })
  if (candidates.length === 0) return null
  candidates.sort((left, right) => {
    if (right.priority !== left.priority) return right.priority - left.priority
    return right.order - left.order
  })
  return candidates[0] ?? null
}

/**
 * Registers an active right-workspace tab strip so Cmd/Ctrl+W closes its active
 * tab before dismissing panels or closing the window.
 */
export function registerRightWorkspaceTabCloser(
  id: string,
  entry: RightWorkspaceTabCloserEntry,
): () => void {
  const order = ++registrationOrder
  closers.set(id, {
    id,
    order,
    priority: entry.priority ?? 0,
    isAvailable: entry.isAvailable,
    closeActiveTab: entry.closeActiveTab,
  })
  return () => {
    const current = closers.get(id)
    if (current?.order === order) {
      closers.delete(id)
    }
  }
}

export function hasActiveRightWorkspaceTab(): boolean {
  return getTopAvailableCloser() !== null
}

export async function closeActiveRightWorkspaceTab(): Promise<boolean> {
  const target = getTopAvailableCloser()
  if (!target) return false
  return await target.closeActiveTab()
}

export function markRightWorkspaceShortcutHandled(now = Date.now()): void {
  lastShortcutHandledAt = now
}

export function wasRightWorkspaceShortcutRecentlyHandled(
  now = Date.now(),
  windowMs = 300,
): boolean {
  return lastShortcutHandledAt > 0 && now - lastShortcutHandledAt <= windowMs
}

export function __resetRightWorkspaceTabClosersForTests(): void {
  closers.clear()
  registrationOrder = 0
  lastShortcutHandledAt = 0
}
