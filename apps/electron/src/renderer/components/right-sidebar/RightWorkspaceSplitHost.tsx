// input: Chat area slot, right-workspace header/content/directory slots, and layout options
// output: Complete responsive split/full-view host with drag-to-collapse, yield chain, and return-to-chat affordance
// pos: Standalone composable host ready for #367 RightWorkspaceHost integration and real Electron E2E validation

import * as React from 'react'
import { ArrowLeft, PanelRightOpen } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { HeaderIconButton } from '@/components/ui/HeaderIconButton'
import { useRightWorkspaceLayout, type UseRightWorkspaceLayoutOptions, type UseRightWorkspaceLayoutReturn } from './useRightWorkspaceLayout'
import { RIGHT_WORKSPACE_CHAT_MIN_WIDTH } from './right-workspace-layout-policy'
import {
  PANEL_SASH_HIT_WIDTH,
  PANEL_SASH_LINE_WIDTH,
} from '../app-shell/panel-constants'

export interface RightWorkspaceHostRenderContext extends UseRightWorkspaceLayoutReturn {}

export interface RightWorkspaceSplitHostProps extends Omit<UseRightWorkspaceLayoutOptions, 'shellWidth'> {
  /** Optional explicit width override; when omitted, ResizeObserver tracks the host element width. */
  shellWidth?: number
  chatSlot: React.ReactNode
  rightHeader?: React.ReactNode | ((ctx: RightWorkspaceHostRenderContext) => React.ReactNode)
  rightContent: React.ReactNode | ((ctx: RightWorkspaceHostRenderContext) => React.ReactNode)
  directoryContent?: React.ReactNode | ((ctx: RightWorkspaceHostRenderContext) => React.ReactNode)
  /** Keep chat subtree mounted (hidden via CSS) while maximized so chat scroll/drafts survive round-trips. */
  keepChatMountedWhenMaximized?: boolean
  /** Keep right pane subtree mounted across collapses/yields so embedded keepAlive/editor state survives. */
  keepRightPaneMounted?: boolean
  /** Show a floating expand button when the right pane is collapsed. */
  showCollapsedRestoreButton?: boolean
  className?: string
}

