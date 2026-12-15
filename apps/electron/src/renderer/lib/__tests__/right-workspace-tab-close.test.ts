// input: Active right-workspace tab closer bridge
// output: Unit verification for Cmd/Ctrl+W priority registration, visibility filtering, and dedup window
// pos: Guards Cmd/Ctrl+W tab-first closing behavior

import { beforeEach, describe, expect, it, mock } from 'bun:test'
import {
  __resetRightWorkspaceTabClosersForTests,
  closeActiveRightWorkspaceTab,
  hasActiveRightWorkspaceTab,
  markRightWorkspaceShortcutHandled,
  registerRightWorkspaceTabCloser,
  wasRightWorkspaceShortcutRecentlyHandled,
} from '../right-workspace-tab-close'

describe('right-workspace-tab-close', () => {
  beforeEach(() => {
    __resetRightWorkspaceTabClosersForTests()
  })

  it('closes the highest-priority visible closer first and ignores unavailable closers', async () => {
    const hiddenClose = mock(async () => true)
    const primaryClose = mock(async () => true)
    const secondaryClose = mock(async () => true)

    registerRightWorkspaceTabCloser('hidden', {
      priority: 10,
      isAvailable: () => false,
      closeActiveTab: hiddenClose,
    })
    const unregisterPrimary = registerRightWorkspaceTabCloser('primary', {
      priority: 0,
      isAvailable: () => true,
      closeActiveTab: primaryClose,
    })
    registerRightWorkspaceTabCloser('secondary', {
      priority: 5,
      isAvailable: () => true,
      closeActiveTab: secondaryClose,
    })

    expect(hasActiveRightWorkspaceTab()).toBe(true)
    expect(await closeActiveRightWorkspaceTab()).toBe(true)
    expect(hiddenClose).not.toHaveBeenCalled()
    expect(secondaryClose).toHaveBeenCalledTimes(1)
    expect(primaryClose).not.toHaveBeenCalled()

    unregisterPrimary()
  })

  it('returns false when no active tab closer is registered or available', async () => {
    const unregister = registerRightWorkspaceTabCloser('only', {
      isAvailable: () => true,
      closeActiveTab: () => true,
    })
    unregister()

    expect(hasActiveRightWorkspaceTab()).toBe(false)
    expect(await closeActiveRightWorkspaceTab()).toBe(false)
  })

  it('tracks duplicate shortcut dedup timing cleanly', () => {
    expect(wasRightWorkspaceShortcutRecentlyHandled(1000)).toBe(false)
    markRightWorkspaceShortcutHandled(1000)
    expect(wasRightWorkspaceShortcutRecentlyHandled(1150, 300)).toBe(true)
    expect(wasRightWorkspaceShortcutRecentlyHandled(1400, 300)).toBe(false)
  })
})
