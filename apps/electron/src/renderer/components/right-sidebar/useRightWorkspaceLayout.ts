// input: Container width, initial visibility/width preferences, and optional leave guard before auto-collapse
// output: Controlled right-workspace state, responsive yield geometry, full-view toggles, and drag-to-collapse handler
// pos: React controller hook ready for #367 RightWorkspaceHost and standalone RightWorkspaceSplitHost

import * as React from 'react'
import {
  RIGHT_WORKSPACE_CHAT_MIN_WIDTH,
  RIGHT_WORKSPACE_DEFAULT_WIDTH,
  RIGHT_WORKSPACE_DIRECTORY_DEFAULT_WIDTH,
  RIGHT_WORKSPACE_DIRECTORY_MAX_WIDTH,
  RIGHT_WORKSPACE_DIRECTORY_MIN_WIDTH,
  RIGHT_WORKSPACE_DRAG_COLLAPSE_OVERSHOOT,
  RIGHT_WORKSPACE_MAX_WIDTH,
  RIGHT_WORKSPACE_MIN_WIDTH,
  RIGHT_WORKSPACE_SPLIT_MIN_WIDTH,
  resolveResponsiveRightWorkspaceLayout,
  resolveRightWorkspaceDragResize,
  type ResponsiveRightWorkspaceLayoutResult,
  type RightWorkspaceWidthModel,
} from './right-workspace-layout-policy'

export interface UseRightWorkspaceLayoutOptions {
  /** Measured width of the outer shell (or host container when railWidth=0). */
  shellWidth: number
  activityRailWidth?: number
  sessionListWidth?: number
  panelGap?: number
  chatMinWidth?: number
  rightPaneMinWidth?: number
  rightPaneMaxWidth?: number
  directoryMinWidth?: number
  directoryMaxWidth?: number
  splitMinWidth?: number
  widthModel?: RightWorkspaceWidthModel
  collapseOvershoot?: number
  defaultRightPaneVisible?: boolean
  defaultDirectoryVisible?: boolean
  defaultRightPaneWidth?: number
  defaultDirectoryWidth?: number
  defaultMaximized?: boolean
  /** Optional async/sync guard invoked when drag-to-collapse or toggle collapses the panel. */
  beforeCollapse?: () => Promise<boolean> | boolean
}

export interface UseRightWorkspaceLayoutReturn {
  layout: ResponsiveRightWorkspaceLayoutResult
  userRightPaneVisible: boolean
  setUserRightPaneVisible: React.Dispatch<React.SetStateAction<boolean>>
  userDirectoryVisible: boolean
  setUserDirectoryVisible: React.Dispatch<React.SetStateAction<boolean>>
  rightPaneDesiredWidth: number
  setRightPaneDesiredWidth: (width: number) => void
  directoryDesiredWidth: number
  setDirectoryDesiredWidth: (width: number) => void
  isMaximized: boolean
  enterFullView: () => void
  exitFullView: () => void
  toggleFullView: () => void
  expandRightPane: () => void
  toggleRightPane: () => Promise<void>
  toggleDirectory: () => void
  isResizing: 'right-pane' | 'directory' | null
  previewCollapse: boolean
  beginRightPaneResize: (event: React.MouseEvent<HTMLElement>) => void
  beginDirectoryResize: (event: React.MouseEvent<HTMLElement>) => void
}

