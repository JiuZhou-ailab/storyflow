// input: Shell width, column preferences, full-view state, and drag delta
// output: Deterministic right-workspace geometry with drag-to-collapse and narrow-window yield ordering
// pos: Layout policy controller used by RightWorkspaceHost and AppShell

import {
  RIGHT_WORKSPACE_DEFAULT_WIDTH as SHARED_RIGHT_WORKSPACE_DEFAULT_WIDTH,
  RIGHT_WORKSPACE_MIN_WIDTH as SHARED_RIGHT_WORKSPACE_MIN_WIDTH,
  RIGHT_WORKSPACE_TWO_COLUMN_MIN_WIDTH as SHARED_RIGHT_WORKSPACE_TWO_COLUMN_MIN_WIDTH,
  WORKSPACE_DIRECTORY_DEFAULT_WIDTH,
  WORKSPACE_DIRECTORY_MIN_WIDTH,
  WORKSPACE_DIRECTORY_MAX_WIDTH,
} from '../app-shell/panel-constants'

export const RIGHT_WORKSPACE_DEFAULT_WIDTH = SHARED_RIGHT_WORKSPACE_DEFAULT_WIDTH
export const RIGHT_WORKSPACE_MIN_WIDTH = SHARED_RIGHT_WORKSPACE_MIN_WIDTH
export const RIGHT_WORKSPACE_MAX_WIDTH = 1200
export const RIGHT_WORKSPACE_DIRECTORY_DEFAULT_WIDTH = WORKSPACE_DIRECTORY_DEFAULT_WIDTH
export const RIGHT_WORKSPACE_DIRECTORY_MIN_WIDTH = WORKSPACE_DIRECTORY_MIN_WIDTH
export const RIGHT_WORKSPACE_DIRECTORY_MAX_WIDTH = WORKSPACE_DIRECTORY_MAX_WIDTH
export const RIGHT_WORKSPACE_SPLIT_MIN_WIDTH = SHARED_RIGHT_WORKSPACE_TWO_COLUMN_MIN_WIDTH
/** Aligned with #372 WRITING_ASSISTANT_MIN_WIDTH (400px). */
export const RIGHT_WORKSPACE_CHAT_MIN_WIDTH = 400
export const RIGHT_WORKSPACE_DRAG_COLLAPSE_OVERSHOOT = 64

export type RightWorkspaceWidthModel = 'split-sum' | 'outer-total'

export type RightWorkspaceYieldStage =
  | 'maximized'
  | 'user-collapsed'
  | 'expanded'
  | 'directory-collapsed'
  | 'right-pane-shrunk'
  | 'right-pane-collapsed'

export interface ResolveRightWorkspaceDragResizeInput {
  startWidth: number
  /** Positive widens the right column (sash dragged left); negative narrows it (dragged right). */
  dragDeltaX: number
  minWidth?: number
  maxWidth: number
  collapseOvershoot?: number
  /** Preserved width to restore after auto-collapse and re-expand. */
  lastExpandedWidth?: number
}

export interface RightWorkspaceDragResizeResult {
  nextWidth: number
  preservableWidth: number
  shouldCollapse: boolean
  previewCollapse: boolean
}

export function resolveRightWorkspaceDragResize({
  startWidth,
  dragDeltaX,
  minWidth = RIGHT_WORKSPACE_MIN_WIDTH,
  maxWidth,
  collapseOvershoot = RIGHT_WORKSPACE_DRAG_COLLAPSE_OVERSHOOT,
  lastExpandedWidth,
}: ResolveRightWorkspaceDragResizeInput): RightWorkspaceDragResizeResult {
  const effectiveMax = Math.max(minWidth, maxWidth)
  const fallbackExpanded = Math.min(
    effectiveMax,
    Math.max(minWidth, lastExpandedWidth ?? startWidth),
  )
  const rawWidth = startWidth + dragDeltaX
  const collapseThreshold = minWidth - Math.max(16, collapseOvershoot)

  if (rawWidth <= collapseThreshold) {
    return {
      nextWidth: fallbackExpanded,
      preservableWidth: fallbackExpanded,
      shouldCollapse: true,
      previewCollapse: true,
    }
  }

  if (rawWidth < minWidth) {
    return {
      nextWidth: minWidth,
      preservableWidth: fallbackExpanded,
      shouldCollapse: false,
      previewCollapse: rawWidth <= minWidth - Math.round(collapseOvershoot * 0.5),
    }
  }

  const clamped = Math.min(rawWidth, effectiveMax)
  return {
    nextWidth: clamped,
    preservableWidth: clamped,
    shouldCollapse: false,
    previewCollapse: false,
  }
}

