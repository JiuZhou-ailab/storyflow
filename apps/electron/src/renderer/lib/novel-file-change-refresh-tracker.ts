// input: Root/signature keys for passive novel workspace refreshes
// output: Bounded completed-key replay tracking with in-flight de-duplication
// pos: Keeps long renderer sessions from retaining every historical file-change signature

export const DEFAULT_NOVEL_FILE_CHANGE_REFRESH_KEY_LIMIT = 256

export interface NovelFileChangeRefreshTracker {
  readonly completedSize: number
  hasCompleted(key: string): boolean
  isPending(key: string): boolean
  beginPending(key: string): boolean
  finishPending(key: string): void
  markCompleted(key: string): void
}

export function createNovelFileChangeRefreshTracker(
  completedKeyLimit = DEFAULT_NOVEL_FILE_CHANGE_REFRESH_KEY_LIMIT,
): NovelFileChangeRefreshTracker {
  if (!Number.isInteger(completedKeyLimit) || completedKeyLimit < 1) {
    throw new Error('completedKeyLimit must be a positive integer')
  }

  const completedKeys = new Set<string>()
  const pendingKeys = new Set<string>()

  return {
    get completedSize() {
      return completedKeys.size
    },

    hasCompleted(key) {
      return completedKeys.has(key)
    },

    isPending(key) {
      return pendingKeys.has(key)
    },

    beginPending(key) {
      if (completedKeys.has(key) || pendingKeys.has(key)) return false
      pendingKeys.add(key)
      return true
    },

    finishPending(key) {
      pendingKeys.delete(key)
    },

    markCompleted(key) {
      if (completedKeys.has(key)) return
      completedKeys.add(key)
      while (completedKeys.size > completedKeyLimit) {
        const oldestKey = completedKeys.values().next().value
        if (typeof oldestKey !== 'string') break
        completedKeys.delete(oldestKey)
      }
    },
  }
}
