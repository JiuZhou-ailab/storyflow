// input: Optional file-tab header, document surface, optional right directory, and narrow non-modal drawer controls
// output: Shared workspace layout with primary content adjacent to chat and directory docked or sliding from the right edge
// pos: Layout boundary reused by project workspaces and conversation file previews

import type * as React from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { ResizableColumn, type ResizableColumnMode } from '../app-shell/ResizableColumn'
import { PANEL_SPRING } from '../app-shell/panel-constants'
import type { WorkspaceDirectoryMode } from '../right-sidebar/right-workspace-state'

interface Props {
  header?: React.ReactNode
  children: React.ReactNode
  directory?: React.ReactNode
  directoryMode?: WorkspaceDirectoryMode
  directoryWidth: number
  overlayWidth?: number
  directoryLabel: string
  onDirectoryResize?: (mode: ResizableColumnMode, event: React.MouseEvent<HTMLDivElement>) => void
  onDismissDirectoryOverlay?: () => void
  resizingDirectory?: boolean
  compact?: boolean
}

export function WorkspaceDockLayout({
  header,
  children,
  directory,
  directoryMode,
  directoryWidth,
  overlayWidth,
  directoryLabel,
  onDirectoryResize,
  onDismissDirectoryOverlay,
  resizingDirectory,
  compact,
}: Props) {
  const shouldReduceMotion = useReducedMotion()
  const effectiveMode: WorkspaceDirectoryMode = directory
    ? (directoryMode ?? 'docked')
    : 'hidden'

  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-col"
      onKeyDown={effectiveMode === 'overlay' && onDismissDirectoryOverlay
        ? (event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              onDismissDirectoryOverlay()
            }
          }
        : undefined}
    >
      {header}
      <div className={`relative flex min-h-0 flex-1 ${compact ? 'flex-col' : ''}`}>
        <div className="min-h-0 min-w-0 flex-1">{children}</div>
        <AnimatePresence initial={false}>
          {directory && effectiveMode !== 'hidden' ? compact ? (
            <div
              key="workspace-directory"
              data-panel-role="directory"
              className="order-first max-h-44 shrink-0 overflow-auto border-b border-foreground/[0.06]"
            >
              {directory}
            </div>
          ) : effectiveMode === 'overlay' ? (
            <motion.div
              key="workspace-directory-overlay"
              data-panel-role="directory"
              data-directory-mode="overlay"
              initial={shouldReduceMotion ? false : { x: 24, opacity: 0 }}
              animate={{ x: 0, opacity: 1 }}
              exit={shouldReduceMotion ? { opacity: 0 } : { x: 24, opacity: 0 }}
              transition={shouldReduceMotion ? { duration: 0 } : PANEL_SPRING}
              className="absolute inset-y-0 right-0 z-panel flex flex-col border-l border-foreground/[0.08] bg-background shadow-modal-small"
              style={{ width: overlayWidth ?? directoryWidth }}
            >
              <div className="min-h-0 flex-1 overflow-auto">{directory}</div>
            </motion.div>
          ) : (
            <ResizableColumn
              key="workspace-directory"
              mode="directory-dock"
              role="directory"
              sashSide="left"
              sashLabel={directoryLabel}
              onResizeStart={onDirectoryResize ?? (() => {})}
              resizable={!!onDirectoryResize}
              width={directoryWidth}
              disableAnimation={resizingDirectory}
            >
              {directory}
            </ResizableColumn>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  )
}
