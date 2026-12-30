// input: Ordered session/workspace metadata, project disclosure state, runtime indicators, and row callbacks
// output: Shared rail grid classes, session/project rows with one status slot, retryable list errors, shared context actions, and conversation creation/deletion feedback
// pos: Visual primitives for ActivityRail; owns row grouping, interaction affordances, and context actions

import * as React from 'react'
import type { TFunction } from 'i18next'
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Copy,
  FileArchive,
  Folder,
  FolderOpen,
  Loader2,
  MoreHorizontal,
  MinusCircle,
  Pencil,
  Pin,
  PinOff,
  ShieldAlert,
  SquarePen,
  Trash2,
} from 'lucide-react'
import { useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { getFileManagerName } from '@/lib/platform'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
} from '@/components/ui/styled-dropdown'
import {
  ContextMenu,
  ContextMenuTrigger,
  StyledContextMenuContent,
  StyledContextMenuItem,
  StyledContextMenuSeparator,
} from '@/components/ui/styled-context-menu'
import type { SessionMeta } from '@/atoms/sessions'
import { hasPendingPromptAtomFamily } from '@/atoms/pending-requests'
import { canExportDiagnosticBundle, diagnosticBundleRequestAtom } from '@/atoms/diagnostic-bundle'
import { formatRelativeTimestamp } from '@/lib/display-format'
import { getSessionTitle } from '@/utils/session'
import { deriveSessionRuntimeStatus } from '@craft-agent/shared/statuses/runtime'
import type { Workspace } from '../../../shared/types'
import { partitionSessionMetas } from './activity-rail-session-order'

const PROJECT_SESSION_LIMIT = 5

// Rail grid, shared by navigation, section headers and rows: text and icons start at px-2, labels
// beside an icon and nested titles start at 30px, trailing marks and buttons share one centre line.
export const RAIL_ROW_CLASS = cn(
  'group/rail-row relative flex h-[28px] w-full min-w-0 items-center rounded-[6px]',
  // The transparent border keeps neighbouring highlights apart while rows still touch, so a drag
  // released between two rows lands on a row and not on the group behind them.
  'border-y border-transparent bg-clip-padding',
)
/** The selected row keeps its own, stronger highlight: the hover tone would make it look deselected. */
export const railRowTone = (active = false) => active
  ? 'bg-foreground/[0.07]'
  : 'hover:bg-foreground/[0.045] has-[:focus-visible]:bg-foreground/[0.045] data-[state=open]:bg-foreground/[0.045] has-[[data-state=open]]:bg-foreground/[0.045]'
/** Inset, because the scroll container clips anything drawn outside a row. */
export const RAIL_FOCUS_CLASS = 'outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring'
export const RAIL_MORE_CLASS = cn(
  'flex h-[28px] w-full items-center rounded-[6px] px-2 text-left text-[11px] text-muted-foreground/65 transition-colors hover:bg-foreground/[0.045] hover:text-foreground',
  RAIL_FOCUS_CLASS,
)
export const RAIL_NOTE_CLASS = 'px-2 py-1.5 text-xs text-muted-foreground/60'

// Hover or keyboard focus reveals the actions at the far right, in the same place on every row.
// The label fades under them instead of being re-truncated, so text never moves. Focus uses
// :focus-visible because a mouse click also leaves focus in the row and would keep them on screen.
const ROW_ACTIONS_CLASS = cn(
  'pointer-events-none absolute inset-y-0 right-1 flex items-center gap-0.5 opacity-0',
  'group-hover/rail-row:pointer-events-auto group-hover/rail-row:opacity-100',
  'group-has-[:focus-visible]/rail-row:pointer-events-auto group-has-[:focus-visible]/rail-row:opacity-100',
  'has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100',
)
const ROW_ACTION_BUTTON_CLASS = 'flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50'
const ROW_LABEL_FADE_CLASS = cn(
  'group-hover/rail-row:[mask-image:linear-gradient(to_left,transparent_var(--rail-fade),black_calc(var(--rail-fade)+24px))]',
  'group-has-[:focus-visible]/rail-row:[mask-image:linear-gradient(to_left,transparent_var(--rail-fade),black_calc(var(--rail-fade)+24px))]',
  'group-has-[[data-state=open]]/rail-row:[mask-image:linear-gradient(to_left,transparent_var(--rail-fade),black_calc(var(--rail-fade)+24px))]',
)

