// input: Responsive layout and drag-collapse solver functions
// output: Unit verification for narrow-window yield order, outward drag collapse, and full-view geometry
// pos: Protects right-workspace sizing contract ahead of #367 shell integration

import { describe, expect, it } from 'bun:test'
import {
  RIGHT_WORKSPACE_CHAT_MIN_WIDTH,
  RIGHT_WORKSPACE_DIRECTORY_DEFAULT_WIDTH,
  RIGHT_WORKSPACE_MIN_WIDTH,
  resolveResponsiveRightWorkspaceLayout,
  resolveRightWorkspaceDragResize,
} from '../right-workspace-layout-policy'
import { hasVisibleExpandedRightSidebarButton } from '../right-workspace-state'

describe('right-workspace-layout-policy', () => {
  it('follows the narrow-window yield chain: collapse directory -> shrink right pane -> collapse right pane', () => {
    const base = {
      activityRailWidth: 240,
      sessionListWidth: 0,
      chatMinWidth: RIGHT_WORKSPACE_CHAT_MIN_WIDTH,
      rightPaneDesiredWidth: 460,
      rightPaneMinWidth: RIGHT_WORKSPACE_MIN_WIDTH,
      directoryDesiredWidth: RIGHT_WORKSPACE_DIRECTORY_DEFAULT_WIDTH,
      userRightPaneVisible: true,
      userDirectoryVisible: true,
      isMaximized: false,
    }

    // 1440px shell with default 680px outer width: chat=520, right=680 (460 doc + 220 dir)
    const wide = resolveResponsiveRightWorkspaceLayout({ ...base, shellWidth: 1440 })
    expect(wide.yieldStage).toBe('expanded')
    expect(wide.directoryVisible).toBe(true)
    expect(wide.rightPaneVisible).toBe(true)
    expect(wide.rightPaneWidth).toBe(460)
    expect(wide.directoryWidth).toBe(220)
    expect(wide.chatWidth).toBe(520)

    // 1200px: main=960, rightBudget=600 (< 460+220=680) -> Step 1: collapse directory first
    const narrow1 = resolveResponsiveRightWorkspaceLayout({ ...base, shellWidth: 1200 })
    expect(narrow1.yieldStage).toBe('directory-collapsed')
    expect(narrow1.directoryVisible).toBe(false)
    expect(narrow1.directoryAutoCollapsed).toBe(true)
    expect(narrow1.rightPaneVisible).toBe(true)
    expect(narrow1.rightPaneWidth).toBe(460)
    expect(narrow1.chatWidth).toBe(500)

    // 1000px: main=760, rightBudget=360 (< 460) -> Step 2: shrink right pane while protecting chatMinWidth
    const narrow2 = resolveResponsiveRightWorkspaceLayout({ ...base, shellWidth: 1000 })
    expect(narrow2.yieldStage).toBe('right-pane-shrunk')
    expect(narrow2.directoryVisible).toBe(false)
    expect(narrow2.rightPaneVisible).toBe(true)
    expect(narrow2.rightPaneWidth).toBe(360)
    expect(narrow2.chatWidth).toBe(RIGHT_WORKSPACE_CHAT_MIN_WIDTH)

    // 840px: main=600, rightBudget=240 (< 320) -> Step 3: collapse right pane last
    const narrow3 = resolveResponsiveRightWorkspaceLayout({ ...base, shellWidth: 840 })
    expect(narrow3.yieldStage).toBe('right-pane-collapsed')
    expect(narrow3.directoryVisible).toBe(false)
    expect(narrow3.rightPaneVisible).toBe(false)
    expect(narrow3.rightPaneAutoCollapsed).toBe(true)
    expect(narrow3.chatWidth).toBe(600)

    // Widening back to 1440px restores directory and right pane cleanly
    const restored = resolveResponsiveRightWorkspaceLayout({ ...base, shellWidth: 1440 })
    expect(restored.yieldStage).toBe('expanded')
    expect(restored.directoryVisible).toBe(true)
    expect(restored.rightPaneVisible).toBe(true)
  })

  it('supports outer-total width model aligned with RightWorkspaceHost (680 default / 640 two-column / 400 chat floor)', () => {
    const base = {
      activityRailWidth: 240,
      chatMinWidth: RIGHT_WORKSPACE_CHAT_MIN_WIDTH,
      directoryDesiredWidth: RIGHT_WORKSPACE_DIRECTORY_DEFAULT_WIDTH,
      rightPaneMinWidth: RIGHT_WORKSPACE_MIN_WIDTH,
      widthModel: 'outer-total' as const,
      userRightPaneVisible: true,
      userDirectoryVisible: true,
      isMaximized: false,
    }

    // 1440px shell with default 680px outer width: two-column (460 doc + 220 dir) and chat=520 (>500)
    const default1440 = resolveResponsiveRightWorkspaceLayout({ ...base, shellWidth: 1440 })
    expect(default1440.yieldStage).toBe('expanded')
    expect(default1440.totalRightWidth).toBe(680)
    expect(default1440.rightPaneWidth).toBe(460)
    expect(default1440.directoryWidth).toBe(220)
    expect(default1440.directoryVisible).toBe(true)
    expect(default1440.canDockDirectory).toBe(true)
    expect(default1440.chatWidth).toBe(520)

    // 1280px shell with default 680px outer width (rightBudget=640 < 680): auto-folds directory into right-edge drawer
    const default1280 = resolveResponsiveRightWorkspaceLayout({ ...base, shellWidth: 1280 })
    expect(default1280.yieldStage).toBe('directory-collapsed')
    expect(default1280.totalRightWidth).toBe(460)
    expect(default1280.chatWidth).toBe(580)
    expect(default1280.directoryVisible).toBe(false)
    expect(default1280.canDockDirectory).toBe(false)
    expect(default1280.rightPaneVisible).toBe(true)

    // 1440px shell with widened 700px outer width (>= 640): two-column expanded (220 dir + 480 pane)
    const wide700 = resolveResponsiveRightWorkspaceLayout({ ...base, shellWidth: 1440, rightPaneDesiredWidth: 700 })
    expect(wide700.yieldStage).toBe('expanded')
    expect(wide700.totalRightWidth).toBe(700)
    expect(wide700.directoryVisible).toBe(true)
    expect(wide700.directoryWidth).toBe(220)
    expect(wide700.rightPaneWidth).toBe(480)

    // Shrinking shell to 1200px (rightBudget=560) auto-collapses directory first to 480px total
    const yieldDir = resolveResponsiveRightWorkspaceLayout({ ...base, shellWidth: 1200, rightPaneDesiredWidth: 700 })
    expect(yieldDir.yieldStage).toBe('directory-collapsed')
    expect(yieldDir.directoryVisible).toBe(false)
    expect(yieldDir.canDockDirectory).toBe(false)
    expect(yieldDir.totalRightWidth).toBe(480)
  })

  it('keeps canDockDirectory independent from userDirectoryVisible in wide and maximized states', () => {
    // 1440px shell with 681px outer width: closing directory must not drop dockable capability.
    const wideClosed = resolveResponsiveRightWorkspaceLayout({
      shellWidth: 1440,
      activityRailWidth: 240,
      chatMinWidth: RIGHT_WORKSPACE_CHAT_MIN_WIDTH,
      rightPaneDesiredWidth: 681,
      rightPaneMinWidth: RIGHT_WORKSPACE_MIN_WIDTH,
      directoryDesiredWidth: RIGHT_WORKSPACE_DIRECTORY_DEFAULT_WIDTH,
      widthModel: 'outer-total',
      userRightPaneVisible: true,
      userDirectoryVisible: false,
      isMaximized: false,
    })
    expect(wideClosed.canDockDirectory).toBe(true)
    expect(wideClosed.directoryVisible).toBe(false)
    expect(wideClosed.totalRightWidth).toBe(681)

    const wideReopened = resolveResponsiveRightWorkspaceLayout({
      shellWidth: 1440,
      activityRailWidth: 240,
      chatMinWidth: RIGHT_WORKSPACE_CHAT_MIN_WIDTH,
      rightPaneDesiredWidth: 681,
      rightPaneMinWidth: RIGHT_WORKSPACE_MIN_WIDTH,
      directoryDesiredWidth: RIGHT_WORKSPACE_DIRECTORY_DEFAULT_WIDTH,
      widthModel: 'outer-total',
      userRightPaneVisible: true,
      userDirectoryVisible: true,
      isMaximized: false,
    })
    expect(wideReopened.canDockDirectory).toBe(true)
    expect(wideReopened.directoryVisible).toBe(true)
    expect(wideReopened.directoryWidth).toBe(220)
    expect(wideReopened.rightPaneWidth).toBe(461)

    // Narrow budget (< desired wide width) disables docking even when user closed directory.
    const narrowClosed = resolveResponsiveRightWorkspaceLayout({
      shellWidth: 1200,
      activityRailWidth: 240,
      chatMinWidth: RIGHT_WORKSPACE_CHAT_MIN_WIDTH,
      rightPaneDesiredWidth: 681,
      rightPaneMinWidth: RIGHT_WORKSPACE_MIN_WIDTH,
      directoryDesiredWidth: RIGHT_WORKSPACE_DIRECTORY_DEFAULT_WIDTH,
      widthModel: 'outer-total',
      userRightPaneVisible: true,
      userDirectoryVisible: false,
      isMaximized: false,
    })
    expect(narrowClosed.canDockDirectory).toBe(false)

    // Maximized mode follows mainAreaWidth >= 640 regardless of userDirectoryVisible.
    const maxClosed = resolveResponsiveRightWorkspaceLayout({
      shellWidth: 1440,
      activityRailWidth: 240,
      rightPaneDesiredWidth: 460,
      userRightPaneVisible: true,
      userDirectoryVisible: false,
      isMaximized: true,
    })
    expect(maxClosed.canDockDirectory).toBe(true)
    expect(maxClosed.directoryVisible).toBe(false)

    const maxNarrow = resolveResponsiveRightWorkspaceLayout({
      shellWidth: 780,
      activityRailWidth: 240,
      rightPaneDesiredWidth: 460,
      userRightPaneVisible: true,
      userDirectoryVisible: false,
      isMaximized: true,
    })
    expect(maxNarrow.canDockDirectory).toBe(false)
  })

  it('fills the main area when maximized while keeping chat hidden', () => {
    const full = resolveResponsiveRightWorkspaceLayout({
      shellWidth: 1440,
      activityRailWidth: 240,
      userRightPaneVisible: true,
      userDirectoryVisible: true,
      isMaximized: true,
    })

    expect(full.yieldStage).toBe('maximized')
    expect(full.chatVisible).toBe(false)
    expect(full.chatWidth).toBe(0)
    expect(full.rightPaneVisible).toBe(true)
    expect(full.directoryVisible).toBe(true)
    expect(full.totalRightWidth).toBe(1200)
    expect(full.rightPaneWidth).toBe(980)
  })

  it('clamps above minWidth and auto-collapses when dragged outward past the overshoot threshold', () => {
    const clamped = resolveRightWorkspaceDragResize({
      startWidth: 420,
      dragDeltaX: -120, // raw=300 (< 320, > 320-64=256)
      minWidth: 320,
      maxWidth: 900,
      collapseOvershoot: 64,
      lastExpandedWidth: 420,
    })
    expect(clamped.shouldCollapse).toBe(false)
    expect(clamped.nextWidth).toBe(320)
    expect(clamped.preservableWidth).toBe(420)

    const preview = resolveRightWorkspaceDragResize({
      startWidth: 420,
      dragDeltaX: -140, // raw=280 (past half overshoot)
      minWidth: 320,
      maxWidth: 900,
      collapseOvershoot: 64,
      lastExpandedWidth: 420,
    })
    expect(preview.shouldCollapse).toBe(false)
    expect(preview.previewCollapse).toBe(true)
    expect(preview.preservableWidth).toBe(420)

    const collapsed = resolveRightWorkspaceDragResize({
      startWidth: 420,
      dragDeltaX: -170, // raw=250 (<= 256)
      minWidth: 320,
      maxWidth: 900,
      collapseOvershoot: 64,
      lastExpandedWidth: 420,
    })
    expect(collapsed.shouldCollapse).toBe(true)
    expect(collapsed.preservableWidth).toBe(420)
  })

  it('rejects hidden keepAlive collapse buttons when checking right-sidebar expansion', () => {
    const hiddenButton = {
      getAttribute: (name: string) => (name === 'aria-expanded' ? 'false' : null),
      closest: (selector: string) => (selector === '[aria-hidden="true"]' ? {} : null),
      getClientRects: () => [],
    }
    const mountedVisibleButAriaCollapsed = {
      getAttribute: (name: string) => (name === 'aria-expanded' ? 'false' : null),
      closest: () => null,
      getClientRects: () => [{ width: 26, height: 26 }],
    }
    const visibleExpandedButton = {
      getAttribute: (name: string) => (name === 'aria-expanded' ? 'true' : null),
      closest: () => null,
      getClientRects: () => [{ width: 26, height: 26 }],
    }

    expect(hasVisibleExpandedRightSidebarButton({
      querySelectorAll: () => [hiddenButton, mountedVisibleButAriaCollapsed],
    } as unknown as Document)).toBe(false)

    expect(hasVisibleExpandedRightSidebarButton({
      querySelectorAll: () => [hiddenButton, visibleExpandedButton],
    } as unknown as Document)).toBe(true)
  })
})