export function RightWorkspaceSplitHost({
  shellWidth: explicitShellWidth,
  chatSlot,
  rightHeader,
  rightContent,
  directoryContent,
  keepChatMountedWhenMaximized = true,
  keepRightPaneMounted = true,
  showCollapsedRestoreButton = true,
  className,
  ...layoutOptions
}: RightWorkspaceSplitHostProps) {
  const { t } = useTranslation()
  const hostRef = React.useRef<HTMLDivElement>(null)
  const [measuredWidth, setMeasuredWidth] = React.useState<number>(explicitShellWidth ?? 1200)

  React.useLayoutEffect(() => {
    if (explicitShellWidth !== undefined) return
    const element = hostRef.current
    if (!element) return
    const measure = () => {
      const next = Math.round(element.getBoundingClientRect().width)
      if (next > 0) setMeasuredWidth(next)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [explicitShellWidth])

  const effectiveWidth = explicitShellWidth ?? measuredWidth
  const controller = useRightWorkspaceLayout({
    ...layoutOptions,
    shellWidth: effectiveWidth,
  })
  const {
    layout,
    userRightPaneVisible,
    isMaximized,
    exitFullView,
    expandRightPane,
    isResizing,
    previewCollapse,
    beginRightPaneResize,
    beginDirectoryResize,
  } = controller

  const resolvedHeader = typeof rightHeader === 'function' ? rightHeader(controller) : rightHeader
  const resolvedRightContent = typeof rightContent === 'function' ? rightContent(controller) : rightContent
  const resolvedDirectory = typeof directoryContent === 'function' ? directoryContent(controller) : directoryContent
  const shouldRenderRightPane = layout.rightPaneVisible || keepRightPaneMounted

  return (
    <div
      ref={hostRef}
      data-testid="right-workspace-split-host"
      data-yield-stage={layout.yieldStage}
      data-maximized={isMaximized ? 'true' : 'false'}
      data-right-visible={layout.rightPaneVisible ? 'true' : 'false'}
      data-user-right-visible={userRightPaneVisible ? 'true' : 'false'}
      data-directory-visible={layout.directoryVisible ? 'true' : 'false'}
      className={cn('relative flex h-full w-full min-w-0 overflow-hidden bg-background', className)}
    >
      {(layout.chatVisible || keepChatMountedWhenMaximized) ? (
        <div
          data-testid="right-workspace-chat-pane"
          aria-hidden={!layout.chatVisible}
          className={cn(
            'relative flex h-full min-w-0 flex-1 flex-col',
            !layout.chatVisible && 'hidden',
          )}
          style={layout.chatVisible && layout.rightPaneVisible ? { minWidth: layoutOptions.chatMinWidth ?? RIGHT_WORKSPACE_CHAT_MIN_WIDTH } : undefined}
        >
          {!layout.rightPaneVisible && showCollapsedRestoreButton ? (
            <div className="absolute right-2.5 top-2 z-20">
              <HeaderIconButton
                data-testid="right-workspace-expand-button"
                icon={<PanelRightOpen className="h-4 w-4" strokeWidth={1.7} />}
                tooltip={t('tabStrip.expandPanel', 'Expand right panel')}
                aria-label={t('tabStrip.expandPanel', 'Expand right panel')}
                onClick={expandRightPane}
                className="h-[26px] w-[26px] rounded-lg"
              />
            </div>
          ) : null}
          {chatSlot}
        </div>
      ) : null}

      {shouldRenderRightPane ? (
        <section
          data-testid="right-workspace-pane"
          aria-label={t('writing.workspace')}
          aria-hidden={!layout.rightPaneVisible}
          className={cn(
            'relative flex h-full min-w-0 shrink-0 flex-col border-l border-foreground/[0.08] bg-background',
            isMaximized && 'flex-1 border-l-0',
            !layout.rightPaneVisible && 'hidden',
          )}
          style={!layout.rightPaneVisible ? { width: 0 } : isMaximized ? undefined : { width: layout.totalRightWidth }}
        >
          {!isMaximized && layout.rightPaneVisible ? (
            <div
              data-testid="right-workspace-resize-sash"
              data-preview-collapse={previewCollapse ? 'true' : 'false'}
              role="separator"
              aria-orientation="vertical"
              aria-label={t('writing.workspace')}
              onMouseDown={beginRightPaneResize}
              className="absolute inset-y-0 left-0 z-dropdown cursor-col-resize"
              style={{ width: PANEL_SASH_HIT_WIDTH, transform: 'translateX(-50%)' }}
            >
              <div
                className={cn(
                  'absolute inset-y-0 left-1/2 -translate-x-1/2 transition-colors',
                  previewCollapse
                    ? 'bg-destructive/75'
                    : isResizing === 'right-pane'
                      ? 'bg-foreground/30'
                      : 'bg-transparent hover:bg-foreground/15',
                )}
                style={{ width: previewCollapse ? 2 : PANEL_SASH_LINE_WIDTH }}
              />
              {previewCollapse ? (
                <div
                  data-testid="right-workspace-collapse-hint"
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 whitespace-nowrap rounded-md border border-border bg-popover px-2 py-1 text-[11px] font-medium text-foreground shadow-xs"
                >
                  {t('tabStrip.releaseToCollapse', 'Release to collapse')}
                </div>
              ) : null}
            </div>
          ) : null}

          {resolvedHeader ?? (isMaximized ? (
            <div className="flex h-[42px] shrink-0 items-center border-b border-foreground/[0.10] px-2">
              <button
                type="button"
                data-testid="right-workspace-return-to-chat"
                onClick={exitFullView}
                className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-foreground/85 transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
              >
                <ArrowLeft className="h-3.5 w-3.5" strokeWidth={2} />
                <span>{t('tabStrip.returnToChat', 'Return to chat')}</span>
              </button>
            </div>
          ) : null)}

          <div className="flex min-h-0 flex-1">
            {resolvedDirectory ? (
              <aside
                data-testid="right-workspace-directory-pane"
                aria-hidden={!layout.directoryVisible}
                className={cn(
                  'relative h-full shrink-0 overflow-auto border-r border-foreground/[0.08] bg-background',
                  !layout.directoryVisible && 'hidden',
                )}
                style={layout.directoryVisible ? { width: layout.directoryWidth } : { width: 0 }}
              >
                {resolvedDirectory}
                {layout.directoryVisible ? (
                  <div
                    data-testid="right-workspace-directory-sash"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={t('writing.directory.title')}
                    onMouseDown={beginDirectoryResize}
                    className="absolute inset-y-0 right-0 z-dropdown cursor-col-resize"
                    style={{ width: PANEL_SASH_HIT_WIDTH, transform: 'translateX(50%)' }}
                  />
                ) : null}
              </aside>
            ) : null}

            <div data-testid="right-workspace-body" className="min-h-0 min-w-0 flex-1">
              {resolvedRightContent}
            </div>
          </div>
        </section>
      ) : null}
    </div>
  )
}
