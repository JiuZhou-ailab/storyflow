// input: Tab items, active id, dirty state, close/reorder/reveal/maximize callbacks, and trailing controls
// output: Shared desktop tab strip with overflow search, sticky active tab, dirty dot, drag reorder, context menu, middle-click, and Cmd/Ctrl+W priority
// pos: Canonical reusable tab strip for writing documents, conversation files, and right-workspace browser modules

import * as React from 'react'
import { ArrowLeft, FileText, Maximize2, Minimize2, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { getFileManagerName } from '@/lib/platform'
import { registerRightWorkspaceTabCloser } from '@/lib/right-workspace-tab-close'
import {
  ContextMenu,
  ContextMenuTrigger,
  StyledContextMenuContent,
  StyledContextMenuItem,
  StyledContextMenuSeparator,
} from '@/components/ui/styled-context-menu'
import { HeaderIconButton } from '@/components/ui/HeaderIconButton'
import { TabOverflowSearchPopover } from './TabOverflowSearchPopover'
import {
  computeScrollLeftForActiveTab,
  getCloseOtherTabIds,
  orderTabItems,
  reorderTabItems,
  shouldShowTabOverflow,
  syncTabIdsOrder,
  type WorkspaceTabItem,
} from './tab-strip-model'

export interface WorkspaceTabStripProps {
  items: readonly WorkspaceTabItem[]
  activeId: string | null
  ariaLabel: string
  panelRole?: string
  dirtyIds?: ReadonlySet<string>
  onActivate: (item: WorkspaceTabItem) => void
  onClose: (id: string) => void | Promise<void>
  onReorder?: (nextIds: string[]) => void
  onCloseOthers?: (keepId: string) => void | Promise<void>
  onCloseAll?: () => void | Promise<void>
  onRevealItem?: (item: WorkspaceTabItem) => void
  /** Leading slot aligned with #372 Left-Directory toggle before the tab list. */
  leadingActions?: React.ReactNode
  createAction?: React.ReactNode
  trailingActions?: React.ReactNode
  maximized?: boolean
  onToggleMaximize?: () => void
  onReturnToChat?: () => void
  visible?: boolean
  enableCloseShortcut?: boolean
  /** Render flush inside RightWorkspaceHost's shared single top bar (no duplicate height/bottom border). */
  embedded?: boolean
  forceOverflowMenu?: boolean
  className?: string
}

function waitForCommitTick(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve()
  return new Promise((resolve) => {
    window.setTimeout(() => {
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => resolve())
      } else {
        resolve()
      }
    }, 0)
  })
}