export interface ResolveResponsiveRightWorkspaceLayoutInput {
  shellWidth: number
  activityRailWidth?: number
  sessionListWidth?: number
  panelGap?: number
  chatMinWidth?: number
  rightPaneDesiredWidth?: number
  rightPaneMinWidth?: number
  directoryDesiredWidth?: number
  directoryMinWidth?: number
  splitMinWidth?: number
  /**
   * 'split-sum': `rightPaneDesiredWidth` is content width + separate `directoryDesiredWidth` (standalone split host).
   * 'outer-total': `rightPaneDesiredWidth` is total right shell width matching #372 `RightWorkspaceHost`.
   */
  widthModel?: RightWorkspaceWidthModel
  userRightPaneVisible: boolean
  userDirectoryVisible: boolean
  isMaximized: boolean
}

export interface ResponsiveRightWorkspaceLayoutResult {
  mainAreaWidth: number
  rightPaneVisible: boolean
  directoryVisible: boolean
  /** Whether the current layout geometry supports a docked two-column directory regardless of user toggle state. */
  canDockDirectory: boolean
  rightPaneWidth: number
  directoryWidth: number
  totalRightWidth: number
  chatVisible: boolean
  chatWidth: number
  yieldStage: RightWorkspaceYieldStage
  directoryAutoCollapsed: boolean
  rightPaneAutoCollapsed: boolean
}

/**
 * Resolves right-workspace sizing under narrow viewports using the ordered yield chain:
 * 1. Collapse directory first (`directory-collapsed`)
 * 2. Shrink right pane down to `rightPaneMinWidth` (`right-pane-shrunk`)
 * 3. Collapse right pane last (`right-pane-collapsed`) so chat retains `chatMinWidth`.
 */