/**
 * What the status slot does while the actions are shown.
 * - `yield`: unread. Pointing at the row already is the response to it, so the dot gives up its place.
 * - `stay`: running, waiting for input, failed, unavailable. Still true and still needed to decide
 *   what to do, so the mark moves to the left of the actions and only covers faded label text.
 */
type RailStatusReveal = 'yield' | 'stay'
const ROW_STATUS_REVEAL_CLASS: Record<RailStatusReveal, string> = {
  yield: 'group-hover/rail-row:opacity-0 group-has-[:focus-visible]/rail-row:opacity-0 group-has-[[data-state=open]]/rail-row:opacity-0',
  stay: 'group-hover/rail-row:translate-x-(--rail-status-shift) group-has-[:focus-visible]/rail-row:translate-x-(--rail-status-shift) group-has-[[data-state=open]]/rail-row:translate-x-(--rail-status-shift)',
}

/** Offsets in spacing units: 6 per action, 0.5 between actions, 4 for the status slot, 2 beside it. */
function railRevealOffsets(actionCount: number, status: RailStatusReveal | null): React.CSSProperties {
  const actionsWidth = actionCount * 6.5 - 0.5
  // A status mark has no padding of its own, unlike the buttons, so text stops one unit earlier.
  const fade = status === 'stay' ? actionsWidth - 1 : status === 'yield' ? actionsWidth - 6.5 : actionsWidth - 0.5
  return {
    '--rail-status-shift': `calc(var(--spacing) * ${0.5 - actionsWidth})`,
    '--rail-fade': `calc(var(--spacing) * ${Math.max(0, fade)})`,
  } as React.CSSProperties
}

function RailStatusSlot({ kind, reveal, children }: {
  kind: string
  /** Omitted on rows without actions: nothing competes for the slot there. */
  reveal?: RailStatusReveal
  children: React.ReactNode
}) {
  return (
    <span
      data-rail-status={kind}
      className={cn('flex size-4 shrink-0 items-center justify-center', reveal && ROW_STATUS_REVEAL_CLASS[reveal])}
    >
      {children}
    </span>
  )
}

export async function createConversationWithFeedback(create: () => Promise<void>, t: TFunction): Promise<void> {
  try {
    await create()
  } catch (error) {
    const code = (error as { code?: string } | null)?.code
    toast.error(code === 'SESSION_STORAGE_BUSY'
      ? t('sessions.create.storageBusy')
      : t('sessions.create.failed'), {
      action: { label: t('common.retry'), onClick: () => createConversationWithFeedback(create, t) },
    })
  }
}

export async function deleteConversationWithFeedback(remove: () => void | Promise<void>, t: TFunction): Promise<void> {
  try {
    await remove()
  } catch {
    toast.error(t('sessions.delete.failed'))
  }
}

export interface ActivityRailSessionActions {
  onRename: (sessionId: string, name: string, workspaceId: string) => void | Promise<void>
  onArchive: (sessionId: string, workspaceId: string) => void | Promise<void>
  onDelete: (sessionId: string, workspaceId: string) => void | Promise<void>
  onPin?: (sessionId: string, workspaceId: string) => Promise<boolean>
  onUnpin?: (sessionId: string, workspaceId: string) => Promise<boolean>
}

