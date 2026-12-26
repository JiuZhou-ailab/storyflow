// input: Capability modules (files, browser, diff), shell width, visibility, and collapse/header slots
// output: Unified right-side workbench shell shared across projects and free conversations with a single 38px header bar
// pos: Single structural right-sidebar host replacing parallel project and conversation sidebars

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { AnimatePresence } from 'motion/react'
import { ArrowLeft, PanelRightClose } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Tooltip, TooltipContent, TooltipTrigger } from '@craft-agent/ui/tooltip'
import { HeaderIconButton } from '../ui/HeaderIconButton'
import { ResizableColumn, type ResizableColumnMode, type ResizableColumnProps } from '../app-shell/ResizableColumn'
import type {
  RightWorkspaceCapabilityId,
  RightWorkspaceCapabilityModule,
} from './right-workspace-state'

/**
 * Provides the center slot element inside RightWorkspaceHost's single top bar so
 * encapsulated capability modules (e.g. ConversationFilesPanel) can place their
 * tab strip inline without adding a second horizontal bar.
 */
export const RightWorkspaceHeaderSlotContext = React.createContext<HTMLDivElement | null>(null)

export interface RightWorkspaceHostProps {
  /** Whether the user has expanded the right workspace. */
  visible: boolean
  /**
   * Temporarily hide the dock on non-workspace routes (Skills / Sources / Automations)
   * without discarding open tabs or unmounting keepAlive modules (e.g. #368 browser webviews).
   */
  suspendedByRoute?: boolean
  /** Unified outer width in px. */
  width: number
  /** Disable spring animation while dragging the outer resize sash. */
  isResizing?: boolean
  /** Full-view maximized mode filling main workspace area. */
  maximized?: boolean
  onReturnToChat?: () => void
  previewCollapse?: boolean
  stoplightLeadingInset?: number
  keyboardResize?: ResizableColumnProps['keyboardResize']
  onResizeStart: (mode: ResizableColumnMode, event: React.MouseEvent<HTMLDivElement>) => void
  onClose: () => void
  panelRef?: React.Ref<HTMLDivElement>
  /** Registered top-level capabilities in display order (files / browser / optional diff). */
  capabilities: readonly RightWorkspaceCapabilityModule[]
  activeCapability: RightWorkspaceCapabilityId
  onSelectCapability: (capability: RightWorkspaceCapabilityId) => void
  /**
   * Optional inline header slot rendered directly beside the capability switcher
   * (e.g. active project file tabs). Falls back to RightWorkspaceHeaderSlotContext portal target.
   */
  headerCenterSlot?: React.ReactNode
  /**
   * Reserved right-aligned header slot immediately before the Collapse button.
   * #369 mounts the Maximize / Restore toggle here.
   */
  headerTrailingSlot?: React.ReactNode
}