export function useRightWorkspaceLayout({
  shellWidth,
  activityRailWidth = 0,
  sessionListWidth = 0,
  panelGap = 0,
  chatMinWidth = RIGHT_WORKSPACE_CHAT_MIN_WIDTH,
  rightPaneMinWidth = RIGHT_WORKSPACE_MIN_WIDTH,
  rightPaneMaxWidth = RIGHT_WORKSPACE_MAX_WIDTH,
  directoryMinWidth = RIGHT_WORKSPACE_DIRECTORY_MIN_WIDTH,
  directoryMaxWidth = RIGHT_WORKSPACE_DIRECTORY_MAX_WIDTH,
  splitMinWidth = RIGHT_WORKSPACE_SPLIT_MIN_WIDTH,
  widthModel = 'split-sum',
  collapseOvershoot = RIGHT_WORKSPACE_DRAG_COLLAPSE_OVERSHOOT,
  defaultRightPaneVisible = true,
  defaultDirectoryVisible = true,
  defaultRightPaneWidth = RIGHT_WORKSPACE_DEFAULT_WIDTH,
  defaultDirectoryWidth = RIGHT_WORKSPACE_DIRECTORY_DEFAULT_WIDTH,
  defaultMaximized = false,
  beforeCollapse,
}: UseRightWorkspaceLayoutOptions): UseRightWorkspaceLayoutReturn {
  const [userRightPaneVisible, setUserRightPaneVisible] = React.useState(defaultRightPaneVisible)
  const [userDirectoryVisible, setUserDirectoryVisible] = React.useState(defaultDirectoryVisible)
  const [rightPaneDesiredWidth, setRightPaneDesiredWidthState] = React.useState(
    () => Math.max(rightPaneMinWidth, defaultRightPaneWidth),
  )
  const [directoryDesiredWidth, setDirectoryDesiredWidthState] = React.useState(
    () => Math.min(directoryMaxWidth, Math.max(directoryMinWidth, defaultDirectoryWidth)),
  )
  const [isMaximized, setIsMaximized] = React.useState(defaultMaximized)
  const [isResizing, setIsResizing] = React.useState<'right-pane' | 'directory' | null>(null)
  const [previewCollapse, setPreviewCollapse] = React.useState(false)

  const lastExpandedWidthRef = React.useRef(Math.max(rightPaneMinWidth, defaultRightPaneWidth))
  const stopDragRef = React.useRef<(() => void) | null>(null)
  const collapsingRef = React.useRef(false)

  React.useEffect(() => () => {
    stopDragRef.current?.()
  }, [])

  const setRightPaneDesiredWidth = React.useCallback((width: number) => {
    const next = Math.min(rightPaneMaxWidth, Math.max(rightPaneMinWidth, width))
    lastExpandedWidthRef.current = next
    setRightPaneDesiredWidthState(next)
  }, [rightPaneMaxWidth, rightPaneMinWidth])

  const setDirectoryDesiredWidth = React.useCallback((width: number) => {
    const next = Math.min(directoryMaxWidth, Math.max(directoryMinWidth, width))
    setDirectoryDesiredWidthState(next)
  }, [directoryMaxWidth, directoryMinWidth])

  const layout = React.useMemo(
    () => resolveResponsiveRightWorkspaceLayout({
      shellWidth,
      activityRailWidth,
      sessionListWidth,
      panelGap,
      chatMinWidth,
      rightPaneDesiredWidth,
      rightPaneMinWidth,
      directoryDesiredWidth,
      directoryMinWidth,
      splitMinWidth,
      widthModel,
      userRightPaneVisible,
      userDirectoryVisible,
      isMaximized,
    }),
    [
      activityRailWidth,
      chatMinWidth,
      directoryDesiredWidth,
      directoryMinWidth,
      isMaximized,
      panelGap,
      rightPaneDesiredWidth,
      rightPaneMinWidth,
      sessionListWidth,
      shellWidth,
      splitMinWidth,
      userDirectoryVisible,
      userRightPaneVisible,
      widthModel,
    ],
  )

  const latestRef = React.useRef({
    layout,
    widthModel,
    rightPaneMinWidth,
    rightPaneMaxWidth,
    directoryMinWidth,
    directoryMaxWidth,
    chatMinWidth,
    panelGap,
    collapseOvershoot,
    beforeCollapse,
  })
  latestRef.current = {
    layout,
    widthModel,
    rightPaneMinWidth,
    rightPaneMaxWidth,
    directoryMinWidth,
    directoryMaxWidth,
    chatMinWidth,
    panelGap,
    collapseOvershoot,
    beforeCollapse,
  }

  const enterFullView = React.useCallback(() => {
    setUserRightPaneVisible(true)
    setIsMaximized(true)
  }, [])

  const exitFullView = React.useCallback(() => {
    setIsMaximized(false)
  }, [])

  const toggleFullView = React.useCallback(() => {
    setIsMaximized((prev) => {
      if (!prev) setUserRightPaneVisible(true)
      return !prev
    })
  }, [])

  const collapseRightPaneWithGuard = React.useCallback(async () => {
    if (collapsingRef.current) return
    collapsingRef.current = true
    try {
      const ok = latestRef.current.beforeCollapse
        ? await latestRef.current.beforeCollapse()
        : true
      setRightPaneDesiredWidthState(lastExpandedWidthRef.current)
      if (!ok) return
      setIsMaximized(false)
      setUserRightPaneVisible(false)
    } finally {
      collapsingRef.current = false
    }
  }, [])

  const expandRightPane = React.useCallback(() => {
    setUserRightPaneVisible(true)
    const current = latestRef.current
    const rightBudget = Math.max(0, current.layout.mainAreaWidth - current.chatMinWidth - current.panelGap)
    if (rightBudget < current.rightPaneMinWidth) {
      // Narrow auto-collapsed viewports cannot show split panes without shrinking chat below its floor;
      // open full-view while keeping userRightPaneVisible=true so widening later restores split view.
      setIsMaximized(true)
      return
    }
    setIsMaximized(false)
  }, [])

  const toggleRightPane = React.useCallback(async () => {
    if (!latestRef.current.layout.rightPaneVisible) {
      expandRightPane()
      return
    }
    await collapseRightPaneWithGuard()
  }, [collapseRightPaneWithGuard, expandRightPane])

  const toggleDirectory = React.useCallback(() => {
    setUserDirectoryVisible((prev) => !prev)
  }, [])

  const beginRightPaneResize = React.useCallback((event: React.MouseEvent<HTMLElement>) => {
    if (isMaximized || !latestRef.current.layout.rightPaneVisible) return
    event.preventDefault()
    event.stopPropagation()
    stopDragRef.current?.()

    const startX = event.clientX
    const startWidth = latestRef.current.widthModel === 'outer-total'
      ? (latestRef.current.layout.totalRightWidth || lastExpandedWidthRef.current)
      : (latestRef.current.layout.rightPaneWidth || lastExpandedWidthRef.current)
    // Snapshot the pre-drag expanded width on mousedown so intermediate moves through
    // valid widths (>= minWidth) never overwrite the restore target if this drag collapses.
    const preDragExpandedWidth = Math.max(latestRef.current.rightPaneMinWidth, startWidth)
    lastExpandedWidthRef.current = preDragExpandedWidth
    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    setIsResizing('right-pane')
    let pendingCollapse: { preservableWidth: number } | null = null
    let lastSettledNextWidth = startWidth
    let hasMoved = false

    const cleanup = () => {
      document.removeEventListener('mousemove', handleMouseMove, true)
      document.removeEventListener('mouseup', handleMouseUp, true)
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousUserSelect
      setIsResizing(null)
      setPreviewCollapse(false)
      if (stopDragRef.current === cleanup) stopDragRef.current = null
    }

    const handleMouseMove = (moveEvent: MouseEvent) => {
      moveEvent.preventDefault()
      hasMoved = true
      const current = latestRef.current
      const isOuterTotal = current.widthModel === 'outer-total'
      const directoryReserve = !isOuterTotal && current.layout.directoryVisible
        ? current.layout.directoryWidth
        : 0
      const maxAvailable = Math.min(
        current.rightPaneMaxWidth,
        Math.max(
          current.rightPaneMinWidth,
          current.layout.mainAreaWidth - current.chatMinWidth - current.panelGap - directoryReserve,
        ),
      )

      const result = resolveRightWorkspaceDragResize({
        startWidth,
        dragDeltaX: startX - moveEvent.clientX,
        minWidth: current.rightPaneMinWidth,
        maxWidth: maxAvailable,
        collapseOvershoot: current.collapseOvershoot,
        lastExpandedWidth: preDragExpandedWidth,
      })

      setPreviewCollapse(result.previewCollapse)
      pendingCollapse = result.previewCollapse
        ? { preservableWidth: result.preservableWidth }
        : null
      if (result.shouldCollapse) {
        lastExpandedWidthRef.current = result.preservableWidth
        cleanup()
        void collapseRightPaneWithGuard()
        return
      }

      lastSettledNextWidth = result.nextWidth
      setRightPaneDesiredWidthState(result.nextWidth)
    }

    const handleMouseUp = () => {
      const collapseToCommit = pendingCollapse
      cleanup()
      if (collapseToCommit) {
        lastExpandedWidthRef.current = collapseToCommit.preservableWidth
        void collapseRightPaneWithGuard()
        return
      }
      if (hasMoved) {
        lastExpandedWidthRef.current = Math.max(latestRef.current.rightPaneMinWidth, lastSettledNextWidth)
      }
    }

    stopDragRef.current = cleanup
    document.addEventListener('mousemove', handleMouseMove, true)
    document.addEventListener('mouseup', handleMouseUp, true)
  }, [collapseRightPaneWithGuard, isMaximized])

  const beginDirectoryResize = React.useCallback((event: React.MouseEvent<HTMLElement>) => {
    event.preventDefault()
    event.stopPropagation()
    stopDragRef.current?.()

    const startX = event.clientX
    const startWidth = latestRef.current.layout.directoryWidth || directoryDesiredWidth
    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    setIsResizing('directory')

    const cleanup = () => {
      document.removeEventListener('mousemove', handleMouseMove, true)
      document.removeEventListener('mouseup', handleMouseUp, true)
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousUserSelect
      setIsResizing(null)
      if (stopDragRef.current === cleanup) stopDragRef.current = null
    }

    const handleMouseMove = (moveEvent: MouseEvent) => {
      moveEvent.preventDefault()
      const current = latestRef.current
      // Left-docked directory grows rightward when its right sash moves right.
      const next = Math.min(
        current.directoryMaxWidth,
        Math.max(current.directoryMinWidth, startWidth + (moveEvent.clientX - startX)),
      )
      setDirectoryDesiredWidthState(next)
    }

    const handleMouseUp = () => {
      cleanup()
    }

    stopDragRef.current = cleanup
    document.addEventListener('mousemove', handleMouseMove, true)
    document.addEventListener('mouseup', handleMouseUp, true)
  }, [directoryDesiredWidth])

  return {
    layout,
    userRightPaneVisible,
    setUserRightPaneVisible,
    userDirectoryVisible,
    setUserDirectoryVisible,
    rightPaneDesiredWidth,
    setRightPaneDesiredWidth,
    directoryDesiredWidth,
    setDirectoryDesiredWidth,
    isMaximized,
    enterFullView,
    exitFullView,
    toggleFullView,
    expandRightPane,
    toggleRightPane,
    toggleDirectory,
    isResizing,
    previewCollapse,
    beginRightPaneResize,
    beginDirectoryResize,
  }
}