export interface ActivityRailSessionDragHandlers {
  draggingSessionId: string | null
  onDragStart: (event: React.DragEvent<HTMLElement>, meta: SessionMeta) => void
  onDragEnd: () => void
  onDropOnSession: (event: React.DragEvent<HTMLElement>, target: SessionMeta) => void
  onDropOnGroup: (event: React.DragEvent<HTMLElement>, fixed: boolean) => void
}

export function RecentConversationRow({
  meta,
  workspaceName,
  active,
  disabled,
  onSelect,
  sessionActions,
  onRename,
  nested = false,
  dragHandlers,
}: {
  meta: SessionMeta
  workspaceName?: string
  active: boolean
  disabled: boolean
  onSelect: () => void
  sessionActions?: ActivityRailSessionActions
  onRename: () => void
  nested?: boolean
  dragHandlers?: ActivityRailSessionDragHandlers
}) {
  const { t, i18n } = useTranslation()
  const hasPendingPrompt = useAtomValue(hasPendingPromptAtomFamily(meta.id))
  const exportDiagnosticBundle = useSetAtom(diagnosticBundleRequestAtom)
  const runtimeStatus = deriveSessionRuntimeStatus({
    isProcessing: meta.isProcessing,
    hasPendingPrompt,
    lastMessageRole: meta.lastMessageRole,
  })
  const isRunning = runtimeStatus === 'running'
  const statusKind = runtimeStatus !== 'idle' ? runtimeStatus : meta.hasUnread ? 'unread' : null
  const statusReveal = statusKind === null ? null : statusKind === 'unread' ? 'yield' : 'stay'
  const canTogglePin = Boolean(meta.isPinned ? sessionActions?.onUnpin : sessionActions?.onPin)
  const statusIndicator = isRunning ? (
    <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin text-muted-foreground/75" />
  ) : (
    <span className={cn(
      'size-[6px] rounded-full',
      meta.hasUnread && 'bg-accent',
      runtimeStatus === 'waiting-input' && 'bg-info',
      runtimeStatus === 'error' && 'bg-destructive',
    )} />
  )
  const statusLabel = isRunning
    ? t('rail.running')
    : runtimeStatus === 'waiting-input'
      ? t('rail.pending')
      : runtimeStatus === 'error'
        ? t('common.failed')
        : meta.hasUnread
          ? t('rail.unread')
          : null
  const title = getSessionTitle(meta)
  const updatedAt = formatRelativeTimestamp(meta.lastMessageAt, '', i18n.language)
  // Titles stay left-aligned: only real status occupies the trailing marker slot.
  const row = (
    <div
      data-rail-row
      style={railRevealOffsets(canTogglePin ? 2 : 1, statusReveal)}
      data-workspace-id={meta.workspaceId}
      data-session-id={meta.id}
      data-session-fixed={meta.isPinned ? 'true' : 'false'}
      onDragOver={dragHandlers ? event => event.preventDefault() : undefined}
      onDrop={dragHandlers ? event => dragHandlers.onDropOnSession(event, meta) : undefined}
      className={cn(
        RAIL_ROW_CLASS,
        railRowTone(active),
        active ? 'text-foreground' : 'text-foreground/85',
        dragHandlers?.draggingSessionId === meta.id && 'opacity-45',
      )}
    >
      <button
        type="button"
        data-rail-primary
        aria-label={workspaceName ? `${title} · ${workspaceName}` : title}
        title={[title, updatedAt].filter(Boolean).join('\n')}
        aria-current={active ? 'page' : undefined}
        disabled={disabled}
        draggable={!disabled && Boolean(dragHandlers)}
        data-session-drag-handle={dragHandlers ? 'true' : undefined}
        onDragStart={dragHandlers ? event => dragHandlers.onDragStart(event, meta) : undefined}
        onDragEnd={dragHandlers?.onDragEnd}
        className={cn(
          'flex h-full min-w-0 flex-1 items-center gap-2 rounded-[6px] pr-2 text-left disabled:cursor-default disabled:opacity-60',
          RAIL_FOCUS_CLASS,
          nested ? 'pl-[30px]' : 'pl-2',
        )}
        onClick={onSelect}
      >
        <span className={cn('flex min-w-0 flex-1 items-center gap-1.5', sessionActions && ROW_LABEL_FADE_CLASS)}>
          <span className="min-w-0 flex-1 truncate text-left text-[13px] leading-4">
            {title}
          </span>
          {workspaceName && (
            <span className="max-w-[35%] truncate text-[11px] text-muted-foreground" title={workspaceName}>{workspaceName}</span>
          )}
        </span>
        {statusLabel ? <span className="sr-only">{statusLabel}</span> : null}
        {statusKind && statusReveal ? (
          <RailStatusSlot kind={statusKind} reveal={sessionActions ? statusReveal : undefined}>{statusIndicator}</RailStatusSlot>
        ) : null}
      </button>
      {sessionActions ? (
        <div data-rail-actions className={ROW_ACTIONS_CLASS}>
          {canTogglePin ? (
            <button
              type="button"
              data-session-action="pin"
              title={meta.isPinned ? t('rail.unpin') : t('rail.pin')}
              aria-label={meta.isPinned ? t('rail.unpin') : t('rail.pin')}
              disabled={disabled}
              className={ROW_ACTION_BUTTON_CLASS}
              onClick={() => { void (meta.isPinned ? sessionActions.onUnpin : sessionActions.onPin)?.(meta.id, meta.workspaceId) }}
            >
              {meta.isPinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
            </button>
          ) : null}
          <button
            type="button"
            data-session-action="archive"
            title={t('sessionMenu.archive')}
            aria-label={t('sessionMenu.archive')}
            disabled={disabled}
            className={ROW_ACTION_BUTTON_CLASS}
            onClick={() => sessionActions.onArchive(meta.id, meta.workspaceId)}
          >
            <Archive className="size-3.5" />
          </button>
        </div>
      ) : null}
    </div>
  )

  const handleCopySessionId = React.useCallback(async () => {
    try {
      await navigator.clipboard.writeText(meta.id)
      toast.success(t('toast.copied'))
    } catch {
      toast.error(t('toast.copyFailed'))
    }
  }, [meta.id, t])

  const rowWithActions = sessionActions ? (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <StyledContextMenuContent>
        <StyledContextMenuItem onSelect={onRename}>
          <Pencil className="h-3.5 w-3.5" />
          {t('common.rename')}
        </StyledContextMenuItem>
        <StyledContextMenuItem onSelect={() => { void handleCopySessionId() }}>
          <Copy className="h-3.5 w-3.5" />
          {t('sessionMenu.copyId')}
        </StyledContextMenuItem>
        {canExportDiagnosticBundle() && (
          <StyledContextMenuItem onSelect={() => exportDiagnosticBundle({ sessionId: meta.id })}>
            <FileArchive className="h-3.5 w-3.5" />
            {t('diagnosticBundle.title')}
          </StyledContextMenuItem>
        )}
        {meta.isPinned && sessionActions.onUnpin ? (
          <StyledContextMenuItem onSelect={() => { void sessionActions.onUnpin?.(meta.id, meta.workspaceId) }}>
            <PinOff className="h-3.5 w-3.5" />
            {t('rail.unpin')}
          </StyledContextMenuItem>
        ) : sessionActions.onPin ? (
          <StyledContextMenuItem onSelect={() => { void sessionActions.onPin?.(meta.id, meta.workspaceId) }}>
            <Pin className="h-3.5 w-3.5" />
            {t('rail.pin')}
          </StyledContextMenuItem>
        ) : null}
        <StyledContextMenuItem onSelect={() => sessionActions.onArchive(meta.id, meta.workspaceId)}>
          <Archive className="h-3.5 w-3.5" />
          {t('sessionMenu.archive')}
        </StyledContextMenuItem>
        <StyledContextMenuSeparator />
        <StyledContextMenuItem
          variant="destructive"
          onSelect={() => { void deleteConversationWithFeedback(() => sessionActions.onDelete(meta.id, meta.workspaceId), t) }}
        >
          <Trash2 className="h-3.5 w-3.5" />
          {t('common.delete')}
        </StyledContextMenuItem>
      </StyledContextMenuContent>
    </ContextMenu>
  ) : row

  return rowWithActions
}

export function ActivityRailSessionList({
  sessions,
  activeSessionId,
  disabled,
  onSelectSession,
  sessionActions,
  onRenameSession,
  dragHandlers,
  nested = false,
  regularLimit = PROJECT_SESSION_LIMIT,
  showAll: controlledShowAll,
  onShowAllChange,
  emptyLabel,
}: {
  sessions: SessionMeta[]
  activeSessionId: string | null
  disabled: boolean
  onSelectSession?: (meta: SessionMeta) => void
  sessionActions?: ActivityRailSessionActions
  onRenameSession: (meta: SessionMeta) => void
  dragHandlers?: ActivityRailSessionDragHandlers
  nested?: boolean
  regularLimit?: number
  showAll?: boolean
  onShowAllChange?: (showAll: boolean) => void
  emptyLabel?: string
}) {
  const { t } = useTranslation()
  const [internalShowAll, setInternalShowAll] = React.useState(false)
  const showAll = controlledShowAll ?? internalShowAll
  const setShowAll = onShowAllChange ?? setInternalShowAll
  const { fixed, regular } = partitionSessionMetas(sessions)
  const visibleRegular = showAll ? regular : regular.slice(0, regularLimit)
  const hasMoreRegular = regular.length > regularLimit
  // Keep source geometry stable: inserting group headings during dragstart cancels native drags.
  const showFixedGroup = fixed.length > 0
  const showRegularGroup = regular.length > 0
  const groupLabelClass = nested
    ? 'py-1 pl-[30px] pr-2'
    : 'px-2 py-1'

  const renderSession = (meta: SessionMeta) => (
    <RecentConversationRow
      key={meta.id}
      meta={meta}
      active={activeSessionId === meta.id}
      disabled={disabled}
      onSelect={() => onSelectSession?.(meta)}
      sessionActions={sessionActions}
      onRename={() => onRenameSession(meta)}
      dragHandlers={dragHandlers}
      nested={nested}
    />
  )

  if (sessions.length === 0) {
    return (
      <div className={cn(RAIL_NOTE_CLASS, nested && 'pl-[30px]')}>
        {emptyLabel ?? t('rail.empty')}
      </div>
    )
  }

  return (
    <>
      {showFixedGroup ? (
        <div
          data-session-group="fixed"
          onDragOver={dragHandlers ? event => event.preventDefault() : undefined}
          onDrop={dragHandlers ? event => dragHandlers.onDropOnGroup(event, true) : undefined}
        >
          <div className={cn('flex items-center gap-1 text-[10px] font-medium text-muted-foreground/65', groupLabelClass)}>
            <Pin className="size-3" />
            <span>{t('rail.pin')}</span>
          </div>
          {fixed.map(renderSession)}
        </div>
      ) : null}
      {showRegularGroup ? (
        <div
          data-session-group="regular"
          onDragOver={dragHandlers ? event => event.preventDefault() : undefined}
          onDrop={dragHandlers ? event => dragHandlers.onDropOnGroup(event, false) : undefined}
        >
          {showFixedGroup ? (
            <div className={cn('text-[10px] font-medium text-muted-foreground/65', groupLabelClass)}>{t('rail.regular')}</div>
          ) : null}
          {visibleRegular.map(renderSession)}
        </div>
      ) : null}
      {hasMoreRegular ? (
        <button
          type="button"
          aria-expanded={showAll}
          className={cn(RAIL_MORE_CLASS, nested && 'pl-[30px]')}
          onClick={() => setShowAll(!showAll)}
        >
          {showAll ? t('rail.fewer') : t('rail.allChats', { total: regular.length })}
        </button>
      ) : null}
    </>
  )
}

/** Hover text: an unavailable Project explains why, so a moved folder is not mistaken for app breakage. */
function getProjectRowTitle(workspace: Workspace, canRelink: boolean, t: TFunction): string {
  if (workspace.rootAvailable !== false) return workspace.name
  const reason = workspace.rootUnavailableReason === 'mismatch'
    ? t('rail.mismatch')
    : workspace.rootUnavailableReason === 'unreadable'
      ? t('rail.unreadable')
      : t('rail.missing')
  return [workspace.name, reason, t('rail.original', { path: workspace.rootPath }), canRelink ? t('rail.relink') : ''].filter(Boolean).join('\n')
}

export function ProjectFolderRow({
  workspace,
  active,
  archived = false,
  hasUnread,
  hasActiveSession = false,
  disabled,
  expandable = false,
  expanded = false,
  onToggleExpanded,
  onOpenProject,
  sessions,
  onShowPinned,
  loadingSessions = false,
  sessionsFailed = false,
  onRetrySessions,
  activeSessionId = null,
  onSelectSession,
  onCreateConversation,
  sessionActions,
  sessionDragHandlers,
  onRenameSession,
  onOpenFolder,
  onOpenInNewWindow,
  onRelink,
  onRename,
  onArchive,
  onRestore,
  onRemove,
}: {
  workspace: Workspace
  active: boolean
  archived?: boolean
  hasUnread: boolean
  hasActiveSession?: boolean
  disabled: boolean
  expandable?: boolean
  expanded?: boolean
  onOpenProject?: () => void
  onToggleExpanded?: () => void
  sessions?: SessionMeta[]
  onShowPinned?: () => void
  loadingSessions?: boolean
  sessionsFailed?: boolean
  onRetrySessions?: () => void
  activeSessionId?: string | null
  onSelectSession?: (sessionId: string) => void
  onCreateConversation?: () => void | Promise<void>
  sessionActions?: ActivityRailSessionActions
  sessionDragHandlers?: ActivityRailSessionDragHandlers
  onRenameSession?: (meta: SessionMeta) => void
  onOpenFolder?: () => void
  onOpenInNewWindow?: () => void
  onRelink?: () => void
  onRename?: () => void
  onArchive?: () => void
  onRestore?: () => void
  onRemove?: () => void
}) {
  const { t } = useTranslation()
  const regularSessions = sessions?.filter(meta => !meta.isPinned) ?? []
  // One action list feeds both the "…" dropdown and the right-click menu so they cannot drift.
  const actions = [
    onOpenFolder && { key: 'open-folder', icon: Folder, label: t('sessionMenu.showInFileManager', { fileManager: getFileManagerName() }), onSelect: onOpenFolder },
    onRelink && { key: 'relink', icon: FolderOpen, label: t('workspace.reconnect', { name: workspace.name }), onSelect: onRelink },
    onOpenInNewWindow && { key: 'new-window', icon: ArrowUpRight, label: t('sidebarMenu.openInNewWindow'), onSelect: onOpenInNewWindow },
    onRename && { key: 'rename', icon: Pencil, label: t('common.rename'), onSelect: onRename },
    onArchive && { key: 'archive', icon: Archive, label: t('sessionMenu.archive'), onSelect: onArchive },
    onRestore && { key: 'restore', icon: ArchiveRestore, label: t('rail.restore'), onSelect: onRestore },
  ].filter(action => !!action)
  const hasMenu = actions.length > 0 || !!onRemove
  const actionCount = Number(hasMenu) + Number(!!onCreateConversation)
  // An expanded folder leaves status to the conversations listed under it and sums them up only while
  // collapsed. A running conversation outside the visible list still needs the folder to report it.
  const runningIsListed = expanded
    && regularSessions.slice(0, PROJECT_SESSION_LIMIT).some(meta => meta.isProcessing)
  const statusKind = workspace.rootAvailable === false ? 'unavailable'
    // Background refreshes keep the current list on screen, so they do not flash a spinner.
    : loadingSessions && (!sessions || sessionsFailed) ? 'loading'
      : hasActiveSession && !runningIsListed ? 'running'
        : sessionsFailed ? 'error'
          : hasUnread && !expanded ? 'unread'
            : null
  const statusReveal = statusKind === null ? null : statusKind === 'unread' ? 'yield' : 'stay'
  const statusIndicator = statusKind === 'unavailable' ? (
    <ShieldAlert
      className="h-3.5 w-3.5 text-info"
      aria-label={t('workspace.reconnect', { name: workspace.name })}
    />
  ) : statusKind === 'loading' || statusKind === 'running' ? (
    <Loader2
      className="h-3.5 w-3.5 animate-spin text-muted-foreground/75"
      aria-label={statusKind === 'loading' ? t('common.loading') : t('rail.activeChats')}
    />
  ) : statusKind === 'error' ? (
    <ShieldAlert
      className="h-3.5 w-3.5 text-destructive"
      aria-label={t('sessions.load.failed')}
    />
  ) : statusKind === 'unread' ? (
    <span className="size-[6px] rounded-full bg-accent" aria-label={t('rail.unreadChats')} />
  ) : null

  const hasToggle = expandable && !!onOpenProject
  const rowContent = (
      <div
        data-rail-row
        style={railRevealOffsets(actionCount, statusReveal)}
        className={cn(RAIL_ROW_CLASS, railRowTone(active), active ? 'text-foreground' : 'text-foreground/85')}
      >
        {hasToggle && (
          <button
            type="button"
            data-project-action="toggle"
            aria-label={t('rail.toggleProject', { name: workspace.name })}
            aria-expanded={expanded}
            className={ROW_ACTION_BUTTON_CLASS}
            onClick={onToggleExpanded}
          >
            {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          </button>
        )}
        <button
          type="button"
          data-project-action="open"
          data-rail-primary
          aria-label={t('rail.project', { name: workspace.name })}
          title={getProjectRowTitle(workspace, !!onRelink, t)}
          aria-current={active ? 'page' : undefined}
          aria-expanded={expandable && !onOpenProject ? expanded : undefined}
          // aria-disabled instead of disabled: Chromium drops hover/contextmenu events on disabled
          // buttons, which would hide the unavailable-reason tooltip and the right-click menu.
          aria-disabled={disabled || undefined}
          className={cn(
            'flex h-full min-w-0 flex-1 items-center gap-2 rounded-[6px] pr-2 text-left aria-disabled:cursor-default',
            RAIL_FOCUS_CLASS,
            // Without a disclosure button the folder icon still lines up with the other projects.
            hasToggle ? 'pl-2' : 'pl-[30px]',
            archived && 'opacity-60',
          )}
          onClick={() => { if (!disabled) (onOpenProject ?? onToggleExpanded)?.() }}
        >
          {expanded
            ? <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
            : <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />}
          <span className={cn('min-w-0 flex-1 truncate text-[13px]', actionCount > 0 && ROW_LABEL_FADE_CLASS)}>{workspace.name}</span>
          {statusKind && statusReveal ? (
            <RailStatusSlot kind={statusKind} reveal={actionCount > 0 ? statusReveal : undefined}>{statusIndicator}</RailStatusSlot>
          ) : null}
        </button>
        <div data-rail-actions className={ROW_ACTIONS_CLASS}>
          {hasMenu ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  data-project-action="manage"
                  aria-label={t('rail.manage', { name: workspace.name })}
                  className={ROW_ACTION_BUTTON_CLASS}
                >
                  <MoreHorizontal className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
              <StyledDropdownMenuContent align="end" sideOffset={4}>
                {actions.map(({ key, icon: Icon, label, onSelect }) => (
                  <StyledDropdownMenuItem key={key} onClick={onSelect}>
                    <Icon className="size-3.5" />
                    <span>{label}</span>
                  </StyledDropdownMenuItem>
                ))}
                {onRemove ? <StyledDropdownMenuSeparator /> : null}
                {onRemove ? (
                  <StyledDropdownMenuItem onClick={onRemove}>
                    <MinusCircle className="size-3.5" />
                    <span>{t('workspace.removeFromList')}</span>
                  </StyledDropdownMenuItem>
                ) : null}
              </StyledDropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {onCreateConversation ? (
            <button
              type="button"
              data-project-action="create"
              aria-label={t('rail.createIn', { name: workspace.name })}
              title={t('rail.createIn', { name: workspace.name })}
              className={ROW_ACTION_BUTTON_CLASS}
              onClick={onCreateConversation}
            >
              <SquarePen className="size-3.5" />
            </button>
          ) : null}
        </div>
      </div>
  )

  return (
    <div data-project-id={workspace.id}>
      {hasMenu ? (
        <ContextMenu>
          <ContextMenuTrigger asChild>{rowContent}</ContextMenuTrigger>
          <StyledContextMenuContent>
            {actions.map(({ key, icon: Icon, label, onSelect }) => (
              <StyledContextMenuItem key={key} onSelect={onSelect}>
                <Icon className="h-3.5 w-3.5" />
                {label}
              </StyledContextMenuItem>
            ))}
            {onRemove ? <StyledContextMenuSeparator /> : null}
            {onRemove ? (
              <StyledContextMenuItem onSelect={onRemove}>
                <MinusCircle className="h-3.5 w-3.5" />
                {t('workspace.removeFromList')}
              </StyledContextMenuItem>
            ) : null}
          </StyledContextMenuContent>
        </ContextMenu>
      ) : rowContent}
      {expandable && expanded ? (
        <div data-testid="activity-project-conversations">
          {sessionsFailed ? (
            <div role="alert" className={cn(RAIL_NOTE_CLASS, 'pl-[30px] text-muted-foreground')}>
              <p>{t('sessions.load.failed')}</p>
              <button type="button" disabled={loadingSessions} onClick={onRetrySessions} className="mt-1 rounded underline focus-visible:ring-1 focus-visible:ring-ring">{t('common.retry')}</button>
            </div>
          ) : loadingSessions && !sessions ? (
            <div className={cn(RAIL_NOTE_CLASS, 'pl-[30px]')} role="status">{t('common.loading')}</div>
          ) : sessions?.length === 0 && onOpenProject ? (
            <div className={cn(RAIL_NOTE_CLASS, 'pl-[30px]')}>
              {t('rail.empty')} <button type="button" className="underline" onClick={onOpenProject}>{t('rail.openProject')}</button>
            </div>
          ) : sessions && sessions.length > 0 && regularSessions.length === 0 ? (
            <button type="button" className={cn(RAIL_NOTE_CLASS, 'w-full pl-[30px] text-left hover:underline', RAIL_FOCUS_CLASS)} onClick={onShowPinned}>
              {t('sessions.pinnedCount', { count: sessions.length })}
            </button>
          ) : (
            <ActivityRailSessionList
              sessions={regularSessions}
              activeSessionId={activeSessionId}
              disabled={!onSelectSession}
              onSelectSession={meta => onSelectSession?.(meta.id)}
              sessionActions={sessionActions}
              onRenameSession={meta => onRenameSession?.(meta)}
              dragHandlers={sessionDragHandlers}
              nested
            />
          )}
        </div>
      ) : null}
    </div>
  )
}