export function RightWorkspaceHost({
  visible,
  suspendedByRoute = false,
  width,
  isResizing = false,
  maximized = false,
  onReturnToChat,
  previewCollapse = false,
  stoplightLeadingInset,
  onResizeStart,
  keyboardResize,
  onClose,
  panelRef,
  capabilities,
  activeCapability,
  onSelectCapability,
  headerCenterSlot,
  headerTrailingSlot,
}: RightWorkspaceHostProps) {
  const { t } = useTranslation()
  const [headerPortalTarget, setHeaderPortalTarget] = React.useState<HTMLDivElement | null>(null)
  const isShown = visible && !suspendedByRoute
  const hasKeepAliveCapabilities = capabilities.some(capability => capability.keepAlive)

  const header = (
    <header
      data-panel-role="right-workspace-header"
      className="titlebar-drag-region @container relative z-panel flex h-[38px] shrink-0 items-center gap-1.5 border-b border-foreground/[0.06] bg-background px-2"
      style={stoplightLeadingInset ? { paddingLeft: stoplightLeadingInset } : undefined}
    >
      <div className="flex shrink-0 items-center gap-1.5">
        {maximized && onReturnToChat ? (
          <button
            type="button"
            data-testid="right-workspace-return-to-chat"
            onClick={onReturnToChat}
            className="titlebar-no-drag inline-flex h-[26px] shrink-0 items-center gap-1 rounded-[6px] border border-foreground/[0.10] px-2 text-xs font-medium text-foreground/85 transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={2} />
            <span>{t('tabStrip.returnToChat', '返回对话')}</span>
          </button>
        ) : null}
        <div
          role="tablist"
          aria-label={t('rightWorkspace.title', '右侧栏')}
          className="titlebar-no-drag inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-foreground/[0.04] p-0.5"
        >
          {capabilities.map((capability) => {
            const active = capability.id === activeCapability
            const ariaLabel = capability.badge !== undefined
              ? `${capability.label} (${capability.badge})`
              : capability.label
            const button = (
              <button
                key={capability.id}
                type="button"
                role="tab"
                data-capability={capability.id}
                aria-label={ariaLabel}
                aria-selected={active}
                title={capability.disabled && capability.disabledReason ? capability.disabledReason : ariaLabel}
                disabled={capability.disabled}
                onClick={() => {
                  if (!capability.disabled) onSelectCapability(capability.id)
                }}
                className={cn(
                  'inline-flex h-[26px] items-center gap-1 rounded-[6px] px-2 text-xs font-medium transition-colors select-none',
                  'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  active
                    ? 'bg-background text-foreground shadow-minimal'
                    : 'text-muted-foreground hover:text-foreground @max-[580px]:px-1.5',
                  capability.disabled && 'cursor-not-allowed opacity-45 hover:text-muted-foreground',
                )}
              >
                <span className="shrink-0">{capability.icon}</span>
                <span className={cn('truncate', !active && '@max-[580px]:hidden')}>{capability.label}</span>
                {capability.badge !== undefined ? (
                  <span className="rounded bg-foreground/[0.08] px-1 py-0.2 text-[10px] font-mono leading-4 text-foreground/80">
                    {capability.badge}
                  </span>
                ) : null}
              </button>
            )

            if (!capability.disabled || !capability.disabledReason) return button
            return (
              <Tooltip key={capability.id}>
                <TooltipTrigger asChild>
                  <span className="inline-flex">{button}</span>
                </TooltipTrigger>
                <TooltipContent side="bottom">{capability.disabledReason}</TooltipContent>
              </Tooltip>
            )
          })}
        </div>
      </div>

      <div
        ref={setHeaderPortalTarget}
        className="flex h-full min-w-0 flex-1 items-stretch"
      >
        {headerCenterSlot}
      </div>

      <div className="titlebar-no-drag flex shrink-0 items-center gap-0.5">
        {headerTrailingSlot}
        <HeaderIconButton
          icon={<PanelRightClose className="h-4 w-4" strokeWidth={1.7} />}
          tooltip={t('rightWorkspace.collapse', '收起右侧栏')}
          data-testid="collapse-right-workspace"
          aria-label={t('rightWorkspace.collapse', '收起右侧栏')}
          aria-expanded={isShown}
          onClick={onClose}
          className="h-[26px] w-[26px] rounded-lg"
        />
      </div>
    </header>
  )

  // Keep hidden guests out of layout and focus order. Unlike display:none,
  // visibility lets a guest briefly paint its fixed surface for a background screenshot.
  // Keep the capability instance mounted offscreen without claiming the viewport.
  // Browser guests can still temporarily paint their own capture surface above it.
  const hiddenKeepAlive = 'invisible pointer-events-none absolute left-[-10000px] top-0 h-px w-px overflow-visible'

  const collapseHint = previewCollapse ? (
    <div
      data-testid="right-workspace-collapse-hint"
      className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 whitespace-nowrap rounded-md border border-border bg-popover px-2 py-1 text-[11px] font-medium text-foreground shadow-xs"
    >
      {t('tabStrip.releaseToCollapse', '松手收起右侧栏')}
    </div>
  ) : null

  const body = (
    <RightWorkspaceHeaderSlotContext.Provider value={isShown ? headerPortalTarget : null}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {capabilities.map((capability) => {
          const isActive = capability.id === activeCapability
          const panelVisible = isActive && isShown
          // Non-keepAlive capabilities only mount while the shell is open.
          // Keep 'files' mounted (via CSS hidden) while open so switching to diff/browser retains editor buffers.
          if (!isShown && !capability.keepAlive) return null
          if (capability.disabled && !capability.keepAlive) return null

          const shouldStayMountedWhenInactive = capability.id === 'files' || capability.keepAlive
          if (!isActive && !shouldStayMountedWhenInactive) return null

          return (
            <div
              key={capability.id}
              data-capability-panel={capability.id}
              aria-hidden={!panelVisible}
              className={panelVisible
                ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
                : capability.keepAlive ? hiddenKeepAlive : 'hidden'}
            >
              {capability.render({ visible: panelVisible })}
            </div>
          )
        })}
      </div>
    </RightWorkspaceHeaderSlotContext.Provider>
  )

  // When a capability requires keepAlive (e.g. #368 <webview>), keep the container hierarchy
  // identical while toggled/suspended so keepAlive children never remount across visibility changes.
  if (hasKeepAliveCapabilities) {
    return (
      <div
        aria-hidden={!isShown}
        data-maximized={maximized ? 'true' : 'false'}
        className={isShown ? cn('flex h-full shrink-0', maximized && 'flex-1 min-w-0') : hiddenKeepAlive}
      >
        <ResizableColumn
          mode="document-dock"
          role={isShown ? 'document' : 'document-hidden'}
          sashLabel={t('rightWorkspace.title', '右侧栏')}
          onResizeStart={onResizeStart}
          keyboardResize={keyboardResize}
          resizable={isShown && !maximized}
          previewCollapse={previewCollapse}
          collapseHint={collapseHint}
          width={width}
          panelRef={panelRef}
          disableAnimation={isResizing || !isShown || maximized}
        >
          <div className="flex h-full min-h-0 flex-col bg-background">
            <div aria-hidden={!isShown} className={isShown ? 'shrink-0' : 'hidden'}>
              {header}
            </div>
            {body}
          </div>
        </ResizableColumn>
      </div>
    )
  }

  return (
    <AnimatePresence initial={false}>
      {isShown ? (
        <ResizableColumn
          key="unified-right-workspace"
          mode="document-dock"
          role="document"
          sashLabel={t('rightWorkspace.title', '右侧栏')}
          onResizeStart={onResizeStart}
          keyboardResize={keyboardResize}
          resizable={!maximized}
          previewCollapse={previewCollapse}
          collapseHint={collapseHint}
          width={width}
          panelRef={panelRef}
          disableAnimation={isResizing || maximized}
        >
          <div className="flex h-full min-h-0 flex-col bg-background" data-maximized={maximized ? 'true' : 'false'}>
            {header}
            {body}
          </div>
        </ResizableColumn>
      ) : null}
    </AnimatePresence>
  )
}
