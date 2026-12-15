// input: File-tab header, document surface, optional left directory, and narrow overlay controls
// output: Shared workspace chrome above a left-hand directory and document surface
// pos: Layout boundary reused by project workspaces and conversation file previews

import type * as React from 'react'
import { AnimatePresence } from 'motion/react'
import { ResizableColumn, type ResizableColumnMode } from '../app-shell/ResizableColumn'
import type { WorkspaceDirectoryMode } from '../right-sidebar/right-workspace-state'

interface Props {
  header: React.ReactNode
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
        <AnimatePresence initial={false}>
          {directory && effectiveMode !== 'hidden' ? compact ? (
            <div
              key="workspace-directory"
              data-panel-role="directory"
              className="max-h-44 shrink-0 overflow-auto border-b border-foreground/[0.06]"
            >
              {directory}
            </div>
          ) : effectiveMode === 'overlay' ? (
            <div key="workspace-directory-overlay-root" className="contents">
              {onDismissDirectoryOverlay ? (
                <div
                  aria-hidden="true"
                  onClick={onDismissDirectoryOverlay}
                  className="absolute inset-0 z-[9] bg-background/40"
                />
              ) : null}
              <div
                data-panel-role="directory"
                className="absolute inset-y-0 left-0 z-panel flex flex-col border-r border-foreground/[0.08] bg-background shadow-modal-small"
                style={{ width: overlayWidth ?? directoryWidth }}
              >
                <div className="min-h-0 flex-1 overflow-auto">{directory}</div>
              </div>
            </div>
          ) : (
            <ResizableColumn
              key="workspace-directory"
              mode="directory-dock"
              role="directory"
              sashSide="right"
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
        <div className="min-h-0 min-w-0 flex-1">{children}</div>
      </div>
    </div>
  )
}