export function resolveResponsiveRightWorkspaceLayout({
  shellWidth,
  activityRailWidth = 0,
  sessionListWidth = 0,
  panelGap = 0,
  chatMinWidth = RIGHT_WORKSPACE_CHAT_MIN_WIDTH,
  rightPaneDesiredWidth = RIGHT_WORKSPACE_DEFAULT_WIDTH,
  rightPaneMinWidth = RIGHT_WORKSPACE_MIN_WIDTH,
  directoryDesiredWidth = RIGHT_WORKSPACE_DIRECTORY_DEFAULT_WIDTH,
  directoryMinWidth = RIGHT_WORKSPACE_DIRECTORY_MIN_WIDTH,
  splitMinWidth = RIGHT_WORKSPACE_SPLIT_MIN_WIDTH,
  widthModel = 'split-sum',
  userRightPaneVisible,
  userDirectoryVisible,
  isMaximized,
}: ResolveResponsiveRightWorkspaceLayoutInput): ResponsiveRightWorkspaceLayoutResult {
  const mainAreaWidth = Math.max(0, shellWidth - activityRailWidth - sessionListWidth - panelGap)

  if (!userRightPaneVisible) {
    return {
      mainAreaWidth,
      rightPaneVisible: false,
      directoryVisible: false,
      canDockDirectory: false,
      rightPaneWidth: 0,
      directoryWidth: 0,
      totalRightWidth: 0,
      chatVisible: true,
      chatWidth: mainAreaWidth,
      yieldStage: 'user-collapsed',
      directoryAutoCollapsed: false,
      rightPaneAutoCollapsed: false,
    }
  }

  const normalizedRightDesired = Math.max(rightPaneMinWidth, rightPaneDesiredWidth)
  const normalizedDirectoryDesired = Math.max(directoryMinWidth, directoryDesiredWidth)

  if (isMaximized) {
    const canDockDirectory = mainAreaWidth >= splitMinWidth
    const canSplitInFullView = userDirectoryVisible && canDockDirectory
    const directoryWidth = canSplitInFullView
      ? Math.min(normalizedDirectoryDesired, Math.max(directoryMinWidth, mainAreaWidth - rightPaneMinWidth))
      : 0
    const rightPaneWidth = Math.max(0, mainAreaWidth - directoryWidth)
    return {
      mainAreaWidth,
      rightPaneVisible: true,
      directoryVisible: canSplitInFullView,
      canDockDirectory,
      rightPaneWidth,
      directoryWidth,
      totalRightWidth: mainAreaWidth,
      chatVisible: false,
      chatWidth: 0,
      yieldStage: 'maximized',
      directoryAutoCollapsed: userDirectoryVisible && !canSplitInFullView,
      rightPaneAutoCollapsed: false,
    }
  }

  const rightBudget = Math.max(0, mainAreaWidth - chatMinWidth - panelGap)

  if (widthModel === 'outer-total') {
    const outerDesired = normalizedRightDesired
    const canDockDirectory = outerDesired >= splitMinWidth && rightBudget >= outerDesired
    const canShowTwoColumn = userDirectoryVisible && outerDesired >= splitMinWidth
    const directoryWidth = canShowTwoColumn
      ? Math.min(normalizedDirectoryDesired, Math.max(directoryMinWidth, outerDesired - rightPaneMinWidth))
      : 0
    const singleColumnWidth = canShowTwoColumn
      ? Math.max(rightPaneMinWidth, outerDesired - directoryWidth)
      : outerDesired

    if (canShowTwoColumn && rightBudget >= outerDesired) {
      return {
        mainAreaWidth,
        rightPaneVisible: true,
        directoryVisible: true,
        canDockDirectory,
        rightPaneWidth: singleColumnWidth,
        directoryWidth,
        totalRightWidth: outerDesired,
        chatVisible: true,
        chatWidth: Math.max(chatMinWidth, mainAreaWidth - outerDesired - panelGap),
        yieldStage: 'expanded',
        directoryAutoCollapsed: false,
        rightPaneAutoCollapsed: false,
      }
    }

    if (rightBudget >= singleColumnWidth) {
      const autoCollapsedDir = userDirectoryVisible && outerDesired >= splitMinWidth
      return {
        mainAreaWidth,
        rightPaneVisible: true,
        directoryVisible: false,
        canDockDirectory,
        rightPaneWidth: singleColumnWidth,
        directoryWidth: 0,
        totalRightWidth: singleColumnWidth,
        chatVisible: true,
        chatWidth: Math.max(chatMinWidth, mainAreaWidth - singleColumnWidth - panelGap),
        yieldStage: autoCollapsedDir ? 'directory-collapsed' : 'expanded',
        directoryAutoCollapsed: userDirectoryVisible,
        rightPaneAutoCollapsed: false,
      }
    }

    if (rightBudget >= rightPaneMinWidth) {
      return {
        mainAreaWidth,
        rightPaneVisible: true,
        directoryVisible: false,
        canDockDirectory: false,
        rightPaneWidth: rightBudget,
        directoryWidth: 0,
        totalRightWidth: rightBudget,
        chatVisible: true,
        chatWidth: Math.max(chatMinWidth, mainAreaWidth - rightBudget - panelGap),
        yieldStage: 'right-pane-shrunk',
        directoryAutoCollapsed: userDirectoryVisible,
        rightPaneAutoCollapsed: false,
      }
    }

    return {
      mainAreaWidth,
      rightPaneVisible: false,
      directoryVisible: false,
      canDockDirectory: false,
      rightPaneWidth: 0,
      directoryWidth: 0,
      totalRightWidth: 0,
      chatVisible: true,
      chatWidth: mainAreaWidth,
      yieldStage: 'right-pane-collapsed',
      directoryAutoCollapsed: userDirectoryVisible,
      rightPaneAutoCollapsed: true,
    }
  }

  const canDockSplitSum = rightBudget >= normalizedRightDesired + normalizedDirectoryDesired

  // Stage 0: Full split view (right pane + optional directory) fits comfortably.
  if (userDirectoryVisible) {
    const combinedDesired = normalizedRightDesired + normalizedDirectoryDesired
    if (rightBudget >= combinedDesired) {
      return {
        mainAreaWidth,
        rightPaneVisible: true,
        directoryVisible: true,
        canDockDirectory: true,
        rightPaneWidth: normalizedRightDesired,
        directoryWidth: normalizedDirectoryDesired,
        totalRightWidth: combinedDesired,
        chatVisible: true,
        chatWidth: Math.max(chatMinWidth, mainAreaWidth - combinedDesired - panelGap),
        yieldStage: 'expanded',
        directoryAutoCollapsed: false,
        rightPaneAutoCollapsed: false,
      }
    }
  } else if (rightBudget >= normalizedRightDesired) {
    return {
      mainAreaWidth,
      rightPaneVisible: true,
      directoryVisible: false,
      canDockDirectory: canDockSplitSum,
      rightPaneWidth: normalizedRightDesired,
      directoryWidth: 0,
      totalRightWidth: normalizedRightDesired,
      chatVisible: true,
      chatWidth: Math.max(chatMinWidth, mainAreaWidth - normalizedRightDesired - panelGap),
      yieldStage: 'expanded',
      directoryAutoCollapsed: false,
      rightPaneAutoCollapsed: false,
    }
  }

  // Yield Step 1: Collapse directory first while keeping right pane at desired width.
  if (rightBudget >= normalizedRightDesired) {
    return {
      mainAreaWidth,
      rightPaneVisible: true,
      directoryVisible: false,
      canDockDirectory: false,
      rightPaneWidth: normalizedRightDesired,
      directoryWidth: 0,
      totalRightWidth: normalizedRightDesired,
      chatVisible: true,
      chatWidth: Math.max(chatMinWidth, mainAreaWidth - normalizedRightDesired - panelGap),
      yieldStage: 'directory-collapsed',
      directoryAutoCollapsed: userDirectoryVisible,
      rightPaneAutoCollapsed: false,
    }
  }

  // Yield Step 2: Shrink right pane down toward rightPaneMinWidth while protecting chatMinWidth.
  if (rightBudget >= rightPaneMinWidth) {
    return {
      mainAreaWidth,
      rightPaneVisible: true,
      directoryVisible: false,
      canDockDirectory: false,
      rightPaneWidth: rightBudget,
      directoryWidth: 0,
      totalRightWidth: rightBudget,
      chatVisible: true,
      chatWidth: Math.max(chatMinWidth, mainAreaWidth - rightBudget - panelGap),
      yieldStage: 'right-pane-shrunk',
      directoryAutoCollapsed: userDirectoryVisible,
      rightPaneAutoCollapsed: false,
    }
  }

  // Yield Step 3: Auto-collapse right pane last so chat keeps its floor.
  return {
    mainAreaWidth,
    rightPaneVisible: false,
    directoryVisible: false,
    canDockDirectory: false,
    rightPaneWidth: 0,
    directoryWidth: 0,
    totalRightWidth: 0,
    chatVisible: true,
    chatWidth: mainAreaWidth,
    yieldStage: 'right-pane-collapsed',
    directoryAutoCollapsed: userDirectoryVisible,
    rightPaneAutoCollapsed: true,
  }
}