export function WorkspaceTabStrip({
  items,
  activeId,
  ariaLabel,
  panelRole = 'writing-file-tabs',
  dirtyIds,
  onActivate,
  onClose,
  onReorder,
  onCloseOthers,
  onCloseAll,
  onRevealItem,
  leadingActions,
  createAction,
  trailingActions,
  maximized = false,
  onToggleMaximize,
  onReturnToChat,
  visible = true,
  enableCloseShortcut = true,
  embedded = false,
  forceOverflowMenu,
  className,
}: WorkspaceTabStripProps) {
  const { t } = useTranslation()
  const stripId = React.useId()
  const stripRef = React.useRef<HTMLDivElement>(null)
  const tablistRef = React.useRef<HTMLDivElement>(null)
  const overflowSlotRef = React.useRef<HTMLDivElement>(null)
  const tabNodeRefs = React.useRef<Map<string, HTMLDivElement>>(new Map())

  const incomingIds = React.useMemo(() => items.map((item) => item.id), [items])
  const [uncontrolledOrder, setUncontrolledOrder] = React.useState<string[]>(() => incomingIds)

  React.useEffect(() => {
    if (onReorder) return
    setUncontrolledOrder((previous) => syncTabIdsOrder(incomingIds, previous))
  }, [incomingIds, onReorder])

  const orderedItems = React.useMemo(
    () => (onReorder ? [...items] : orderTabItems(items, uncontrolledOrder)),
    [items, onReorder, uncontrolledOrder],
  )
  const orderedIds = React.useMemo(
    () => orderedItems.map((item) => item.id),
    [orderedItems],
  )

  const [measuredOverflowing, setMeasuredOverflowing] = React.useState(false)
  const isOverflowing = forceOverflowMenu ?? measuredOverflowing

  const [draggingId, setDraggingId] = React.useState<string | null>(null)
  const [dropTarget, setDropTarget] = React.useState<{ id: string; position: 'before' | 'after' } | null>(null)

  const measureOverflow = React.useCallback(() => {
    const list = tablistRef.current
    if (!list) return
    let contentWidth = 0
    for (const id of orderedIds) {
      const node = tabNodeRefs.current.get(id)
      if (!node) continue
      const rectWidth = node.getBoundingClientRect().width
      contentWidth += rectWidth > 0 ? rectWidth : node.offsetWidth
    }
    const triggerWidth = overflowSlotRef.current
      ? (overflowSlotRef.current.getBoundingClientRect().width || overflowSlotRef.current.offsetWidth)
      : undefined
    setMeasuredOverflowing((previous) => shouldShowTabOverflow({
      scrollWidth: list.scrollWidth,
      clientWidth: list.clientWidth,
      contentWidth: contentWidth > 0 ? contentWidth : undefined,
      triggerWidth: triggerWidth && triggerWidth > 0 ? triggerWidth : undefined,
      tabCount: orderedItems.length,
      currentlyOverflowing: previous,
    }))
  }, [orderedIds, orderedItems.length])

  React.useLayoutEffect(() => {
    measureOverflow()
    const list = tablistRef.current
    if (!list || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => measureOverflow())
    observer.observe(list)
    return () => observer.disconnect()
  }, [measureOverflow, visible])

  React.useLayoutEffect(() => {
    if (!activeId) return
    const list = tablistRef.current
    const activeNode = tabNodeRefs.current.get(activeId)
    if (!list || !activeNode) return

    const nextScrollLeft = computeScrollLeftForActiveTab({
      tabLeft: activeNode.offsetLeft,
      tabWidth: activeNode.offsetWidth,
      scrollLeft: list.scrollLeft,
      clientWidth: list.clientWidth,
    })
    if (nextScrollLeft !== null && Math.abs(list.scrollLeft - nextScrollLeft) > 1) {
      list.scrollLeft = nextScrollLeft
    }
  }, [activeId, orderedItems])

  // Prune stale refs when tabs close so long-session tab switches retain zero closed DOM handles.
  React.useEffect(() => {
    const valid = new Set(orderedIds)
    for (const key of tabNodeRefs.current.keys()) {
      if (!valid.has(key)) tabNodeRefs.current.delete(key)
    }
  }, [orderedIds])

  const latestRef = React.useRef({
    activeId,
    orderedItems,
    orderedIds,
    onActivate,
    onClose,
    onCloseOthers,
    onCloseAll,
    visible,
  })
  latestRef.current = {
    activeId,
    orderedItems,
    orderedIds,
    onActivate,
    onClose,
    onCloseOthers,
    onCloseAll,
    visible,
  }

  React.useEffect(() => {
    if (!enableCloseShortcut || !visible || !activeId) return
    return registerRightWorkspaceTabCloser(stripId, {
      isAvailable: () => {
        const current = latestRef.current
        if (!current.visible || !current.activeId) return false
        const element = stripRef.current
        if (!element) return true
        if (element.closest('[aria-hidden="true"]')) return false
        return element.getClientRects().length > 0
      },
      closeActiveTab: async () => {
        const current = latestRef.current
        if (!current.activeId) return false
        await current.onClose(current.activeId)
        return true
      },
    })
  }, [activeId, enableCloseShortcut, stripId, visible])

  const handleCloseOthers = React.useCallback(async (keepItem: WorkspaceTabItem) => {
    if (latestRef.current.onCloseOthers) {
      await latestRef.current.onCloseOthers(keepItem.id)
      return
    }

    const others = getCloseOtherTabIds(latestRef.current.orderedIds, keepItem.id)
    if (others.length === 0) return

    // Activate target first so callers closing non-active tabs via functional updates
    // do not clobber concurrent closes with a stale active-tab closure.
    if (latestRef.current.activeId !== keepItem.id) {
      latestRef.current.onActivate(keepItem)
      await waitForCommitTick()
    }
    for (const otherId of others) {
      await latestRef.current.onClose(otherId)
      await waitForCommitTick()
    }
  }, [])

  const handleCloseAll = React.useCallback(async () => {
    if (latestRef.current.onCloseAll) {
      await latestRef.current.onCloseAll()
      return
    }

    const currentActiveId = latestRef.current.activeId
    const inactiveIds = latestRef.current.orderedIds.filter((id) => id !== currentActiveId)
    for (const id of inactiveIds) {
      await latestRef.current.onClose(id)
      await waitForCommitTick()
    }
    if (currentActiveId) {
      await waitForCommitTick()
      await latestRef.current.onClose(currentActiveId)
    }
  }, [])

  const applyReorder = React.useCallback((sourceId: string, targetId: string, position: 'before' | 'after') => {
    const nextIds = reorderTabItems(latestRef.current.orderedIds, sourceId, targetId, position)
    if (onReorder) {
      onReorder(nextIds)
    } else {
      setUncontrolledOrder(nextIds)
    }
  }, [onReorder])

  const handleWheel = React.useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    const list = tablistRef.current
    if (!list || list.scrollWidth <= list.clientWidth) return
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY !== 0) {
      list.scrollLeft += event.deltaY
    }
  }, [])

  const fileManagerLabel = React.useMemo(
    () => t('chat.showInFileManager', { fileManager: getFileManagerName() }),
    [t],
  )

  return (
    <div
      ref={stripRef}
      data-panel-role={panelRole}
      className={cn(
        'relative flex min-w-0 items-stretch',
        // Growing is for the row it is embedded in. On its own it heads a column, where growing would stretch its height.
        embedded
          ? 'h-full flex-1 bg-transparent'
          : 'titlebar-drag-region z-panel h-[38px] shrink-0 border-b border-foreground/[0.10] bg-background',
        className,
      )}
    >
      {maximized && (onReturnToChat || onToggleMaximize) ? (
        <button
          type="button"
          data-testid="right-workspace-return-to-chat"
          onClick={onReturnToChat ?? onToggleMaximize}
          className="titlebar-no-drag inline-flex shrink-0 items-center gap-1.5 border-r border-foreground/[0.10] px-3 text-xs font-medium text-foreground/85 transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ArrowLeft className="h-3.5 w-3.5" strokeWidth={2} />
          <span>{t('tabStrip.returnToChat', 'Return to chat')}</span>
        </button>
      ) : null}

      {leadingActions ? (
        <div className="titlebar-no-drag flex shrink-0 items-center gap-1 border-r border-foreground/[0.08] px-2 [&_.header-icon-btn]:text-foreground/75 [&_.header-icon-btn:hover]:text-foreground [&_.header-icon-btn[data-state=open]]:text-foreground [&_.header-icon-btn[data-state=open]]:bg-foreground/[0.08] [&_.header-icon-btn_svg]:stroke-2">
          {leadingActions}
        </div>
      ) : null}

      <div className="flex min-w-0 flex-1 items-stretch">
        <div
          ref={tablistRef}
          role="tablist"
          aria-label={ariaLabel}
          onWheel={handleWheel}
          className="flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
        {orderedItems.map((item) => {
          const active = item.id === activeId
          const isDirty = Boolean(item.dirty || dirtyIds?.has(item.id))
          const isDragging = draggingId === item.id
          const dropPosition = dropTarget?.id === item.id ? dropTarget.position : null
          const canReveal = Boolean(onRevealItem && item.revealPath)

          return (
            <ContextMenu key={item.id}>
              <ContextMenuTrigger asChild>
                <div
                  ref={(node) => {
                    if (node) tabNodeRefs.current.set(item.id, node)
                    else tabNodeRefs.current.delete(item.id)
                  }}
                  data-tab-id={item.id}
                  data-dirty={isDirty ? 'true' : 'false'}
                  data-drop-position={dropPosition ?? undefined}
                  draggable
                  onMouseDown={(event) => {
                    if (event.button === 1) event.preventDefault()
                  }}
                  onAuxClick={(event) => {
                    if (event.button !== 1) return
                    event.preventDefault()
                    event.stopPropagation()
                    void onClose(item.id)
                  }}
                  onDragStart={(event) => {
                    if (event.target instanceof Element && event.target.closest('button[data-tab-close="true"]')) {
                      event.preventDefault()
                      return
                    }
                    event.dataTransfer.effectAllowed = 'move'
                    event.dataTransfer.setData('text/plain', item.id)
                    setDraggingId(item.id)
                  }}
                  onDragOver={(event) => {
                    if (!draggingId || draggingId === item.id) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'move'
                    const rect = event.currentTarget.getBoundingClientRect()
                    const position = event.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
                    setDropTarget((prev) => (
                      prev?.id === item.id && prev.position === position
                        ? prev
                        : { id: item.id, position }
                    ))
                  }}
                  onDragLeave={(event) => {
                    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
                    setDropTarget((prev) => (prev?.id === item.id ? null : prev))
                  }}
                  onDrop={(event) => {
                    event.preventDefault()
                    const sourceId = draggingId || event.dataTransfer.getData('text/plain')
                    const rect = event.currentTarget.getBoundingClientRect()
                    const position = event.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
                    setDropTarget(null)
                    setDraggingId(null)
                    if (sourceId && sourceId !== item.id) {
                      applyReorder(sourceId, item.id, position)
                    }
                  }}
                  onDragEnd={() => {
                    setDraggingId(null)
                    setDropTarget(null)
                  }}
                  className={cn(
                    'titlebar-no-drag group relative flex min-w-[88px] max-w-[180px] shrink-0 items-center border-r border-foreground/[0.08] bg-background text-xs transition-opacity',
                    embedded && 'first:border-l first:border-l-foreground/[0.08]',
                    active
                      ? 'sticky left-0 right-0 z-10 -ml-px border-l border-foreground/[0.08] first:ml-0 font-medium text-foreground'
                      : 'text-foreground/80 hover:text-foreground',
                    isDragging && 'opacity-50',
                  )}
                >
                  {active ? (
                    <span aria-hidden="true" className="pointer-events-none absolute inset-0 bg-foreground/[0.07]" />
                  ) : (
                    <span aria-hidden="true" className="pointer-events-none absolute inset-0 bg-transparent transition-colors group-hover:bg-foreground/[0.04]" />
                  )}
                  {dropPosition === 'before' ? (
                    <span aria-hidden="true" className="pointer-events-none absolute inset-y-1 left-0 z-20 w-0.5 rounded-full bg-accent" />
                  ) : null}
                  {dropPosition === 'after' ? (
                    <span aria-hidden="true" className="pointer-events-none absolute inset-y-1 right-0 z-20 w-0.5 rounded-full bg-accent" />
                  ) : null}

                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    title={item.tooltip ?? item.title}
                    onClick={() => onActivate(item)}
                    className="relative z-[1] flex h-full min-w-0 flex-1 items-center gap-1.5 pl-3 pr-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <FileText className="h-3.5 w-3.5 shrink-0 opacity-85" strokeWidth={1.8} />
                    <span className="truncate">{item.title}</span>
                    {isDirty ? (
                      <span
                        data-testid="tab-dirty-dot"
                        aria-label={t('common.unsavedChanges')}
                        title={t('common.unsavedChanges')}
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-info"
                      />
                    ) : null}
                  </button>
                  <button
                    type="button"
                    data-tab-close="true"
                    aria-label={`${t('common.close', '关闭')} ${item.title}`}
                    onClick={(event) => {
                      event.stopPropagation()
                      void onClose(item.id)
                    }}
                    className="relative z-[1] mr-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-foreground/65 opacity-0 transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring group-hover:opacity-100 data-[active=true]:opacity-100"
                    data-active={active}
                  >
                    <X className="h-3 w-3" strokeWidth={1.8} />
                  </button>
                  {active ? <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-px bg-foreground/50" /> : null}
                </div>
              </ContextMenuTrigger>

              <StyledContextMenuContent>
                <StyledContextMenuItem onSelect={() => { void onClose(item.id) }}>
                  {t('common.close')}
                </StyledContextMenuItem>
                <StyledContextMenuItem
                  disabled={orderedItems.length <= 1}
                  onSelect={() => { void handleCloseOthers(item) }}
                >
                  {t('tabStrip.closeOthers')}
                </StyledContextMenuItem>
                <StyledContextMenuItem onSelect={() => { void handleCloseAll() }}>
                  {t('tabStrip.closeAll')}
                </StyledContextMenuItem>
                {canReveal ? (
                  <>
                    <StyledContextMenuSeparator />
                    <StyledContextMenuItem onSelect={() => onRevealItem?.(item)}>
                      {fileManagerLabel}
                    </StyledContextMenuItem>
                  </>
                ) : null}
              </StyledContextMenuContent>
            </ContextMenu>
          )
        })}
        </div>

        {isOverflowing ? (
          <div ref={overflowSlotRef} className="titlebar-no-drag flex shrink-0 items-stretch">
            <TabOverflowSearchPopover
              items={orderedItems}
              activeId={activeId}
              dirtyIds={dirtyIds}
              onActivate={onActivate}
              onClose={onClose}
            />
          </div>
        ) : null}

        {createAction}
      </div>

      {(trailingActions || onToggleMaximize) ? (
        <div className={cn(
          'titlebar-no-drag flex shrink-0 items-center gap-0.5 [&_.header-icon-btn]:text-foreground/75 [&_.header-icon-btn:hover]:text-foreground [&_.header-icon-btn[data-state=open]]:text-foreground [&_.header-icon-btn[data-state=open]]:bg-foreground/[0.08] [&_.header-icon-btn_svg]:stroke-2',
          embedded ? 'pl-1' : 'px-1.5',
        )}>
          {trailingActions}
          {onToggleMaximize ? (
            <HeaderIconButton
              data-testid="right-workspace-maximize-toggle"
              icon={maximized ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              tooltip={maximized ? t('tabStrip.restore', 'Restore split view') : t('tabStrip.maximize', 'Expand to fill main area')}
              aria-label={maximized ? t('tabStrip.restore', 'Restore split view') : t('tabStrip.maximize', 'Expand to fill main area')}
              aria-pressed={maximized}
              onClick={onToggleMaximize}
              className="h-[26px] w-[26px] rounded-lg"
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
