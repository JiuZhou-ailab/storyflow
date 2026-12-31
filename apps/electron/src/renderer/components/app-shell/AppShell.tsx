import { requestDocumentLeave } from '../files/text-document-state'
// input: Workspace/session state, useWritingWorkspaceState file actions, navigation, rail chrome, and shell callbacks
// output: Responsive shell with project writing panels, compact project editor, and Free Conversation file docks
// pos: Top-level renderer layout coordinator for workspace navigation

import type { DocumentSearchTarget } from '@craft-agent/ui'
import * as React from "react"
import { useTranslation, Trans } from "react-i18next"
import { useRef, useEffect, useCallback, useMemo } from "react"
import { useAtom, useAtomValue, useSetAtom, useStore } from "jotai"
import { selectAtom } from "jotai/utils"
import { motion, AnimatePresence, useReducedMotion } from "motion/react"
import {
  Archive,
  Flag,
  ListFilter,
  Tag,
  Check,
  X,
  Search,
  Plus,
  Trash2,
  Inbox,
  Calendar,
  Layers,
  Info,
  MailOpen,
  ArrowUpRight,
  FileText,
  FilePlus,
  FileUp,
  FolderOpen,
  FolderPlus,
  FolderTree,
  GitCompareArrows,
  Globe,
  Maximize2,
  Minimize2,
  PanelRightOpen,
  Pencil,
} from "lucide-react"
// SessionStatusIcons no longer used - icons come from dynamic sessionStatuses
import {
  ActivityRail,
  ACTIVITY_RAIL_MAX_WIDTH,
  ACTIVITY_RAIL_MIN_WIDTH,
  ACTIVITY_RAIL_WIDTH,
  type ActivityRailItemId,
} from "./ActivityRail"
import { PanelLeftRounded } from "@/components/icons/PanelLeftRounded"
import { FirstRunTour } from "./FirstRunTour"
import { GlobalSearchDialog } from "./GlobalSearchDialog"
import { WhatsNewAnnouncementDialog } from "./WhatsNewAnnouncementDialog"
import { buildWhatsNewAnnouncementCopy, getWhatsNewStartupAction } from "./whats-new-announcement"
import { cn } from "@/lib/utils"
import { getFileManagerName, isMac } from "@/lib/platform"
import { Button } from "@/components/ui/button"
import { RenameDialog } from "@/components/ui/rename-dialog"
import { HeaderIconButton } from "@/components/ui/HeaderIconButton"
import type { MentionFileReference } from "@/components/ui/mention-menu"
import { Tooltip, TooltipTrigger, TooltipContent, DocumentFormattedMarkdownOverlay, MultiDiffPreviewOverlay } from "@craft-agent/ui"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuSub,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
  StyledDropdownMenuSubTrigger,
  StyledDropdownMenuSubContent,
} from "@/components/ui/styled-dropdown"
import { SessionList, type ChatGroupingMode } from "./SessionList"
import { PanelStackContainer } from "./PanelStackContainer"
import { WorkspaceDockLayout } from '../workspace/WorkspaceDockLayout'
import { CompactWorkspaceDialog } from '../workspace/CompactWorkspaceDialog'
import { WorkspaceFileHeaderActions } from '../workspace/WorkspaceFileHeaderActions'
import type { ChatDisplayHandle } from "./ChatDisplay"
import { NovelDocumentEditorPanel, type NovelDocumentEditorPanelHandle, type NovelSelectionAiRequest } from "@/components/writing/NovelDocumentEditorPanel"
import { NovelDocumentTabStrip } from "@/components/writing/NovelDocumentTabStrip"
import { FileViewer } from "@/components/files/FileViewer"
import type { DocumentSearchRequest, SourcePositions } from "@/components/files/TextSource"
import { documentErrorMessage, SourceDocumentStatus, TextDocumentAlertBanner, TextDocumentSource, getTextDocumentStatus } from "@/components/files/TextDocument"
import { DocumentRecoveryDialog, tryDeleteDocumentRecovery } from '@/components/files/DocumentRecoveryDialog'
import { documentModel, reloadDocument, updateDocument, type DocumentModel } from '@/components/files/text-document-state'
import type { DocumentRecoveryRecord } from '@craft-agent/shared/protocol'
import { canWriteInRichText, isTextDocumentPath, useWritingDocument, type WritingDocumentView } from "@/components/writing/useWritingDocument"
import { SettingsSegmentedControl } from "@/components/settings/SettingsSegmentedControl"
import { ConversationFilesPanel } from "../right-sidebar/ConversationFilesPanel"
import { PreviewAnnotator } from "../annotation/PreviewAnnotator"
import { SidebarBrowser } from "../browser/SidebarBrowser"
import { useWebPageActions } from "../browser/web-page-actions"
import { RightWorkspaceHost } from "../right-sidebar/RightWorkspaceHost"
import {
  clampDirectoryWidth,
  clampRightWorkspaceWidth,
  closeAllScopedTabs,
  closeOtherScopedTabs,
  getNarrowOverlayDirectoryWidth,
  getProjectScopeKey,
  getRightWorkspaceMaxWidth,
  getScopedTabs,
  getSessionScopeKey,
  openScopedTab,
  reorderScopedTabs,
  resolveWorkspaceDirectoryMode,
  rightWorkspaceCapabilityByScopeAtom,
  rightWorkspaceTabsByScopeAtom,
  type RightWorkspaceCapabilityId,
  type RightWorkspaceCapabilityModule,
} from "../right-sidebar/right-workspace-state"
import { createBrowserRevealListener } from './browser-reveal-policy'
import {
  RIGHT_WORKSPACE_DRAG_COLLAPSE_OVERSHOOT,
  resolveResponsiveRightWorkspaceLayout,
  resolveRightWorkspaceDragResize,
} from "../right-sidebar/right-workspace-layout-policy"
import { formatNovelWorkspaceFileTitle } from "@/components/writing/novel-file-display"
import type {
  WorkspaceFileTreeMenuAction,
  WorkspaceFileTreeNode,
} from "@/components/workspace/WorkspaceFileTree"
import { useWritingWorkspaceState } from "@/components/workspace/useWritingWorkspaceState"
import { WorkspaceCreateEntryDialog } from "@/components/workspace/WorkspaceCreateEntryDialog"
import { WorkspaceEmptyState } from "@/components/workspace/WorkspaceEmptyState"
import { WorkspaceProjectSidebar } from "@/components/workspace/WorkspaceProjectSidebar"
import {
  useWorkspaceProjectSurface,
} from "@/components/workspace/useWorkspaceProjectSurface"
import { revealWorkspaceFile } from "@/components/workspace/workspace-file-actions"
import {
  advanceWorkspaceCatalogRevision,
  readWorkspaceCatalogRevision,
  type WorkspaceCreateEntryKind,
} from "@/components/workspace/workspace-file-tree-model"
import { useSessionSelectionStore } from "@/hooks/useSession"
import { createInitialState } from "@/hooks/useMultiSelect"
import { sessionCycleIds } from './activity-rail-session-order'
import { AppShellProvider, type AppShellContextType } from "@/context/AppShellContext"
import { sessionOptionsAtomFamily } from "@/hooks/useSessionOptions"
import { EscapeInterruptProvider, useEscapeInterruptActions } from "@/context/EscapeInterruptContext"
import { useTheme } from "@/context/ThemeContext"
import { getResizeGradientStyle } from "@/hooks/useResizeGradient"
import { useAction, useHotkeyLabel } from "@/actions"
import { useFocusZone } from "@/hooks/keyboard"
import { useFocusActions } from "@/context/FocusContext"
import { createConversationWithFeedback } from "./ActivityRailRows"
import { hasSessionHistoryContent } from "@/utils/session"
import { sendNovelWorkspaceMessage } from './novel-workspace-send'
import type { Session, LoadedSource, LoadedSkill, AutomationFilter, WhatsNewManifest } from "../../../shared/types"
import {
  ensureSessionMessagesLoadedAtom,
  reconcileSessionTranscriptWorkingSetAtom,
  sessionAtomFamily,
  sessionMetaMapAtom,
  sessionMetaAtomFamily,
  sendToWorkspaceAtom,
} from "@/atoms/sessions"
import { useSessionSearchTarget } from "@/hooks/useSessionSearchTarget"
import { sessionListSearchActiveAtom, sessionListSearchQueryAtom } from "@/atoms/session-list-search"
import { sourcesAtom } from "@/atoms/sources"
import { skillsAtom } from "@/atoms/skills"
import { markBrowserPageUnseenAtom } from "@/atoms/browser-pane"
import { panelStackAtom, panelCountAtom, focusedPanelIdAtom, focusedSessionIdAtom, focusNextPanelAtom, focusPrevPanelAtom, parseSessionIdFromRoute } from "@/atoms/panel-stack"
import { type SessionStatusId, type SessionStatus, statusConfigsToSessionStatuses } from "@/config/session-status-config"
import { useStatuses } from "@/hooks/useStatuses"
import { useLabels } from "@/hooks/useLabels"
import { useViews } from "@/hooks/useViews"
import { useSyncContainerWidth } from "@/hooks/useContainerWidth"
import { invalidateWorkspaceSkillsCache, loadSkillsForWorkspace } from "@/hooks/useWorkspaceSkills"
import { PERMISSION_MODE_ORDER } from "@craft-agent/shared/agent/modes"
import { LabelIcon } from "@/components/ui/label-icon"
import { filterSessionStatuses as filterLabelMenuStates } from "@/components/ui/label-menu"
import { createLabelMenuItems, filterItems as filterLabelMenuItems, type LabelMenuItem } from "@/components/ui/label-menu-utils"
import { getLabelDisplayName, sortLabelsForDisplay } from "@craft-agent/shared/labels"
import type { LabelConfig, SessionLabelChange } from "@craft-agent/shared/labels"
import * as storage from "@/lib/local-storage"
import { toast } from "sonner"
import { navigate, routes } from "@/lib/navigate"
import {
  useNavigationActions,
  useNavigationState,
  isWritingNavigation,
  isSessionsNavigation,
  isSourcesNavigation,
  isSkillsNavigation,
  isAutomationsNavigation,
} from "@/contexts/NavigationContext"
import type { SettingsSubpage } from "../../../shared/types"
import { AutomationsListPanel } from "../automations/AutomationsListPanel"
import { AUTOMATION_TYPE_TO_FILTER_KIND } from "../automations/types"
import { useAutomations } from "@/hooks/useAutomations"
import { useUpdateChecker } from "@/hooks/useUpdateChecker"
import { getUpdateIndicatorState } from "@/lib/update-indicator"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog"
import { PanelHeader } from "./PanelHeader"
import { SendToWorkspaceDialog } from "./SendToWorkspaceDialog"
import { MessagingDialogHost } from "@/components/messaging/MessagingDialogHost"
import { DiagnosticBundleDialog } from "@/components/diagnostics/DiagnosticBundleDialog"
import { EditPopover, getEditConfig } from "@/components/ui/EditPopover"
import { GLOBAL_SETTINGS_SUBPAGES, SettingsDialog } from "@/pages/settings/SettingsNavigator"
import {
  PANEL_GAP,
  PANEL_EDGE_INSET,
  PANEL_SASH_HIT_WIDTH,
  PANEL_SASH_LINE_WIDTH,
  PANEL_MIN_WIDTH,
  PANEL_SPRING,
  RIGHT_WORKSPACE_DEFAULT_WIDTH,
  RIGHT_WORKSPACE_MIN_WIDTH,
  RIGHT_WORKSPACE_TWO_COLUMN_MIN_WIDTH,
  WORKSPACE_DIRECTORY_DEFAULT_WIDTH,
  WORKSPACE_DIRECTORY_MIN_WIDTH,
  WRITING_ASSISTANT_MIN_WIDTH,
} from "./panel-constants"
import {
  DEFAULT_WORKSPACE_WIDTH,
  shouldResolveInitialShellLayoutWidths,
} from "./layout-defaults"
import { WINDOW_TITLE_BAR_HEIGHT } from "./layout-constants"
import { hasOpenOverlay } from "@/lib/overlay-detection"
import { clearSourceIconCaches } from "@/lib/icon-cache"
import { rendererPerf } from "@/lib/perf"
import { dispatchFocusInputEvent } from "./input/focus-input-events"
import { normalizeNovelFileChangePaths } from "@/lib/novel-file-changes"
import { createNovelFileChangeRefreshTracker } from "@/lib/novel-file-change-refresh-tracker"
import {
  detectNovelProjectFromSearchResults,
  getLatestNovelFileChangesFromMessages,
  getNovelFileChangeActivityKey,
  getNovelFileChangeSignature,
  getNovelWorkspaceRelativePath,
  getNovelWorkspaceCandidateRoots,
  normalizeRootPath,
  areNovelWorkspaceFilesEqual,
  closeNovelDocumentTab,
  isNovelWorkspaceFilePathInRoot,
  mapNativeWorkspaceCatalog,
  mergeNewWorkspacePaths,
  mapSearchResultsToNovelWorkspaceFiles,
  NOVEL_WORKSPACE_DETECTION_QUERIES,
  shouldUseEmptyProjectStarterLayout,
  type NovelDocumentOpenMode,
  type NovelDocumentTabsState,
  type NovelWorkspaceFile,
} from "@/lib/writing-workspace"
import type { FileChange } from "@craft-agent/ui"
import { RPC_CHANNELS, type FileSearchBatchRequest, type FileSearchBatchResult } from "@craft-agent/shared/protocol"
import { FREE_CONVERSATION_WORKSPACE_ID } from "@craft-agent/shared/protocol"

// Explicit file operations refresh directly. Passive refreshes retain a bounded replay history
// and share in-flight keys so repeated notifications cannot trigger duplicate work.
const novelFileChangeRefreshTracker = createNovelFileChangeRefreshTracker()

// Keep only positions for the renderer lifetime. ProseMirror and source offsets differ.
const workspacePositions = new Map<string, {
  writing: Map<string, { head: number; scrollTop: number }>
  source: SourcePositions
}>()

function positionsForWorkspace(id: string) {
  let positions = workspacePositions.get(id)
  if (!positions) {
    positions = { writing: new Map(), source: new Map() }
    workspacePositions.set(id, positions)
  }
  return positions
}

/**
 * AppShellProps - Minimal props interface for AppShell component
 *
 * Data and callbacks come via contextValue (AppShellContextType).
 * Only UI-specific state is passed as separate props.
 *
 * Adding new features:
 * 1. Add to AppShellContextType in context/AppShellContext.tsx
 * 2. Update App.tsx to include in contextValue
 * 3. Expose only the needed field through a narrow context or atom
 */
interface AppShellProps {
  /** All data and callbacks - passed directly to AppShellProvider */
  contextValue: AppShellContextType
  /** UI-specific props */
  defaultCollapsed?: boolean
  menuNewChatTrigger?: number
  /** Monotonic signal for opening global search after entering the ready shell */
  openGlobalSearchSignal?: number
  /** Positive one-shot signal for opening release notes after entering the ready shell */
  openWhatsNewSignal?: number
  /** Clears the one-shot release-notes signal before the ready shell can remount. */
  onOpenWhatsNewSignalHandled: () => void
  /** App-owned update manifest shared by every ActivityRail surface. */
  whatsNewManifest: WhatsNewManifest | null
  /** App-owned unread state shared by every ActivityRail surface. */
  hasUnseenReleaseNotes: boolean
  /** Clears the App-owned unread state after release notes are opened. */
  onReleaseNotesSeen: () => void
  /** Current signed-in role shown by the sidebar profile item. */
  profile?: {
    name: string
    detail?: string
  }
  onOpenProjectInNewWindow?: (workspaceId: string) => void
  onOpenProjectFolder?: (workspaceId: string) => void
  onRelinkProject?: (workspaceId: string) => void | Promise<void>
  onRenameProject?: (workspaceId: string, name: string) => void | Promise<void>
  onSetProjectArchived?: (workspaceId: string, archived: boolean) => void | Promise<void>
  onRemoveProject?: (workspaceId: string) => void | Promise<void>
  /** Opens the native folder picker and registers the selected local Project. */
  onAddLocalProject?: () => void | Promise<void>
  isAddingLocalProject?: boolean
}

function hasBlockingFocusDialog(): boolean {
  return document.querySelector(
    '[data-slot="dialog-content"], [role="alertdialog"], [role="dialog"]:not([data-slot="popover-content"])',
  ) !== null
}

/** Filter mode for tri-state filtering: include shows only matching, exclude hides matching */
type FilterMode = 'include' | 'exclude'

const altClickTooltipLabel = isMac ? '⌥ click to exclude' : 'Alt click to exclude'
const SESSION_LIST_MIN_WIDTH = 240
const SESSION_LIST_MAX_WIDTH = 480
function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeoutId = window.setTimeout(() => {
      reject(new Error(`Operation timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    operation.then(
      (value) => {
        window.clearTimeout(timeoutId)
        resolve(value)
      },
      (error) => {
        window.clearTimeout(timeoutId)
        reject(error)
      }
    )
  })
}

async function searchNovelWorkspaceFiles(
  rootPath: string,
  requests: FileSearchBatchRequest[]
): Promise<FileSearchBatchResult[]> {
  const canUseBatchSearch = typeof window.electronAPI.searchFilesBatch === 'function'
    && window.electronAPI.isChannelAvailable(RPC_CHANNELS.fs.SEARCH_BATCH)

  if (canUseBatchSearch) {
    try {
      return await window.electronAPI.searchFilesBatch(rootPath, requests)
    } catch (error) {
      console.warn('[AppShell] Falling back to single file searches:', error)
    }
  }

  return Promise.all(
    requests.map(async (request) => {
      try {
        return {
          query: request.query,
          results: await withTimeout(
            window.electronAPI.searchFiles(rootPath, request.query, request.options),
            1000
          ),
        }
      } catch {
        return {
          query: request.query,
          results: [],
        }
      }
    })
  )
}

type NativeWorkspaceCatalog = ReturnType<typeof mapNativeWorkspaceCatalog> & { truncated?: boolean }

/** Sidebar is the real project folder: list disk, skip noise dirs server-side, no catalog filter. */
async function loadNovelWorkspaceFileTree(rootPath: string): Promise<NativeWorkspaceCatalog> {
  const results = await window.electronAPI.listWorkspaceFiles(rootPath, [], { includeMetadata: true })
  if (Array.isArray(results)) return mapNativeWorkspaceCatalog(results)
  return { ...mapNativeWorkspaceCatalog(results.entries), truncated: results.truncated }
}

/** Wraps children in a Tooltip that shows instantly on hover — only rendered when `show` is true. */
function AltExcludeTooltip({ show, children }: { show: boolean; children: React.ReactNode }) {
  if (!show) return children
  return (
    <Tooltip delayDuration={0}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right" className="text-xs">{altClickTooltipLabel}</TooltipContent>
    </Tooltip>
  )
}

/**
 * FilterModeBadge - Display-only badge showing the current filter mode.
 * Shows a checkmark for 'include' and an X for 'exclude'. Used as a visual
 * indicator inside DropdownMenuSubTrigger rows (the actual mode switching
 * happens via the sub-menu content, not this badge).
 */
function FilterModeBadge({ mode }: { mode: FilterMode }) {
  return (
    <span
      className={cn(
        "flex items-center justify-center h-5 w-5 rounded-[4px] -mr-1",
        mode === 'include'
          ? "bg-background text-foreground shadow-minimal"
          : "bg-destructive/10 text-destructive shadow-tinted",
      )}
      style={mode === 'exclude' ? { '--shadow-color': 'var(--destructive-rgb)' } as React.CSSProperties : undefined}
    >
      {mode === 'include' ? <Check className="!h-2.5 !w-2.5" /> : <X className="!h-2.5 !w-2.5" />}
    </span>
  )
}

/**
 * FilterModeSubMenuItems - Shared sub-menu content for switching filter mode.
 * Renders Include / Exclude / Remove options using StyledDropdownMenuItem for
 * consistent styling. Used inside StyledDropdownMenuSubContent by both leaf
 * and group label items when they have an active filter mode.
 */
function FilterModeSubMenuItems({
  mode,
  onChangeMode,
  onRemove,
}: {
  mode: FilterMode
  onChangeMode: (mode: FilterMode) => void
  onRemove: () => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <StyledDropdownMenuItem
        onClick={(e) => { e.preventDefault(); onChangeMode('include') }}
        className={cn(mode === 'include' && "bg-foreground/[0.03]")}
      >
        <Check className="h-3.5 w-3.5 shrink-0" />
        <span className="flex-1">{t("filter.include")}</span>
      </StyledDropdownMenuItem>
      <StyledDropdownMenuItem
        onClick={(e) => { e.preventDefault(); onChangeMode('exclude') }}
        className={cn(mode === 'exclude' && "bg-foreground/[0.03]")}
      >
        <X className="h-3.5 w-3.5 shrink-0" />
        <span className="flex-1">{t("filter.exclude")}</span>
      </StyledDropdownMenuItem>
      <StyledDropdownMenuSeparator />
      <StyledDropdownMenuItem
        onClick={(e) => { e.preventDefault(); onRemove() }}
      >
        <Trash2 className="h-3.5 w-3.5 shrink-0" />
        <span className="flex-1">{t("common.clear")}</span>
      </StyledDropdownMenuItem>
    </>
  )
}

/**
 * FilterMenuRow - Consistent layout for filter menu items.
 * Enforces: [icon 14px box] [label flex] [accessory 12px box]
 */
function FilterMenuRow({
  icon,
  label,
  accessory,
  iconClassName,
  iconStyle,
  noIconContainer,
}: {
  icon: React.ReactNode
  label: React.ReactNode
  accessory?: React.ReactNode
  /** Additional classes for icon container (e.g., for status icon scaling) */
  iconClassName?: string
  /** Style for icon container (e.g., for status icon color) */
  iconStyle?: React.CSSProperties
  /** When true, skip the icon container (for icons that have their own container) */
  noIconContainer?: boolean
}) {
  return (
    <>
      {noIconContainer ? (
        // Wrapper for color inheritance. Clone icon to add bare prop (removes EntityIcon container).
        <span style={iconStyle}>
          {React.isValidElement(icon) ? React.cloneElement(icon as React.ReactElement<{ bare?: boolean }>, { bare: true }) : icon}
        </span>
      ) : (
        <span
          className={cn("h-3.5 w-3.5 flex items-center justify-center shrink-0", iconClassName)}
          style={iconStyle}
        >
          {icon}
        </span>
      )}
      <span className="flex-1">{label}</span>
      <span className="shrink-0">{accessory}</span>
    </>
  )
}

/**
 * FilterLabelItems - Recursive component for rendering label tree in the filter dropdown.
 *
 * Rendering rules by label state:
 * - **Inactive leaf**: StyledDropdownMenuItem — click to add as 'include'
 * - **Active leaf**: DropdownMenuSub — SubTrigger shows label + mode badge, SubContent
 *   has Include/Exclude/Remove options (uses Radix's built-in safe-triangle hover)
 * - **Group (with children)**: Always a DropdownMenuSub. When active, SubContent shows
 *   mode options first, then separator, then children. When inactive, shows a self-toggle
 *   item, then separator, then children.
 * - **Pinned labels**: Shown with a check mark, non-interactive (no toggle/sub-menu).
 */
function FilterLabelItems({
  labels,
  labelFilter,
  setLabelFilter,
  pinnedLabelId,
  altHeld,
}: {
  labels: LabelConfig[]
  labelFilter: Map<string, FilterMode>
  setLabelFilter: (updater: Map<string, FilterMode> | ((prev: Map<string, FilterMode>) => Map<string, FilterMode>)) => void
  /** Label ID pinned by the current route (non-removable, shown as checked+disabled) */
  pinnedLabelId?: string | null
  altHeld?: boolean
}) {
  /** Toggle a label filter: if active → remove, if inactive → add as 'include' (or 'exclude' with Alt) */
  const toggleLabel = (id: string, altKey = false) => {
    setLabelFilter(prev => {
      const next = new Map(prev)
      if (next.has(id)) next.delete(id)
      else next.set(id, altKey ? 'exclude' : 'include')
      return next
    })
  }

  /** Build callbacks for changing/removing a label's filter mode */
  const makeModeCallbacks = (id: string) => ({
    onChangeMode: (newMode: FilterMode) => setLabelFilter(prev => {
      const next = new Map(prev)
      next.set(id, newMode)
      return next
    }),
    onRemove: () => setLabelFilter(prev => {
      const next = new Map(prev)
      next.delete(id)
      return next
    }),
  })

  return (
    <>
      {labels.map(label => {
        const hasChildren = label.children && label.children.length > 0
        const isPinned = label.id === pinnedLabelId
        const mode = labelFilter.get(label.id)
        const isActive = !!mode && !isPinned

        // --- Group labels (have children) → always DropdownMenuSub ---
        if (hasChildren) {
          // Check if any child has an active filter (to show indicator on parent)
          const hasActiveChild = label.children!.some(child => {
            const childMode = labelFilter.get(child.id)
            return !!childMode && child.id !== pinnedLabelId
          })
          const showIndicator = isActive || hasActiveChild || isPinned

          return (
            <DropdownMenuSub key={label.id}>
              <StyledDropdownMenuSubTrigger>
                <FilterMenuRow
                  icon={<LabelIcon label={label} size="lg" hasChildren />}
                  label={label.name}
                  accessory={
                    showIndicator ? <Check className="h-3 w-3 text-muted-foreground" /> : undefined
                  }
                />
              </StyledDropdownMenuSubTrigger>
              <StyledDropdownMenuSubContent minWidth="min-w-[160px]">
                {isActive ? (
                  // Active group: group title as nested sub-trigger for mode options, then children
                  <>
                    <DropdownMenuSub>
                      {/* Click the group title to clear, hover to open mode submenu */}
                      <StyledDropdownMenuSubTrigger onClick={(e) => { e.preventDefault(); toggleLabel(label.id, e.altKey) }}>
                        <FilterMenuRow
                          icon={<LabelIcon label={label} size="lg" hasChildren />}
                          label={label.name}
                          accessory={<FilterModeBadge mode={mode} />}
                        />
                      </StyledDropdownMenuSubTrigger>
                      <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                        <FilterModeSubMenuItems mode={mode} {...makeModeCallbacks(label.id)} />
                      </StyledDropdownMenuSubContent>
                    </DropdownMenuSub>
                    <StyledDropdownMenuSeparator />
                    <FilterLabelItems
                      labels={label.children!}
                      labelFilter={labelFilter}
                      setLabelFilter={setLabelFilter}
                      pinnedLabelId={pinnedLabelId}
                      altHeld={altHeld}
                    />
                  </>
                ) : (
                  // Inactive group: self-toggle item, then children
                  <>
                    <AltExcludeTooltip show={!!altHeld && !isPinned}>
                      <StyledDropdownMenuItem
                        disabled={isPinned}
                        onClick={(e) => {
                          if (isPinned) return
                          e.preventDefault()
                          toggleLabel(label.id, e.altKey)
                        }}
                      >
                        <FilterMenuRow
                          icon={<LabelIcon label={label} size="lg" hasChildren />}
                          label={label.name}
                          accessory={isPinned ? <Check className="h-3 w-3 text-muted-foreground" /> : undefined}
                        />
                      </StyledDropdownMenuItem>
                    </AltExcludeTooltip>
                    <StyledDropdownMenuSeparator />
                    <FilterLabelItems
                      labels={label.children!}
                      labelFilter={labelFilter}
                      setLabelFilter={setLabelFilter}
                      pinnedLabelId={pinnedLabelId}
                      altHeld={altHeld}
                    />
                  </>
                )}
              </StyledDropdownMenuSubContent>
            </DropdownMenuSub>
          )
        }

        // --- Active leaf label → DropdownMenuSub with mode options ---
        if (isActive) {
          return (
            <DropdownMenuSub key={label.id}>
              {/* Click the item itself to clear, hover to open mode submenu */}
              <StyledDropdownMenuSubTrigger onClick={(e) => { e.preventDefault(); toggleLabel(label.id, e.altKey) }}>
                <FilterMenuRow
                  icon={<LabelIcon label={label} size="lg" />}
                  label={label.name}
                  accessory={<FilterModeBadge mode={mode} />}
                />
              </StyledDropdownMenuSubTrigger>
              <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                <FilterModeSubMenuItems mode={mode} {...makeModeCallbacks(label.id)} />
              </StyledDropdownMenuSubContent>
            </DropdownMenuSub>
          )
        }

        // --- Inactive / pinned leaf label → simple toggleable item ---
        return (
          <AltExcludeTooltip key={label.id} show={!!altHeld && !isPinned}>
            <StyledDropdownMenuItem
              disabled={isPinned}
              onClick={(e) => {
                if (isPinned) return
                e.preventDefault()
                toggleLabel(label.id, e.altKey)
              }}
            >
              <FilterMenuRow
                icon={<LabelIcon label={label} size="lg" />}
                label={label.name}
                accessory={isPinned ? <Check className="h-3 w-3 text-muted-foreground" /> : undefined}
              />
            </StyledDropdownMenuItem>
          </AltExcludeTooltip>
        )
      })}
    </>
  )
}


/**
 * AppShell - Main 3-panel layout container
 *
 * Layout: [LeftSidebar 20%] | [Workspace 50%] | [Assistant 30%]
 *
 * Session Filters:
 * - 'allSessions': Shows all sessions
 * - 'flagged': Shows flagged sessions
 * - 'state': Shows sessions with a specific todo state
 */
export function AppShell(props: AppShellProps) {
  // Wrap with EscapeInterruptProvider so AppShellContent can use useEscapeInterrupt
  return (
    <EscapeInterruptProvider>
      <AppShellContent {...props} />
    </EscapeInterruptProvider>
  )
}

/**
 * AppShellContent - Inner component that contains all the AppShell logic
 * Separated to allow useEscapeInterrupt hook to work (must be inside provider)
 */
function AppShellContent({
  contextValue,
  defaultCollapsed = false,
  menuNewChatTrigger,
  openGlobalSearchSignal = 0,
  openWhatsNewSignal = 0,
  onOpenWhatsNewSignalHandled,
  whatsNewManifest,
  hasUnseenReleaseNotes,
  onReleaseNotesSeen,
  profile,
  onOpenProjectInNewWindow,
  onOpenProjectFolder,
  onRelinkProject,
  onRenameProject,
  onSetProjectArchived,
  onRemoveProject,
  onAddLocalProject,
  isAddingLocalProject = false,
}: AppShellProps) {
  const browserRevealSessionsRef = React.useRef(new Set<string>())
  const markBrowserPageUnseen = useSetAtom(markBrowserPageUnseenAtom)
  // Destructure commonly used values from context
  // Note: sessions is NOT destructured here - shell leaves metadata list subscriptions to leaf views.
  // to prevent closures from retaining the full messages array
  const {
    workspaces,
    runtimeWorkspace,
    activeProjectId,
    onSelectWorkspace,
    onSelectProjectSession,
    onOpenWritingWorkspace,
    onOpenFreeConversations,
    onDeleteSession,
    onFlagSession,
    onUnflagSession,
    onPinSession,
    onUnpinSession,
    onArchiveSession,
    onUnarchiveSession,
    onSessionStatusChange,
    onRenameSession,
    onCreateSession,
    onOpenSettings,
    onOpenKeyboardShortcuts,
    onSendMessage,
    onOpenFile,
    onInputChange,
    getDraft,
  } = contextValue
  const activeWorkspace = runtimeWorkspace
  const activeWorkspaceId = runtimeWorkspace?.id ?? null
  const isProjectRuntime = activeWorkspaceId !== null
    && activeWorkspaceId !== FREE_CONVERSATION_WORKSPACE_ID
  const projectWorkspaceId = isProjectRuntime ? activeWorkspaceId : null
  const remoteWorkspaceId = runtimeWorkspace?.remoteServer?.remoteWorkspaceId

  const [documentRecoveries, setDocumentRecoveries] = React.useState<DocumentRecoveryRecord[]>([])
  const [recoveryExternalChanged, setRecoveryExternalChanged] = React.useState(false)
  const [recoveryMissing, setRecoveryMissing] = React.useState(false)
  const [recoveryDraftPresent, setRecoveryDraftPresent] = React.useState(false)
  const [recoveryError, setRecoveryError] = React.useState<string | null>(null)
  const [recoveryErrorKind, setRecoveryErrorKind] = React.useState<'restore' | 'discard'>('restore')
  const [recoveryBusy, setRecoveryBusy] = React.useState(false)
  const [recoveryTarget, setRecoveryTarget] = React.useState<DocumentRecoveryRecord | null>(null)
  const [recoveryDialogVisible, setRecoveryDialogVisible] = React.useState(true)
  const [deferredRecoveryIds, setDeferredRecoveryIds] = React.useState<ReadonlySet<string>>(() => new Set())
  const [recoverySelectedPath, setRecoverySelectedPath] = React.useState<string | null>(null)
  const previousRecoveryRootRef = React.useRef<string | null>(null)
  const previousRecoverySelectedPathRef = React.useRef<string | null>(null)
  const recoveryRefresh = React.useCallback(async () => {
    const list = window.electronAPI?.listDocumentRecoveries
    if (typeof list !== 'function') return
    try {
      const records = await list()
      setDocumentRecoveries(records)
    } catch {
      setDocumentRecoveries([])
    }
  }, [])
  React.useEffect(() => { void recoveryRefresh() }, [recoveryRefresh])
  const { t } = useTranslation()
  const updateChecker = useUpdateChecker()
  const updateIndicator = getUpdateIndicatorState(updateChecker.updateInfo)

  // Get hotkey labels from centralized action registry

  const [isSidebarVisible, setIsSidebarVisible] = React.useState(() => {
    return storage.get(storage.KEYS.sidebarVisible, !defaultCollapsed)
  })
  const [isActivityRailVisible, setIsActivityRailVisible] = React.useState(() => {
    return storage.get(storage.KEYS.activityRailVisible, true)
  })
  const [activityRailWidth, setActivityRailWidth] = React.useState(() => {
    const storedWidth = storage.get(storage.KEYS.activityRailWidth, ACTIVITY_RAIL_WIDTH)
    return Math.min(ACTIVITY_RAIL_MAX_WIDTH, Math.max(ACTIVITY_RAIL_MIN_WIDTH, storedWidth))
  })
  const shouldReduceMotion = useReducedMotion()
  const [isActivityRailResizing, setIsActivityRailResizing] = React.useState(false)
  // Session list width in pixels (min 240, max 480)
  const [sessionListWidth, setSessionListWidth] = React.useState(() => {
    return storage.get(storage.KEYS.sessionListWidth, DEFAULT_WORKSPACE_WIDTH)
  })
  const [rightWorkspaceWidth, setRightWorkspaceWidth] = React.useState(() => {
    return storage.get(storage.KEYS.rightWorkspaceWidth, RIGHT_WORKSPACE_DEFAULT_WIDTH)
  })
  const [workspaceDirectoryWidth, setWorkspaceDirectoryWidth] = React.useState(() => {
    return storage.get(storage.KEYS.workspaceDirectoryWidth, WORKSPACE_DIRECTORY_DEFAULT_WIDTH)
  })
  const [userRightWorkspaceVisible, setUserRightWorkspaceVisible] = React.useState(() => {
    return storage.get(storage.KEYS.writingWorkspaceVisible, false)
  })
  const [rightWorkspaceMaximized, setRightWorkspaceMaximized] = React.useState(false)
  const [rightDragPreviewCollapse, setRightDragPreviewCollapse] = React.useState(false)
  const [compactWorkspaceRoot, setCompactWorkspaceRoot] = React.useState<string | null>(null)
  const [workspaceDirectoryVisible, setWorkspaceDirectoryVisible] = React.useState(() => {
    // Before independent directory folding existed, workspaceDirectoryVisible
    // controlled the complete writing workspace. Keep that legacy value as the
    // group preference above, then start the directory itself expanded.
    if (storage.getRaw(storage.KEYS.writingWorkspaceVisible) === null) return true
    return storage.get(storage.KEYS.workspaceDirectoryVisible, true)
  })
  const [narrowProjectDirectoryOverride, setNarrowProjectDirectoryOverride] = React.useState<boolean | null>(null)
  React.useEffect(() => {
    storage.remove(storage.KEYS.focusModeEnabled)
  }, [])

  // Auto-compact mode: shell width below mobile threshold hides sidebar/navigator
  // and switches to single-panel mode. Works in both webui (narrow viewport) and
  // desktop (narrow window or small screen).
  const shellRef = useRef<HTMLDivElement>(null)
  const [shellWidth, syncShellWidth] = useSyncContainerWidth(shellRef)
  const MOBILE_THRESHOLD = 768
  const requestedCompact = shellWidth > 0 && shellWidth < MOBILE_THRESHOLD
  const [isAutoCompact, setIsAutoCompact] = React.useState(false)
  const isAutoCompactRef = React.useRef(isAutoCompact)
  isAutoCompactRef.current = isAutoCompact

  const effectiveSidebarAndNavigatorHidden = isAutoCompact
  // Foundation layer: activity rail is always available (not tied to sidebar/navigator chrome).
  const showActivityRail = true
  const activityRailOffset = isActivityRailVisible ? activityRailWidth : 0


  // What's New overlay
  const [showWhatsNew, setShowWhatsNew] = React.useState(false)
  const [showWhatsNewAnnouncement, setShowWhatsNewAnnouncement] = React.useState(false)
  const [releaseNotesContent, setReleaseNotesContent] = React.useState('')
  const whatsNewAnnouncementCopy = React.useMemo(
    () => whatsNewManifest ? buildWhatsNewAnnouncementCopy(whatsNewManifest) : null,
    [whatsNewManifest],
  )

  // The root App loads one manifest for every shell surface; this leaf owns only its dialog.
  useEffect(() => {
    if (whatsNewManifest) {
      const lastSeenDigest = storage.get(storage.KEYS.whatsNewLastSeenDigest, '')
      const lastSeenVersion = storage.get(storage.KEYS.whatsNewLastSeenVersion, '')
      const startupAction = getWhatsNewStartupAction({
        manifest: whatsNewManifest,
        lastSeenDigest,
        lastSeenVersion,
      })
      setShowWhatsNewAnnouncement(startupAction.shouldOpenDialog)
    }
  }, [whatsNewManifest])

  const [isResizing, setIsResizing] = React.useState<'session-list' | 'document-dock' | 'directory-dock' | null>(null)
  const [sessionListHandleY, setSessionListHandleY] = React.useState<number | null>(null)
  const sessionListHandleRef = React.useRef<HTMLDivElement>(null)
  const navigatorPanelRef = React.useRef<HTMLDivElement>(null)
  const sessionListPanelRef = React.useRef<HTMLDivElement>(null)
  const latestSessionListWidthRef = React.useRef(sessionListWidth)
  const latestRightWorkspaceWidthRef = React.useRef(rightWorkspaceWidth)
  const latestEffectiveRightWorkspaceWidthRef = React.useRef(rightWorkspaceWidth)
  const lastExpandedRightWorkspaceWidthRef = React.useRef(Math.max(RIGHT_WORKSPACE_MIN_WIDTH, rightWorkspaceWidth))
  const latestRightWorkspaceVisibleRef = React.useRef(userRightWorkspaceVisible)
  const pendingRightWorkspaceRevealRef = React.useRef(false)
  const latestActivityRailOffsetRef = React.useRef(activityRailOffset)
  latestActivityRailOffsetRef.current = activityRailOffset
  const latestVisibleSessionListWidthRef = React.useRef(0)
  const latestConversationFileRequestTargetRef = React.useRef<'desktop' | 'compact' | null>(null)
  const latestWorkspaceDirectoryWidthRef = React.useRef(workspaceDirectoryWidth)
  // Delta-based resize baselines: once the directory anchors the window's right
  // edge, the manuscript column no longer touches any edge, so its width is
  // tracked as an offset from where the drag started rather than from a wall.
  const resizeStartXRef = React.useRef(0)
  const resizeStartWidthRef = React.useRef(0)

  React.useEffect(() => {
    if (isAutoCompact && rightWorkspaceMaximized) {
      setRightWorkspaceMaximized(false)
    }
  }, [isAutoCompact, rightWorkspaceMaximized])

  const { state: session, setState: setSession } = useSessionSelectionStore()
  const { resolvedMode, isDark, setMode } = useTheme()
  const {
    goBack,
    goForward,
    navigateToSession,
    settingsSubpage,
    closeSettings,
  } = useNavigationActions()

  // Double-Esc interrupt feature: first Esc shows warning, second Esc interrupts
  const { handleEscapePress } = useEscapeInterruptActions()

  // UNIFIED NAVIGATION STATE - single source of truth from NavigationContext
  // Derived from focused panel's route — all panels are peers
  const navState = useNavigationState()
  const store = useStore()
  const panelStack = useAtomValue(panelStackAtom)
  const panelCount = useAtomValue(panelCountAtom)
  const focusedSessionId = useAtomValue(focusedSessionIdAtom)

  // Navigate the focused panel to a session.
  // If the session is already open in another panel, focus that panel instead.
  const setFocusedPanel = useSetAtom(focusedPanelIdAtom)
  const navigateToSessionInPanel = useCallback((sessionId: string) => {
    // Check if the session is already open in any panel — focus it instead of navigating
    const stack = store.get(panelStackAtom)
    for (const entry of stack) {
      if (parseSessionIdFromRoute(entry.route) === sessionId) {
        setFocusedPanel(entry.id)
        return
      }
    }

    // Not open in any panel — navigate() updates the focused panel
    navigateToSession(sessionId)
  }, [store, setFocusedPanel, navigateToSession])

  const sessionsContext = React.useMemo(() => {
    if (isSessionsNavigation(navState)) {
      return {
        filter: navState.filter,
        sessionId: navState.details?.sessionId ?? null,
      }
    }
    return null
  }, [navState])

  const sessionFilter = sessionsContext?.filter ?? null

  // Derive automation filter from navigation state (only when in automations navigator)
  const automationFilter: AutomationFilter | null = isAutomationsNavigation(navState) ? navState.filter ?? null : null
  const automationFilterType = automationFilter?.automationType
  const automationListFilter = useMemo(() => {
    if (!automationFilterType) return undefined
    return { kind: AUTOMATION_TYPE_TO_FILTER_KIND[automationFilterType] ?? 'all' }
  }, [automationFilterType])

  // Per-view filter storage: each session list view (allSessions, flagged, state:X, label:X, view:X)
  // has its own independent set of status and label filters.
  // Each filter entry stores a mode ('include' or 'exclude') for tri-state filtering.
  type FilterEntry = Record<string, FilterMode> // id → mode
  type ViewFiltersMap = Record<string, { statuses: FilterEntry, labels: FilterEntry, groupingMode?: ChatGroupingMode }>

  // Compute a stable key for the current chat filter view
  const sessionFilterKey = useMemo(() => {
    if (!sessionFilter) return null
    switch (sessionFilter.kind) {
      case 'allSessions': return 'allSessions'
      case 'flagged': return 'flagged'
      case 'archived': return 'archived'
      case 'state': return `state:${sessionFilter.stateId}`
      case 'label': return `label:${sessionFilter.labelId}`
      case 'view': return `view:${sessionFilter.viewId}`
      default: return 'allSessions'
    }
  }, [sessionFilter])

  const [viewFiltersMap, setViewFiltersMap] = React.useState<ViewFiltersMap>(() => {
    const saved = storage.get<ViewFiltersMap>(storage.KEYS.viewFilters, {})
    // Backward compat: migrate old format (arrays) into new format (Record<string, FilterMode>)
    if (saved.allSessions && Array.isArray((saved.allSessions as any).statuses)) {
      // Old format: { statuses: string[], labels: string[] } → new: { statuses: Record, labels: Record }
      for (const key of Object.keys(saved)) {
        const entry = saved[key] as any
        if (Array.isArray(entry.statuses)) {
          const newStatuses: FilterEntry = {}
          for (const id of entry.statuses) newStatuses[id] = 'include'
          const newLabels: FilterEntry = {}
          for (const id of entry.labels) newLabels[id] = 'include'
          saved[key] = { statuses: newStatuses, labels: newLabels }
        }
      }
    }
    // Also migrate legacy global filters if no allSessions entry exists
    if (!saved.allSessions) {
      const oldStatuses = storage.get<SessionStatusId[]>(storage.KEYS.listFilter, [])
      const oldLabels = storage.get<string[]>(storage.KEYS.labelFilter, [])
      if (oldStatuses.length > 0 || oldLabels.length > 0) {
        const statuses: FilterEntry = {}
        for (const id of oldStatuses) statuses[id] = 'include'
        const labels: FilterEntry = {}
        for (const id of oldLabels) labels[id] = 'include'
        saved.allSessions = { statuses, labels }
      }
    }
    return saved
  })

  // Derive current view's status filter as a Map<SessionStatusId, FilterMode>
  const listFilter = useMemo(() => {
    if (!sessionFilterKey) return new Map<SessionStatusId, FilterMode>()
    const entry = viewFiltersMap[sessionFilterKey]?.statuses ?? {}
    return new Map<SessionStatusId, FilterMode>(Object.entries(entry) as [SessionStatusId, FilterMode][])
  }, [viewFiltersMap, sessionFilterKey])

  // Derive current view's label filter as a Map<string, FilterMode>
  const labelFilter = useMemo(() => {
    if (!sessionFilterKey) return new Map<string, FilterMode>()
    const entry = viewFiltersMap[sessionFilterKey]?.labels ?? {}
    return new Map<string, FilterMode>(Object.entries(entry) as [string, FilterMode][])
  }, [viewFiltersMap, sessionFilterKey])

  // Setter for status filter — updates only the current view's entry in the map
  const setListFilter = useCallback((updater: Map<SessionStatusId, FilterMode> | ((prev: Map<SessionStatusId, FilterMode>) => Map<SessionStatusId, FilterMode>)) => {
    setViewFiltersMap(prev => {
      if (!sessionFilterKey) return prev
      const current = new Map<SessionStatusId, FilterMode>(Object.entries(prev[sessionFilterKey]?.statuses ?? {}) as [SessionStatusId, FilterMode][])
      const next = typeof updater === 'function' ? updater(current) : updater
      return {
        ...prev,
        [sessionFilterKey]: { statuses: Object.fromEntries(next), labels: prev[sessionFilterKey]?.labels ?? {} }
      }
    })
  }, [sessionFilterKey])

  // Setter for label filter — updates only the current view's entry in the map
  const setLabelFilter = useCallback((updater: Map<string, FilterMode> | ((prev: Map<string, FilterMode>) => Map<string, FilterMode>)) => {
    setViewFiltersMap(prev => {
      if (!sessionFilterKey) return prev
      const current = new Map<string, FilterMode>(Object.entries(prev[sessionFilterKey]?.labels ?? {}) as [string, FilterMode][])
      const next = typeof updater === 'function' ? updater(current) : updater
      return {
        ...prev,
        [sessionFilterKey]: { statuses: prev[sessionFilterKey]?.statuses ?? {}, labels: Object.fromEntries(next) }
      }
    })
  }, [sessionFilterKey])
  // Search state for session list
  const [searchActive, setSearchActive] = useAtom(sessionListSearchActiveAtom)
  const [searchQuery, setSearchQuery] = useAtom(sessionListSearchQueryAtom)
  const { active: locatingHit, setTarget } = useSessionSearchTarget(activeWorkspaceId, focusedSessionId)
  const [globalSearchOpen, setGlobalSearchOpen] = React.useState(false)
  React.useEffect(() => {
    if (openGlobalSearchSignal > 0) {
      setGlobalSearchOpen(true)
    }
  }, [openGlobalSearchSignal])

  // Grouping mode for chat list: per-view (stored in viewFiltersMap), forced to 'date' for state sub-views
  const isStateSubView = sessionFilter?.kind === 'state'

  const chatGroupingMode: ChatGroupingMode = isStateSubView
    ? 'date'
    : (viewFiltersMap[sessionFilterKey ?? '']?.groupingMode ?? 'date')

  const setChatGroupingMode = useCallback((mode: ChatGroupingMode) => {
    setViewFiltersMap(prev => {
      if (!sessionFilterKey) return prev
      const existing = prev[sessionFilterKey] ?? { statuses: {}, labels: {} }
      return {
        ...prev,
        [sessionFilterKey]: { ...existing, groupingMode: mode }
      }
    })
  }, [sessionFilterKey])

  // Ref for ChatDisplay navigation (exposed via forwardRef)
  const chatDisplayRef = React.useRef<ChatDisplayHandle>(null)
  // Track match count and index from ChatDisplay (for SessionList navigation UI)
  const [chatMatchInfo, setChatMatchInfo] = React.useState<{ sessionId: string | null; count: number; index: number; isHighlighting?: boolean }>({ sessionId: null, count: 0, index: 0 })

  // Callback for immediate match info updates from ChatDisplay
  // Memo guard prevents render feedback loops from identical updates
  const handleChatMatchInfoChange = React.useCallback((info: { sessionId: string | null; count: number; index: number; isHighlighting: boolean }) => {
    setChatMatchInfo(prev => {
      if (prev.sessionId === info.sessionId && prev.count === info.count && prev.isHighlighting === info.isHighlighting) {
        return prev
      }
      return info
    })
  }, [])

  // Reset match info when search is deactivated
  React.useEffect(() => {
    if (!locatingHit && (!searchActive || !searchQuery)) {
      setChatMatchInfo(prev => {
        if (prev.sessionId === null && prev.count === 0 && prev.index === 0) {
          return prev
        }
        return { sessionId: null, count: 0, index: 0 }
      })
    }
  }, [locatingHit, searchActive, searchQuery])

  // Filter dropdown: inline search query for filtering statuses/labels in a flat list.
  // When empty, the dropdown shows hierarchical submenus. When typing, shows a flat filtered list.
  const [filterDropdownQuery, setFilterDropdownQuery] = React.useState('')
  const [filterAltHeld, setFilterAltHeld] = React.useState(false)

  // Reset search only when navigator or filter changes (not when selecting sessions)
  const navFilterKey = React.useMemo(() => {
    if (isSessionsNavigation(navState)) {
      const filter = navState.filter
      return `chats:${filter.kind}:${filter.kind === 'state' ? filter.stateId : ''}`
    }
    return navState.navigator
  }, [navState])

  React.useEffect(() => {
    setSearchActive(false)
    setSearchQuery('')
  }, [navFilterKey])

  // Cmd+F opens the global search surface; the sidebar menu still owns local list search.
  useAction('app.search', () => setGlobalSearchOpen(true))

  // Sources state (workspace-scoped)
  const [sources, setSources] = React.useState<LoadedSource[]>([])
  // Sync sources to atom for NavigationContext auto-selection
  const setSourcesAtom = useSetAtom(sourcesAtom)
  React.useEffect(() => {
    setSourcesAtom(sources)
  }, [sources, setSourcesAtom])

  // Skills state (workspace-scoped)
  const [skills, setSkills] = React.useState<LoadedSkill[]>([])
  // Sync skills to atom for NavigationContext auto-selection
  const setSkillsAtom = useSetAtom(skillsAtom)
  React.useEffect(() => {
    setSkillsAtom(skills)
  }, [skills, setSkillsAtom])
  // Automations — state, handlers, loading, subscriptions
  // Send to Workspace dialog state (driven by sendToWorkspaceAtom set from SessionMenu/BatchSessionMenu)
  const sendToWorkspaceIds = useAtomValue(sendToWorkspaceAtom)
  const setSendToWorkspaceIds = useSetAtom(sendToWorkspaceAtom)
  const handleTransferComplete = useCallback((targetWorkspaceId: string, _newSessionIds: string[]) => {
    if (targetWorkspaceId === FREE_CONVERSATION_WORKSPACE_ID) {
      onOpenFreeConversations()
      return
    }
    onSelectWorkspace(targetWorkspaceId)
  }, [onOpenFreeConversations, onSelectWorkspace])
  const isScheduledRoute = isAutomationsNavigation(navState)
    && navState.filter?.automationType === 'scheduled'
  const {
    automations, automationWorkspace, automationTestResults,
    automationPendingDelete, pendingDeleteAutomation, setAutomationPendingDelete,
    handleTestAutomation, handleToggleAutomation, handleDuplicateAutomation, handleDeleteAutomation, confirmDeleteAutomation,
    retryLoad: refreshAutomations, getAutomationHistory, handleReplayAutomation,
  } = useAutomations(isScheduledRoute ? FREE_CONVERSATION_WORKSPACE_ID : projectWorkspaceId)

  const [sessionBrowserOpen, setSessionBrowserOpen] = React.useState(false)
  // Keep the list reachable when widening a compact window after Back.
  React.useEffect(() => {
    if (isAutoCompact && sessionsContext && !sessionsContext.sessionId) setSessionBrowserOpen(true)
  }, [isAutoCompact, sessionsContext])

  const browseSessions = (archived: boolean) => {
    const kind = archived ? 'archived' : 'allSessions'
    if (!isAutoCompact && sessionBrowserOpen && sessionFilter?.kind === kind) {
      setSessionBrowserOpen(false)
      return
    }
    setSearchActive(false)
    setSearchQuery('')
    setRightWorkspaceMaximized(false)
    setSessionBrowserOpen(true)
    if (isAutoCompact) setIsActivityRailVisible(false)
    if (isAutoCompact || sessionFilter?.kind !== kind) {
      navigate(archived ? routes.view.archived() : routes.view.allSessions(), { skipAutoSelect: true })
    }
  }

  // Skills and scheduled tasks own their lists. Conversations use the Activity Rail.
  const hideSessionListNavigator = isSkillsNavigation(navState)
    || isSourcesNavigation(navState)
    || (isAutomationsNavigation(navState) && (!isProjectRuntime || isScheduledRoute))
    || (
      showActivityRail
      && !isAutoCompact
      && (
        (isSessionsNavigation(navState) && !sessionBrowserOpen)
        || (isProjectRuntime && isWritingNavigation(navState))
      )
    )
  const contentNeedsStoplightCompensation = isAutoCompact
    || (!isActivityRailVisible && hideSessionListNavigator)
  const activityRailControlsWidth = isAutoCompact ? WINDOW_TITLE_BAR_HEIGHT * 2 : activityRailWidth
  const contentHeaderLeadingInset = isAutoCompact
    ? activityRailControlsWidth
    : !isActivityRailVisible && hideSessionListNavigator ? activityRailWidth + 16 : null
  const visibleSessionListWidth = hideSessionListNavigator ? 0 : sessionListWidth
  latestVisibleSessionListWidthRef.current = visibleSessionListWidth

  const enabledModes = PERMISSION_MODE_ORDER

  // Reset UI state when workspace changes
  // This prevents stale search queries, focused items, and filter state from persisting
  const previousWorkspaceRef = React.useRef<string | null>(null)
  const skillDiscoveryCwdRef = React.useRef<string | undefined>(undefined)
  React.useEffect(() => {
    if (!activeWorkspaceId) return

    const previousWorkspaceId = previousWorkspaceRef.current

    // Clear transient UI state only on workspace SWITCH (not initial mount)
    if (previousWorkspaceId !== null && previousWorkspaceId !== activeWorkspaceId) {
      setSources([])
      setSkills([])

      // Clear search state
      setSearchActive(false)
      setSearchQuery('')

      // Clear filter dropdown state
      setFilterDropdownQuery('')
      setFilterDropdownSelectedIdx(0)

    }

    // Load workspace-scoped state on BOTH initial mount AND workspace switch
    // This fixes CMD+R losing filters - previously only ran on workspace switch
    if (previousWorkspaceId !== activeWorkspaceId) {
      const newViewFilters = storage.get<ViewFiltersMap>(storage.KEYS.viewFilters, {}, activeWorkspaceId)
      setViewFiltersMap(newViewFilters)
    }

    previousWorkspaceRef.current = activeWorkspaceId
  }, [activeWorkspaceId])

  // Load sources from backend on mount
  React.useEffect(() => {
    if (!activeWorkspaceId) return
    let cancelled = false
    window.electronAPI.getSources(activeWorkspaceId).then((loaded) => {
      if (!cancelled) setSources(loaded || [])
    }).catch(err => {
      console.error('[Chat] Failed to load sources:', err)
    })
    return () => { cancelled = true }
  }, [activeWorkspaceId])

  // Subscribe to live source updates (when sources are added/removed dynamically)
  React.useEffect(() => {
    const cleanup = window.electronAPI.onSourcesChanged((workspaceId, updatedSources) => {
      if (workspaceId !== activeWorkspaceId) return
      // Clear icon cache so updated source icons are re-fetched on render
      clearSourceIconCaches()
      setSources(updatedSources || [])
    })
    return cleanup
  }, [activeWorkspaceId])

  // Subscribe to live skill updates (when skills are added/removed dynamically)
  React.useEffect(() => {
    let cancelled = false
    const cleanup = window.electronAPI.onSkillsChanged((workspaceId) => {
      if (!activeWorkspaceId || workspaceId !== activeWorkspaceId) return
      invalidateWorkspaceSkillsCache(workspaceId)
      loadSkillsForWorkspace(workspaceId, skillDiscoveryCwdRef.current).then((loaded) => {
        if (!cancelled) setSkills(loaded || [])
      }).catch(err => {
        if (cancelled) return
        console.error('[Chat] Failed to refresh skills:', err)
      })
    })
    return () => {
      cancelled = true
      cleanup()
    }
  }, [activeWorkspaceId])

  // Handle session source selection changes
  const handleSessionSourcesChange = React.useCallback(async (sessionId: string, sourceSlugs: string[]) => {
    try {
      await window.electronAPI.sessionCommand(sessionId, { type: 'setSources', sourceSlugs })
      // Session will emit a 'sources_changed' event that updates the session state
    } catch (err) {
      console.error('[Chat] Failed to set session sources:', err)
    }
  }, [])

  // Handle session label changes (add/remove via # menu or badge X)
  const handleSessionLabelsChange = React.useCallback(async (sessionId: string, change: SessionLabelChange) => {
    try {
      await window.electronAPI.sessionCommand(sessionId, { type: 'updateLabel', change })
      // Session will emit a 'labels_changed' event that updates the session state
    } catch (err) {
      console.error('[Chat] Failed to set session labels:', err)
    }
  }, [])


  // Load dynamic statuses from workspace config
  const { statuses: statusConfigs } = useStatuses(projectWorkspaceId)

  // Convert StatusConfig to SessionStatus with resolved icons
  const sessionStatuses = React.useMemo(() => {
    if (!projectWorkspaceId || statusConfigs.length === 0) {
      return []
    }

    return statusConfigsToSessionStatuses(statusConfigs, projectWorkspaceId, isDark)
  }, [statusConfigs, projectWorkspaceId, isDark])

  // Load labels from workspace config
  const { labels: labelConfigs } = useLabels(projectWorkspaceId)
  const displayLabelConfigs = useMemo(() => sortLabelsForDisplay(labelConfigs), [labelConfigs])

  // Views: compiled once on config load, evaluated per session in list/chat
  const { evaluateSession: evaluateViews, viewConfigs } = useViews(projectWorkspaceId)

  // Build flat LabelMenuItem[] from hierarchical labels for the filter dropdown's search mode.
  // Uses the same structure as the # inline menu so the two search surfaces stay aligned.
  const flatLabelMenuItems = useMemo(
    (): LabelMenuItem[] => createLabelMenuItems(displayLabelConfigs),
    [displayLabelConfigs],
  )
  const labelConfigById = useMemo(
    () => new Map(flatLabelMenuItems.map(item => [item.id, item.config])),
    [flatLabelMenuItems],
  )
  const activeStatusFilters = useMemo(() => {
    const filters: { state: SessionStatus; mode: FilterMode }[] = []
    for (const state of sessionStatuses) {
      const mode = listFilter.get(state.id)
      if (mode) filters.push({ state, mode })
    }
    return filters
  }, [sessionStatuses, listFilter])
  const activeLabelFilters = useMemo(() => {
    const filters: { label: LabelConfig; mode: FilterMode }[] = []
    for (const [labelId, mode] of labelFilter) {
      const label = labelConfigById.get(labelId)
      if (label) filters.push({ label, mode })
    }
    return filters
  }, [labelFilter, labelConfigById])

  // Filter dropdown keyboard navigation: tracks highlighted item index in flat search mode.
  // Unified index: [0..matchedStates-1] = statuses, [matchedStates..total-1] = labels.
  const [filterDropdownSelectedIdx, setFilterDropdownSelectedIdx] = React.useState(0)
  const filterDropdownListRef = React.useRef<HTMLDivElement>(null)
  const filterDropdownInputRef = React.useRef<HTMLInputElement>(null)

  // Compute filtered results for the dropdown's search mode (memoized for use in both
  // the keyboard handler and the JSX render).
  const filterDropdownResults = useMemo(() => {
    if (!filterDropdownQuery.trim()) return { states: [] as SessionStatus[], labels: [] as LabelMenuItem[] }
    return {
      states: filterLabelMenuStates(sessionStatuses, filterDropdownQuery),
      labels: filterLabelMenuItems(flatLabelMenuItems, filterDropdownQuery),
    }
  }, [filterDropdownQuery, sessionStatuses, flatLabelMenuItems])

  // Reset selected index when query changes
  React.useEffect(() => {
    setFilterDropdownSelectedIdx(0)
  }, [filterDropdownQuery])

  // Scroll keyboard-highlighted item into view
  React.useEffect(() => {
    if (!filterDropdownListRef.current) return
    const el = filterDropdownListRef.current.querySelector('[data-filter-selected="true"]')
    if (el) el.scrollIntoView({ block: 'nearest' })
  }, [filterDropdownSelectedIdx])

  // Ensure session messages are loaded when selected; evict out-of-working-set transcripts.
  const ensureMessagesLoaded = useSetAtom(ensureSessionMessagesLoadedAtom)
  const reconcileSessionTranscriptWorkingSet = useSetAtom(reconcileSessionTranscriptWorkingSetAtom)

  // Handle selecting an automation from the list
  const handleAutomationSelect = React.useCallback((automationId: string) => {
    // Preserve current automation filter when selecting an automation
    const type = isAutomationsNavigation(navState) ? navState.filter?.automationType : undefined
    navigate(routes.view.automations({ automationId, type }))
  }, [navState, navigate])

  // Focus zone management
  const { focusZone, focusNextZone, focusPreviousZone, canCycleZones } = useFocusActions()

  // Register focus zones
  const { zoneRef: sidebarRef, isFocused: sidebarFocused } = useFocusZone({ zoneId: 'sidebar' })

  // Global keyboard shortcuts using centralized action registry
  // Actions are defined in @/actions/definitions.ts

  // Zone navigation - explicit keyboard intent, always move DOM focus
  useAction('nav.focusSidebar', () => focusZone('sidebar', { intent: 'keyboard' }))
  useAction('nav.focusNavigator', () => focusZone('navigator', { intent: 'keyboard' }))
  useAction('nav.focusChat', () => focusZone('chat', { intent: 'keyboard' }))

  // Tab navigation between zones
  const zoneNavigation = { enabled: () => !hasBlockingFocusDialog() && canCycleZones() }
  useAction('nav.nextZone', focusNextZone, zoneNavigation)
  useAction('nav.previousZone', focusPreviousZone, zoneNavigation)

  // Shift+Tab cycles permission mode through enabled modes (textarea handles its own, this handles when focus is elsewhere)
  // In multi-panel, targets the focused panel's session
  const rawEffectiveSessionId = focusedSessionId ?? session.selected
  const rawEffectiveSessionMeta = useAtomValue(sessionMetaAtomFamily(rawEffectiveSessionId ?? '__missing__'))
  const rawEffectiveSessionBelongsToWorkspace = !!rawEffectiveSessionMeta && (
    rawEffectiveSessionMeta?.workspaceId === activeWorkspaceId
    || (!!remoteWorkspaceId && rawEffectiveSessionMeta?.workspaceId === remoteWorkspaceId)
  )
  const effectiveSessionId = rawEffectiveSessionBelongsToWorkspace ? rawEffectiveSessionId : null

  // Request focus alongside navigation. Waiting for a frame can leave the
  // newly committed transcript without an editor for the first keystroke.
  const focusChatInputForSession = useCallback((targetSessionId?: string | null) => {
    if (!targetSessionId) return
    dispatchFocusInputEvent({ sessionId: targetSessionId })
  }, [])

  useAction('chat.cyclePermissionMode', () => {
    if (effectiveSessionId) {
      const currentOptions = store.get(sessionOptionsAtomFamily(effectiveSessionId))
      const currentMode = currentOptions.permissionMode
      // Cycle through enabled permission modes
      const modes = enabledModes
      const currentIndex = modes.indexOf(currentMode)
      // If current mode not in enabled list, jump to first enabled mode
      const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % modes.length
      const nextMode = modes[nextIndex]
      contextValue.onSessionOptionsChange(effectiveSessionId, { permissionMode: nextMode })
    }
  })

  const handleToggleSidebar = useCallback(() => {
    // With the foundation activity rail owning conversation navigation, ⌘B
    // collapses that rail. Writing catalog chrome still uses isSidebarVisible.
    if (showActivityRail && hideSessionListNavigator) {
      setIsActivityRailVisible(v => !v)
      return
    }
    setIsSidebarVisible(v => !v)
  }, [hideSessionListNavigator, showActivityRail])

  // Sidebar toggle (CMD+B)
  useAction('view.toggleSidebar', handleToggleSidebar)

  // Panel focus navigation (CMD+SHIFT+[ / ])
  const focusNextPanel = useSetAtom(focusNextPanelAtom)
  const focusPrevPanel = useSetAtom(focusPrevPanelAtom)
  useAction('panel.focusNext', focusNextPanel, { enabled: () => panelCount > 1 })
  useAction('panel.focusPrev', focusPrevPanel, { enabled: () => panelCount > 1 })

  const cycleSession = useCallback((direction: 1 | -1) => {
    if (!activeWorkspaceId) return

    const sessionIds = sessionCycleIds(
      [...store.get(sessionMetaMapAtom).values()].filter(meta =>
        (meta.workspaceId === activeWorkspaceId || (!!remoteWorkspaceId && meta.workspaceId === remoteWorkspaceId))
        && !meta.hidden && !meta.isArchived && hasSessionHistoryContent(meta)),
      storage.get<unknown>(storage.KEYS.activitySessionOrder, [], activeWorkspaceId),
    )

    if (sessionIds.length < 2) return

    const currentSessionId = focusedSessionId ?? session.selected
    const currentIndex = currentSessionId ? sessionIds.indexOf(currentSessionId) : -1
    const nextIndex = currentIndex === -1
      ? direction === 1 ? 0 : sessionIds.length - 1
      : (currentIndex + direction + sessionIds.length) % sessionIds.length
    const nextSessionId = sessionIds[nextIndex]
    if (nextSessionId) {
      navigateToSessionInPanel(nextSessionId)
      focusChatInputForSession(nextSessionId)
    }
  }, [activeWorkspaceId, remoteWorkspaceId, focusChatInputForSession, focusedSessionId, navigateToSessionInPanel, session.selected, store])

  useAction('nav.nextSession', () => cycleSession(1))
  useAction('nav.previousSession', () => cycleSession(-1))

  // New chat
  const newTaskShortcut = useHotkeyLabel('app.newChat')
  useAction('app.newChat', () => handleNewChat())
  useAction('app.newChatInPanel', () => handleNewChat(true))

  // Settings
  useAction('app.settings', onOpenSettings)

  // Keyboard shortcuts
  useAction('app.keyboardShortcuts', onOpenKeyboardShortcuts)

  // New window
  useAction('app.newWindow', () => window.electronAPI.menuNewWindow())

  // Quit (note: also handled by native menu on macOS)
  useAction('app.quit', () => window.electronAPI.menuQuit())

  // History navigation
  useAction('nav.goBack', goBack)
  useAction('nav.goForward', goForward)

  // History navigation (arrow key alternatives)
  useAction('nav.goBackAlt', goBack)
  useAction('nav.goForwardAlt', goForward)

  // Search match navigation (CMD+G next, CMD+SHIFT+G prev)
  useAction('chat.nextSearchMatch', () => chatDisplayRef.current?.goToNextMatch(), {
    enabled: () => (locatingHit || searchActive) && (chatMatchInfo.count ?? 0) > 0
  })
  useAction('chat.prevSearchMatch', () => chatDisplayRef.current?.goToPrevMatch(), {
    enabled: () => (locatingHit || searchActive) && (chatMatchInfo.count ?? 0) > 0
  })

  // ESC to stop processing - requires double-press within 1 second
  // First press shows warning overlay, second press interrupts
  // In multi-panel, targets the focused panel's session
  useAction('chat.stopProcessing', () => {
    if (effectiveSessionId && rawEffectiveSessionMeta?.isProcessing) {
      // handleEscapePress returns true on second press (within timeout)
      const shouldInterrupt = handleEscapePress()
      if (shouldInterrupt) {
        window.electronAPI.cancelProcessing(effectiveSessionId, false).catch(err => {
          console.error('[AppShell] Failed to cancel processing:', err)
        })
      }
    }
  }, {
    // Only active when no overlay is open and session is processing
    // Overlays (dialogs, menus, popovers, etc.) should handle their own Escape
    enabled: () => {
      if (hasOpenOverlay()) return false
      if (!effectiveSessionId) return false
      return rawEffectiveSessionMeta?.isProcessing ?? false
    }
  }, [effectiveSessionId, handleEscapePress, rawEffectiveSessionMeta?.isProcessing])

  // Theme toggle (CMD+SHIFT+A)
  useAction('app.toggleTheme', () => setMode(resolvedMode === 'dark' ? 'light' : 'dark'))

  // Global paste listener for file attachments
  // Fires when Cmd+V is pressed anywhere in the app (not just textarea)
  React.useEffect(() => {
    const handleGlobalPaste = (e: ClipboardEvent) => {
      // Skip if a dialog or menu is open
      if (document.querySelector('[role="dialog"], [role="menu"]')) {
        return
      }

      // Skip if there are no files in the clipboard
      const files = e.clipboardData?.files
      if (!files || files.length === 0) return

      // Skip if the active element is an input/textarea/contenteditable (let it handle paste directly)
      const activeElement = document.activeElement as HTMLElement | null
      if (
        activeElement?.tagName === 'TEXTAREA' ||
        activeElement?.tagName === 'INPUT' ||
        activeElement?.isContentEditable
      ) {
        return
      }

      // Prevent default paste behavior
      e.preventDefault()

      // Dispatch custom event for FreeFormInput to handle (target focused session only)
      const filesArray = Array.from(files)
      const targetSessionId = focusedSessionId ?? session.selected
      if (!targetSessionId) return
      window.dispatchEvent(new CustomEvent('craft:paste-files', {
        detail: { files: filesArray, sessionId: targetSessionId }
      }))
    }

    document.addEventListener('paste', handleGlobalPaste)
    return () => document.removeEventListener('paste', handleGlobalPaste)
  }, [focusedSessionId, session.selected])

  React.useEffect(() => {
    latestSessionListWidthRef.current = sessionListWidth
  }, [sessionListWidth])

  React.useEffect(() => {
    latestRightWorkspaceWidthRef.current = rightWorkspaceWidth
  }, [rightWorkspaceWidth])

  React.useEffect(() => {
    latestWorkspaceDirectoryWidthRef.current = workspaceDirectoryWidth
  }, [workspaceDirectoryWidth])

  React.useEffect(() => {
    storage.set(storage.KEYS.writingWorkspaceVisible, userRightWorkspaceVisible)
  }, [userRightWorkspaceVisible])

  React.useEffect(() => {
    storage.set(storage.KEYS.workspaceDirectoryVisible, workspaceDirectoryVisible)
  }, [workspaceDirectoryVisible])

  const collapseRightWorkspaceFromShell = React.useCallback(async (): Promise<boolean> => {
    pendingRightWorkspaceRevealRef.current = false
    const saved = isProjectRuntime ? await ensureNovelDocumentSavedRef.current() : await requestDocumentLeave()
    if (!saved) return false
    setConversationFileRequest(undefined)
    setRightWorkspaceMaximized(false)
    setUserRightWorkspaceVisible(false)
    return true
  }, [isProjectRuntime])

  const beginResize = React.useCallback((
    mode: 'session-list' | 'document-dock' | 'directory-dock',
    e: React.MouseEvent<HTMLDivElement>
  ) => {
    e.preventDefault()
    e.stopPropagation()
    setIsResizing(mode)

    resizeStartXRef.current = e.clientX
    resizeStartWidthRef.current = mode === 'directory-dock'
      ? latestWorkspaceDirectoryWidthRef.current
      : mode === 'document-dock'
        ? latestEffectiveRightWorkspaceWidthRef.current
        : latestSessionListWidthRef.current
    // Capture the expanded width before this drag starts so intermediate mousemoves
    // passing through valid widths (>= 320px) never clobber the pre-drag restore target.
    const preDragExpandedWidth = Math.max(RIGHT_WORKSPACE_MIN_WIDTH, resizeStartWidthRef.current)
    if (mode === 'document-dock') {
      lastExpandedRightWorkspaceWidthRef.current = preDragExpandedWidth
    }

    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const updateHandleY = (clientY: number) => {
      const handle = sessionListHandleRef.current
      if (!handle) return
      const rect = handle.getBoundingClientRect()
      setSessionListHandleY(clientY - rect.top)
    }

    let hasMoved = false
    let pendingRightCollapse: { preservableWidth: number; maxWidth: number } | null = null

    const stopDrag = () => {
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousUserSelect
      setIsResizing(null)
      setRightDragPreviewCollapse(false)
      setSessionListHandleY(null)
      document.removeEventListener('mousemove', handleMouseMove, true)
      document.removeEventListener('mouseup', handleMouseUp, true)
    }

    const commitRightWorkspaceDragCollapse = (preservableWidth: number, maxWidth: number) => {
      const restoredWidth = clampRightWorkspaceWidth(preservableWidth, maxWidth)
      lastExpandedRightWorkspaceWidthRef.current = restoredWidth
      latestRightWorkspaceWidthRef.current = restoredWidth
      setRightWorkspaceWidth(restoredWidth)
      storage.set(storage.KEYS.rightWorkspaceWidth, restoredWidth)
      stopDrag()
      void collapseRightWorkspaceFromShell()
    }

    const updateWidth = (clientX: number) => {
      hasMoved = true
      if (mode === 'directory-dock') {
        // The right-edge directory owns the left sash and widens when dragged left.
        const delta = resizeStartXRef.current - clientX
        const raw = resizeStartWidthRef.current + delta
        const nextWidth = clampDirectoryWidth(raw, latestEffectiveRightWorkspaceWidthRef.current)
        latestWorkspaceDirectoryWidthRef.current = nextWidth
        setWorkspaceDirectoryWidth(nextWidth)
        return
      }
      if (mode === 'document-dock') {
        // The unified right workspace owns the left outer sash and widens when dragged left.
        const delta = resizeStartXRef.current - clientX
        const maxWidth = getRightWorkspaceMaxWidth({
          shellWidth,
          activityRailWidth: activityRailOffset,
          navigatorWidth: visibleSessionListWidth,
        })
        const dragResult = resolveRightWorkspaceDragResize({
          startWidth: resizeStartWidthRef.current,
          dragDeltaX: delta,
          minWidth: RIGHT_WORKSPACE_MIN_WIDTH,
          maxWidth,
          collapseOvershoot: RIGHT_WORKSPACE_DRAG_COLLAPSE_OVERSHOOT,
          lastExpandedWidth: preDragExpandedWidth,
        })
        setRightDragPreviewCollapse(dragResult.previewCollapse)
        if (dragResult.shouldCollapse) {
          pendingRightCollapse = null
          commitRightWorkspaceDragCollapse(dragResult.preservableWidth, maxWidth)
          return
        }
        pendingRightCollapse = dragResult.previewCollapse
          ? { preservableWidth: dragResult.preservableWidth, maxWidth }
          : null
        const nextWidth = clampRightWorkspaceWidth(dragResult.nextWidth, maxWidth)
        latestRightWorkspaceWidthRef.current = nextWidth
        setRightWorkspaceWidth(nextWidth)
        return
      }

      const fallbackNavigatorStartX = activityRailOffset + PANEL_EDGE_INSET
      const navigatorStartX = navigatorPanelRef.current?.getBoundingClientRect().left ?? fallbackNavigatorStartX
      const newWidth = Math.min(
        Math.max(clientX - navigatorStartX - (PANEL_GAP / 2), SESSION_LIST_MIN_WIDTH),
        SESSION_LIST_MAX_WIDTH
      )
      latestSessionListWidthRef.current = newWidth
      setSessionListWidth(newWidth)
    }

    const handleMouseMove = (event: MouseEvent) => {
      event.preventDefault()
      updateWidth(event.clientX)
      updateHandleY(event.clientY)
    }

    const handleMouseUp = () => {
      if (mode === 'directory-dock') {
        storage.set(storage.KEYS.workspaceDirectoryWidth, latestWorkspaceDirectoryWidthRef.current)
      } else if (mode === 'document-dock') {
        if (pendingRightCollapse) {
          const { preservableWidth, maxWidth } = pendingRightCollapse
          pendingRightCollapse = null
          commitRightWorkspaceDragCollapse(preservableWidth, maxWidth)
          return
        }
        if (hasMoved) {
          lastExpandedRightWorkspaceWidthRef.current = Math.max(
            RIGHT_WORKSPACE_MIN_WIDTH,
            latestRightWorkspaceWidthRef.current,
          )
          storage.set(storage.KEYS.rightWorkspaceWidth, latestRightWorkspaceWidthRef.current)
        }
      } else {
        storage.set(storage.KEYS.sessionListWidth, latestSessionListWidthRef.current)
      }
      stopDrag()
    }

    updateHandleY(e.clientY)
    document.addEventListener('mousemove', handleMouseMove, true)
    document.addEventListener('mouseup', handleMouseUp, true)
  }, [activityRailOffset, collapseRightWorkspaceFromShell, shellWidth, visibleSessionListWidth])

  const effectiveSessionAtom = React.useMemo(
    () => sessionAtomFamily(effectiveSessionId ?? '__missing__'),
    [effectiveSessionId]
  )
  const effectiveSessionProcessingAtom = React.useMemo(
    () => selectAtom(effectiveSessionAtom, session => session?.isProcessing === true, Object.is),
    [effectiveSessionAtom]
  )
  const effectiveSessionFolderPathAtom = React.useMemo(
    () => selectAtom(effectiveSessionAtom, session => session?.sessionFolderPath, Object.is),
    [effectiveSessionAtom]
  )
  const effectiveSessionFileChangeKeyAtom = React.useMemo(
    () => selectAtom(effectiveSessionAtom, getNovelFileChangeActivityKey, Object.is),
    [effectiveSessionAtom]
  )
  const effectiveSessionMessageCountAtom = React.useMemo(
    () => selectAtom(effectiveSessionAtom, session => session?.messages?.length ?? 0, Object.is),
    [effectiveSessionAtom]
  )
  const effectiveSessionIsProcessing = useAtomValue(effectiveSessionProcessingAtom)
  const effectiveSessionFolderPath = useAtomValue(effectiveSessionFolderPathAtom)
  const novelFileChangeActivityKey = useAtomValue(effectiveSessionFileChangeKeyAtom)
  const effectiveSessionMessageCount = useAtomValue(effectiveSessionMessageCountAtom)
  const [diffReviewBySession, setDiffReviewBySession] = React.useState<Record<string, {
    changes: FileChange[]
    consolidated: boolean
    focusedChangeId?: string
  }>>({})
  const [conversationFileRequest, setConversationFileRequest] = React.useState<{
    sessionId: string
    path: string
    requestId?: number
  } | undefined>(undefined)
  const conversationFileRequestIdRef = React.useRef(1)

  // The working directory anchors file changes and Pi project Skill discovery.
  const activeSessionWorkingDirectory = effectiveSessionId
    ? rawEffectiveSessionMeta?.workingDirectory
    : undefined
  skillDiscoveryCwdRef.current = activeSessionWorkingDirectory || activeWorkspace?.rootPath
  const activeWritingWorkspaceRoot = isProjectRuntime
    && activeWorkspace
    ? normalizeRootPath(activeWorkspace.rootPath)
    : null

  React.useEffect(() => {
    if (!activeWritingWorkspaceRoot) { setRecoveryTarget(null); return }
    const root = activeWritingWorkspaceRoot.replace(/[\\/]+$/, '')
    const records = documentRecoveries.filter(record => {
      const path = record.path.replace(/[\\/]+$/, '')
      return path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}\\`)
    })
    const rootChanged = previousRecoveryRootRef.current !== root
    const selectedPathChanged = previousRecoverySelectedPathRef.current !== recoverySelectedPath
    const selectedDeferred = selectedPathChanged
      ? records.find(record => record.path === recoverySelectedPath && deferredRecoveryIds.has(record.id))
      : undefined
    const next = selectedDeferred ?? records.find(record => !deferredRecoveryIds.has(record.id)) ?? null
    setRecoveryTarget(current => current?.id === next?.id ? current : next)
    if (next && (rootChanged || selectedDeferred || recoveryTarget?.id !== next.id)) setRecoveryDialogVisible(true)
    if (!next) setRecoveryDialogVisible(false)
    if (selectedDeferred) setDeferredRecoveryIds(current => {
      const nextIds = new Set(current)
      nextIds.delete(selectedDeferred.id)
      return nextIds
    })
    previousRecoveryRootRef.current = root
    previousRecoverySelectedPathRef.current = recoverySelectedPath
    setRecoveryExternalChanged(false)
    setRecoveryMissing(false)
    setRecoveryDraftPresent(false)
    setRecoveryError(null)
    setRecoveryErrorKind('restore')
  }, [activeWritingWorkspaceRoot, deferredRecoveryIds, documentRecoveries, recoverySelectedPath, recoveryTarget?.id])


  const latestNovelFileChanges = React.useMemo<FileChange[]>(() => {
    const effectiveSession = store.get(effectiveSessionAtom)
    if (!effectiveSession?.messages?.length) return []

    return getLatestNovelFileChangesFromMessages({
      messages: effectiveSession.messages,
      basePath: activeSessionWorkingDirectory || effectiveSessionFolderPath,
    })
  }, [activeSessionWorkingDirectory, effectiveSessionAtom, effectiveSessionFolderPath, novelFileChangeActivityKey, store])
  const latestNovelFileChangesSignature = React.useMemo(
    () => getNovelFileChangeSignature(effectiveSessionId, latestNovelFileChanges),
    [effectiveSessionId, latestNovelFileChanges]
  )

  const novelWorkspaceCandidateRoots = React.useMemo(
    () => getNovelWorkspaceCandidateRoots({
      activeWorkspaceRootPath: activeWritingWorkspaceRoot ?? undefined,
      sessionWorkingDirectory: undefined,
    }),
    [activeWritingWorkspaceRoot]
  )
  const novelWorkspaceCandidateKey = React.useMemo(
    () => novelWorkspaceCandidateRoots.join('\0'),
    [novelWorkspaceCandidateRoots]
  )
  const [novelWorkspaceRoot, setNovelWorkspaceRoot] = React.useState<string | null>(null)
  const [novelWorkspaceFiles, setNovelWorkspaceFiles] = React.useState<NovelWorkspaceFile[]>([])
  const [novelWorkspaceDirectories, setNovelWorkspaceDirectories] = React.useState<string[]>([])
  const [catalogStatus, setCatalogStatus] = React.useState<'pending' | 'truncated' | 'complete'>('pending')
  const setNovelWorkspaceCatalogIfChanged = React.useCallback((catalog: NativeWorkspaceCatalog & { probe?: boolean }) => {
    setCatalogStatus(catalog.probe ? 'pending' : catalog.truncated ? 'truncated' : 'complete')
    setNovelWorkspaceFiles((previous) => areNovelWorkspaceFilesEqual(previous, catalog.files) ? previous : catalog.files)
    setNovelWorkspaceDirectories((previous) => (
      previous.length === catalog.directories.length
      && previous.every((directory, index) => directory === catalog.directories[index])
    ) ? previous : catalog.directories)
  }, [])
  const [catalogFailure, setCatalogFailure] = React.useState<{ rootPath: string; message: string } | null>(null)
  const [catalogRetry, setCatalogRetry] = React.useState(0)
  const [novelWorkspaceDetecting, setNovelWorkspaceDetecting] = React.useState(false)
  const [novelWorkspaceDetectionSettledKey, setNovelWorkspaceDetectionSettledKey] = React.useState<string | null>(null)
  const novelWorkspaceRootRef = React.useRef<string | null>(null)
  const novelWorkspaceCatalogCacheRef = React.useRef<Map<string, NativeWorkspaceCatalog>>(new Map())
  const novelWorkspaceLoadInFlightRef = React.useRef<Map<string, Promise<NativeWorkspaceCatalog | null>>>(new Map())
  const novelWorkspaceRefreshInFlightRef = React.useRef<Map<string, Promise<boolean>>>(new Map())
  const novelWorkspaceCatalogRevisionRef = React.useRef<Map<string, number>>(new Map())
  const novelWorkspaceLastRefreshKeyRef = React.useRef<string | null>(null)
  const ensureNovelDocumentSavedRef = React.useRef<() => Promise<boolean>>(async () => true)
  const latestNovelFileChangesSignatureRef = React.useRef('')
  latestNovelFileChangesSignatureRef.current = effectiveSessionIsProcessing ? '' : latestNovelFileChangesSignature
  const [novelProjectRenameOpen, setNovelProjectRenameOpen] = React.useState(false)
  const [novelProjectRenameValue, setNovelProjectRenameValue] = React.useState('')

  React.useEffect(() => {
    novelWorkspaceRootRef.current = novelWorkspaceRoot
  }, [novelWorkspaceRoot])

  const markNovelWorkspaceFileChangesCovered = React.useCallback((rootPath: string, signature = latestNovelFileChangesSignatureRef.current) => {
    if (!signature) return
    const refreshKey = `${rootPath}\n${signature}`
    novelWorkspaceLastRefreshKeyRef.current = refreshKey
    novelFileChangeRefreshTracker.markCompleted(refreshKey)
  }, [])

  const invalidateNovelWorkspaceCatalogRequests = React.useCallback((rawRootPath: string, preserveSnapshot = false) => {
    const rootPath = normalizeRootPath(rawRootPath)
    advanceWorkspaceCatalogRevision(novelWorkspaceCatalogRevisionRef.current, rootPath)
    if (!preserveSnapshot) novelWorkspaceCatalogCacheRef.current.delete(rootPath)
    novelWorkspaceRefreshInFlightRef.current.delete(rootPath)
    for (const loadKey of novelWorkspaceLoadInFlightRef.current.keys()) {
      if (loadKey.startsWith(`${rootPath}\n`)) {
        novelWorkspaceLoadInFlightRef.current.delete(loadKey)
      }
    }
  }, [])

  const catalogProjectLocatorsRef = React.useRef(new Map<string, string>())
  React.useLayoutEffect(() => {
    const next = new Map(workspaces.map(workspace => [workspace.id, normalizeRootPath(workspace.rootPath)]))
    for (const [id, oldRoot] of catalogProjectLocatorsRef.current) {
      if (next.get(id) === oldRoot) continue
      invalidateNovelWorkspaceCatalogRequests(oldRoot)
      const newRoot = next.get(id)
      if (newRoot) invalidateNovelWorkspaceCatalogRequests(newRoot)
    }
    catalogProjectLocatorsRef.current = next
  }, [workspaces, invalidateNovelWorkspaceCatalogRequests])

  // Each activation gets a new revision, including A → B → A. Keep the last
  // snapshot for first paint, but never join a read issued before this activation.
  React.useLayoutEffect(() => {
    for (const rootPath of novelWorkspaceCandidateRoots) {
      invalidateNovelWorkspaceCatalogRequests(rootPath, true)
    }
  }, [novelWorkspaceCandidateRoots, invalidateNovelWorkspaceCatalogRequests])

  const novelWorkspaceCandidateRootsRef = React.useRef(novelWorkspaceCandidateRoots)
  novelWorkspaceCandidateRootsRef.current = novelWorkspaceCandidateRoots

  const loadNovelWorkspaceFiles = React.useCallback(async (
    rootPath: string,
    onDetected?: (files: NovelWorkspaceFile[]) => void,
    knownNovelWorkspace = false
  ): Promise<NativeWorkspaceCatalog | null> => {
    const loadKey = `${rootPath}\n${knownNovelWorkspace ? 'known' : 'detect'}`
    const inFlight = novelWorkspaceLoadInFlightRef.current.get(loadKey)
    if (inFlight) return inFlight

    const requestRevision = readWorkspaceCatalogRevision(
      novelWorkspaceCatalogRevisionRef.current,
      rootPath,
    )
    const loadPromise = (async (): Promise<NativeWorkspaceCatalog | null> => {
      if (knownNovelWorkspace) {
        const catalog = await loadNovelWorkspaceFileTree(rootPath)
        if (readWorkspaceCatalogRevision(novelWorkspaceCatalogRevisionRef.current, rootPath) !== requestRevision) {
          return null
        }
        novelWorkspaceCatalogCacheRef.current.set(rootPath, catalog)
        return catalog
      }

      const probeResultSets = await searchNovelWorkspaceFiles(rootPath,
        NOVEL_WORKSPACE_DETECTION_QUERIES.map((query) => ({
          query,
          options: { mode: 'path' as const, includeDescendants: false },
        }))
      )
      const probeResults = probeResultSets.flatMap(resultSet => resultSet.results)
      if (readWorkspaceCatalogRevision(novelWorkspaceCatalogRevisionRef.current, rootPath) !== requestRevision) {
        return null
      }
      if (!detectNovelProjectFromSearchResults(probeResults)) return null
      const probeFiles = mapSearchResultsToNovelWorkspaceFiles(probeResults)
      onDetected?.(probeFiles)

      const catalog = await loadNovelWorkspaceFileTree(rootPath)
      if (readWorkspaceCatalogRevision(novelWorkspaceCatalogRevisionRef.current, rootPath) !== requestRevision) {
        return null
      }
      novelWorkspaceCatalogCacheRef.current.set(rootPath, catalog)
      return catalog
    })().catch(error => {
      if (novelWorkspaceCandidateRootsRef.current.includes(rootPath)
        && readWorkspaceCatalogRevision(novelWorkspaceCatalogRevisionRef.current, rootPath) === requestRevision) {
        setCatalogFailure({ rootPath, message: error instanceof Error ? error.message : String(error) })
      }
      throw error
    })

    novelWorkspaceLoadInFlightRef.current.set(loadKey, loadPromise)
    void loadPromise.finally(() => {
      if (novelWorkspaceLoadInFlightRef.current.get(loadKey) === loadPromise) {
        novelWorkspaceLoadInFlightRef.current.delete(loadKey)
      }
    }).catch(() => {})
    return loadPromise
  }, [])

  const refreshNovelWorkspaceFiles = React.useCallback(async (rootPath: string): Promise<boolean> => {
    const inFlight = novelWorkspaceRefreshInFlightRef.current.get(rootPath)
    if (inFlight) return inFlight

    const requestRevision = readWorkspaceCatalogRevision(
      novelWorkspaceCatalogRevisionRef.current,
      rootPath,
    )
    const refreshPromise = (async (): Promise<boolean> => {
      const detectLoadKey = `${rootPath}\ndetect`
      const detectInFlight = novelWorkspaceLoadInFlightRef.current.get(detectLoadKey)
      let catalog = detectInFlight
        ? await detectInFlight
        : await loadNovelWorkspaceFiles(
            rootPath,
            undefined,
            novelWorkspaceCandidateRootsRef.current.includes(rootPath)
              || rootPath === novelWorkspaceRootRef.current || novelWorkspaceCatalogCacheRef.current.has(rootPath)
          )
      if (!catalog && detectInFlight) {
        catalog = await loadNovelWorkspaceFiles(rootPath, undefined, true)
      }
      if (!catalog) return false
      if (readWorkspaceCatalogRevision(novelWorkspaceCatalogRevisionRef.current, rootPath) !== requestRevision) {
        return false
      }
      // A request belongs to the current candidate, even between render and the
      // root-state effect. An old refresh must never publish into a new Project.
      if (!novelWorkspaceCandidateRootsRef.current.includes(rootPath)) return false

      setNovelWorkspaceRoot(rootPath)
      setNovelWorkspaceCatalogIfChanged(catalog)
      setCatalogFailure(previous => previous?.rootPath === rootPath ? null : previous)
      return true
    })()

    novelWorkspaceRefreshInFlightRef.current.set(rootPath, refreshPromise)
    void refreshPromise.finally(() => {
      if (novelWorkspaceRefreshInFlightRef.current.get(rootPath) === refreshPromise) {
        novelWorkspaceRefreshInFlightRef.current.delete(rootPath)
      }
    }).catch(() => {})
    return refreshPromise
  }, [loadNovelWorkspaceFiles, setNovelWorkspaceCatalogIfChanged])

  const refreshNovelWorkspaceFilesAfterMutation = React.useCallback((rootPath: string): Promise<boolean> => {
    invalidateNovelWorkspaceCatalogRequests(rootPath)
    return refreshNovelWorkspaceFiles(rootPath).catch((error) => {
      console.warn('[AppShell] Failed to refresh workspace catalog after a confirmed mutation:', error)
      return false
    })
  }, [invalidateNovelWorkspaceCatalogRequests, refreshNovelWorkspaceFiles])

  const handleSubmitNovelProjectRename = React.useCallback(() => {
    const nextName = novelProjectRenameValue.trim()
    if (!activeProjectId || !onRenameProject || !nextName) return
    setNovelProjectRenameOpen(false)
    void onRenameProject(activeProjectId, nextName)
  }, [activeProjectId, novelProjectRenameValue, onRenameProject])

  const isDesktopViewportForRightWorkspace = shouldResolveInitialShellLayoutWidths(shellWidth, MOBILE_THRESHOLD)
  const measuredRightWorkspaceShellWidth = isDesktopViewportForRightWorkspace
    ? shellWidth
    : Math.max(typeof window !== 'undefined' ? window.innerWidth : 1440, 1280)
  const rightWorkspaceLayout = resolveResponsiveRightWorkspaceLayout({
    shellWidth: measuredRightWorkspaceShellWidth,
    activityRailWidth: activityRailOffset,
    sessionListWidth: rightWorkspaceMaximized ? 0 : visibleSessionListWidth,
    panelGap: showActivityRail ? 0 : PANEL_GAP,
    chatMinWidth: WRITING_ASSISTANT_MIN_WIDTH,
    rightPaneDesiredWidth: rightWorkspaceWidth,
    rightPaneMinWidth: RIGHT_WORKSPACE_MIN_WIDTH,
    directoryDesiredWidth: workspaceDirectoryWidth,
    directoryMinWidth: WORKSPACE_DIRECTORY_MIN_WIDTH,
    splitMinWidth: RIGHT_WORKSPACE_TWO_COLUMN_MIN_WIDTH,
    widthModel: 'outer-total',
    userRightPaneVisible: userRightWorkspaceVisible,
    userDirectoryVisible: workspaceDirectoryVisible,
    isMaximized: rightWorkspaceMaximized,
  })
  const rightWorkspaceVisible = rightWorkspaceLayout.rightPaneVisible
  const rightWorkspaceEffectiveWidth = rightWorkspaceLayout.totalRightWidth
  latestEffectiveRightWorkspaceWidthRef.current = rightWorkspaceVisible ? rightWorkspaceEffectiveWidth : rightWorkspaceWidth
  latestRightWorkspaceVisibleRef.current = rightWorkspaceVisible

  React.useLayoutEffect(() => {
    if (!pendingRightWorkspaceRevealRef.current) return
    if (!userRightWorkspaceVisible) {
      pendingRightWorkspaceRevealRef.current = false
      return
    }
    if (isAutoCompact) return
    if (rightWorkspaceLayout.rightPaneAutoCollapsed) {
      pendingRightWorkspaceRevealRef.current = false
      setRightWorkspaceMaximized(true)
      return
    }
    // Keep the one-shot reveal guard across the current frame's ResizeObserver + paint
    // step (rAF runs before ResizeObserver in the rendering loop) so an immediate
    // viewport shrink completes the open request without hijacking later narrowing.
    let cancelled = false
    let innerRafId = 0
    const outerRafId = window.requestAnimationFrame(() => {
      if (cancelled) return
      innerRafId = window.requestAnimationFrame(() => {
        if (!cancelled) pendingRightWorkspaceRevealRef.current = false
      })
    })
    return () => {
      cancelled = true
      window.cancelAnimationFrame(outerRafId)
      window.cancelAnimationFrame(innerRafId)
    }
  }, [
    isAutoCompact,
    rightWorkspaceLayout.rightPaneAutoCollapsed,
    rightWorkspaceLayout.yieldStage,
    userRightWorkspaceVisible,
  ])

  // Reuse a warm snapshot before paint rather than leaving a loading frame for
  // the passive effect. Fresh enumeration stays asynchronous and revision guarded.
  React.useLayoutEffect(() => {
    if (novelWorkspaceCandidateRoots.length === 0) {
      setNovelWorkspaceDetecting(false)
      setNovelWorkspaceDetectionSettledKey(null)
      setNovelWorkspaceRoot(null)
      setNovelWorkspaceFiles([])
      setNovelWorkspaceDirectories([])
      setCatalogStatus('pending')
      return
    }

    const nextCandidateRoots = new Set(novelWorkspaceCandidateRoots)
    const currentNovelWorkspaceRoot = novelWorkspaceRootRef.current
    const shouldKeepWorkspaceChromeWhileDetecting = !currentNovelWorkspaceRoot || !nextCandidateRoots.has(currentNovelWorkspaceRoot)
    setNovelWorkspaceDetecting(shouldKeepWorkspaceChromeWhileDetecting)

    if (currentNovelWorkspaceRoot && !nextCandidateRoots.has(currentNovelWorkspaceRoot)) {
      setNovelWorkspaceRoot(null)
      setNovelWorkspaceFiles([])
      setNovelWorkspaceDirectories([])
      setCatalogStatus('pending')
    }

    if (!rightWorkspaceVisible) {
      setNovelWorkspaceDetecting(false)
      return
    }

    let cancelled = false

    async function detectNovelWorkspace(): Promise<void> {
      const fileChangesSignature = latestNovelFileChangesSignatureRef.current
      for (const rootPath of novelWorkspaceCandidateRoots) {
        const cachedNovelWorkspaceCatalog = novelWorkspaceCatalogCacheRef.current.get(rootPath)
        const knownWritingWorkspaceRoot = rootPath === normalizeRootPath(activeWritingWorkspaceRoot ?? '')
        if (cachedNovelWorkspaceCatalog) {
          setNovelWorkspaceRoot(rootPath)
          setNovelWorkspaceCatalogIfChanged(cachedNovelWorkspaceCatalog)
          setNovelWorkspaceDetectionSettledKey(novelWorkspaceCandidateKey)
          setNovelWorkspaceDetecting(false)
          // Paint the existing snapshot immediately, then check disk through the
          // same authorized loader and in-flight/revision guards. Other windows
          // and external tools can have changed this Project while it was away.
          window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
            if (cancelled) return
            void refreshNovelWorkspaceFiles(rootPath).then(refreshed => {
              if (refreshed) markNovelWorkspaceFileChangesCovered(rootPath, fileChangesSignature)
            }).catch(() => {})
          }))
          return
        }

        try {
          const detectionRevision = readWorkspaceCatalogRevision(
            novelWorkspaceCatalogRevisionRef.current,
            rootPath,
          )
          const catalog = await loadNovelWorkspaceFiles(
            rootPath,
            cachedNovelWorkspaceCatalog
              ? undefined
              : (probeFiles) => {
                  if (cancelled) return
                  setNovelWorkspaceRoot(rootPath)
                  setNovelWorkspaceCatalogIfChanged({ files: probeFiles, directories: [], probe: true })
                  setNovelWorkspaceDetectionSettledKey(novelWorkspaceCandidateKey)
                  setNovelWorkspaceDetecting(false)
                },
            knownWritingWorkspaceRoot || Boolean(cachedNovelWorkspaceCatalog)
          )
          if (cancelled) return
          if (readWorkspaceCatalogRevision(novelWorkspaceCatalogRevisionRef.current, rootPath) !== detectionRevision) {
            setNovelWorkspaceDetectionSettledKey(novelWorkspaceCandidateKey)
            setNovelWorkspaceDetecting(false)
            return
          }

          if (catalog) {
            setCatalogFailure(null)
            setNovelWorkspaceRoot(rootPath)
            setNovelWorkspaceCatalogIfChanged(catalog)
            setNovelWorkspaceDetectionSettledKey(novelWorkspaceCandidateKey)
            setNovelWorkspaceDetecting(false)
            markNovelWorkspaceFileChangesCovered(rootPath, fileChangesSignature)
            return
          }
        } catch {
          if (cancelled) return
          if (rootPath === currentNovelWorkspaceRoot) {
            // A failed refresh must keep the mounted editor and its unsaved buffer.
            setNovelWorkspaceDetectionSettledKey(novelWorkspaceCandidateKey)
            setNovelWorkspaceDetecting(false)
            return
          }
        }
      }

      setNovelWorkspaceRoot(null)
      setNovelWorkspaceFiles([])
      setNovelWorkspaceDirectories([])
      setCatalogStatus('pending')
      setNovelWorkspaceDetectionSettledKey(novelWorkspaceCandidateKey)
      setNovelWorkspaceDetecting(false)
    }

    void detectNovelWorkspace()

    return () => {
      cancelled = true
    }
  }, [catalogRetry, activeWritingWorkspaceRoot, loadNovelWorkspaceFiles, markNovelWorkspaceFileChangesCovered, novelWorkspaceCandidateKey, novelWorkspaceCandidateRoots, rightWorkspaceVisible, refreshNovelWorkspaceFiles, setNovelWorkspaceCatalogIfChanged])

  React.useEffect(() => {
    if (!novelWorkspaceRoot || !latestNovelFileChangesSignature || !novelWorkspaceCandidateRootsRef.current.includes(novelWorkspaceRoot)) return
    if (effectiveSessionIsProcessing) {
      // Never publish a partial turn as the final snapshot. Only admit paths
      // confirmed by the scoped directory read, not paths from tool arguments.
      const root = novelWorkspaceRoot
      const revision = readWorkspaceCatalogRevision(novelWorkspaceCatalogRevisionRef.current, root)
      let cancelled = false
      const timer = window.setTimeout(async () => {
        try {
          const next = await loadNovelWorkspaceFileTree(root)
          if (cancelled || novelWorkspaceRootRef.current !== root ||
              readWorkspaceCatalogRevision(novelWorkspaceCatalogRevisionRef.current, root) !== revision) return
          const current = novelWorkspaceCatalogCacheRef.current.get(root)
          if (!current) return
          const catalog = { ...mergeNewWorkspacePaths(current, next), truncated: current.truncated || next.truncated }
          novelWorkspaceCatalogCacheRef.current.set(root, catalog)
          setNovelWorkspaceCatalogIfChanged(catalog)
        } catch (error) {
          console.warn('[AppShell] Failed to check for new files:', error)
        }
      }, 250)
      return () => { cancelled = true; window.clearTimeout(timer) }
    }

    const refreshKey = `${novelWorkspaceRoot}\n${latestNovelFileChangesSignature}`
    if (novelWorkspaceLastRefreshKeyRef.current === refreshKey) return
    if (novelFileChangeRefreshTracker.hasCompleted(refreshKey)) return
    if (novelFileChangeRefreshTracker.isPending(refreshKey)) return

    const timeoutId = window.setTimeout(() => {
      if (novelFileChangeRefreshTracker.hasCompleted(refreshKey)) return
      if (!novelFileChangeRefreshTracker.beginPending(refreshKey)) return
      void refreshNovelWorkspaceFilesAfterMutation(novelWorkspaceRoot).then((refreshed) => {
        if (refreshed) {
          markNovelWorkspaceFileChangesCovered(novelWorkspaceRoot, latestNovelFileChangesSignature)
        }
      }).finally(() => {
        novelFileChangeRefreshTracker.finishPending(refreshKey)
      })
    }, 250)

    return () => {
      window.clearTimeout(timeoutId)
    }
  }, [
    effectiveSessionIsProcessing,
    novelFileChangeActivityKey,
    setNovelWorkspaceCatalogIfChanged,
    latestNovelFileChangesSignature,
    markNovelWorkspaceFileChangesCovered,
    novelWorkspaceRoot,
    refreshNovelWorkspaceFilesAfterMutation,
  ])

  const novelWorkspaceCandidateRootSet = React.useMemo(
    () => new Set(novelWorkspaceCandidateRoots),
    [novelWorkspaceCandidateRoots]
  )
  const novelWorkspaceRootMatchesCandidates = !!novelWorkspaceRoot && novelWorkspaceCandidateRootSet.has(novelWorkspaceRoot)
  const hasStaleNovelWorkspaceRoot = !!novelWorkspaceRoot && novelWorkspaceCandidateRoots.length > 0 && !novelWorkspaceRootMatchesCandidates
  const hasUnsettledNovelWorkspaceCandidates = novelWorkspaceCandidateRoots.length > 0 && novelWorkspaceDetectionSettledKey !== novelWorkspaceCandidateKey
  const [rightWorkspaceTabsByScope, setRightWorkspaceTabsByScope] = useAtom(rightWorkspaceTabsByScopeAtom)
  const [rightWorkspaceCapabilityByScope, setRightWorkspaceCapabilityByScope] = useAtom(rightWorkspaceCapabilityByScopeAtom)
  const isFreeConversationRuntime = activeWorkspaceId === FREE_CONVERSATION_WORKSPACE_ID
  const isWorkspaceContentRoute = isWritingNavigation(navState) || isSessionsNavigation(navState)

  const isRightWorkspaceMaximized = Boolean(
    rightWorkspaceMaximized
      && !isAutoCompact
      && isWorkspaceContentRoute
      && rightWorkspaceVisible
      && (isProjectRuntime || isFreeConversationRuntime),
  )
  const isWideRightWorkspace = rightWorkspaceLayout.canDockDirectory
  const clampedDirectoryWidth = clampDirectoryWidth(
    workspaceDirectoryWidth,
    Math.max(RIGHT_WORKSPACE_MIN_WIDTH, rightWorkspaceEffectiveWidth),
  )
  const overlayDirectoryWidth = getNarrowOverlayDirectoryWidth(
    clampedDirectoryWidth,
    Math.max(RIGHT_WORKSPACE_MIN_WIDTH, rightWorkspaceEffectiveWidth),
  )

  // Project chats retain the project navigator; Free Conversations never mount project chrome.
  const showWritingWorkspaceShell = isProjectRuntime
    && isWorkspaceContentRoute
  // The manuscript is a column of its own, not a surface the navigator lends out.
  // Gating it on the writing route made opening a new conversation replace the
  // document with the conversation list — the one thing a writing session cannot
  // afford to lose. Presence follows the workspace, never the route; the route
  // only decides what is shown *inside* each column.
  const showWritingDocumentSurface = showWritingWorkspaceShell
  const showEmptyProjectSession = shouldUseEmptyProjectStarterLayout({
    isSessionsRoute: isSessionsNavigation(navState),
    fileCount: novelWorkspaceFiles.length,
    directoryCount: novelWorkspaceDirectories.length,
    loadedMessageCount: effectiveSessionMessageCount,
    persistedMessageCount: rawEffectiveSessionMeta?.messageCount,
    lastFinalMessageId: rawEffectiveSessionMeta?.lastFinalMessageId,
  })
  // Optional callbacks are capability contracts: only claim the embedded review
  // when the desktop right workspace can actually render it. ChatDisplay owns the compact fallback.
  const canPresentConversationDiffInWorkspace = !isAutoCompact
    && isWorkspaceContentRoute
    && ((showWritingDocumentSurface && !showEmptyProjectSession) || (isFreeConversationRuntime && Boolean(effectiveSessionId)))
  const showNovelWorkspaceSidebar = novelWorkspaceRootMatchesCandidates
  const showNovelDocumentNavigator = showWritingDocumentSurface && showNovelWorkspaceSidebar
  const showNovelWorkspacePending = showWritingDocumentSurface && (
    novelWorkspaceDetecting
    || hasStaleNovelWorkspaceRoot
    || (!showNovelWorkspaceSidebar && hasUnsettledNovelWorkspaceCandidates)
  )
  const showNovelWorkspaceUnavailable = showWritingDocumentSurface
    && activeWritingWorkspaceRoot !== null
    && !showNovelWorkspaceSidebar
    && !showNovelWorkspacePending
  const reviewableNovelFileChanges = React.useMemo(
    () => normalizeNovelFileChangePaths(latestNovelFileChanges, novelWorkspaceRoot, novelWorkspaceFiles),
    [latestNovelFileChanges, novelWorkspaceFiles, novelWorkspaceRoot]
  )
  const novelWorkspaceFileByPath = React.useMemo(
    () => new Map(novelWorkspaceFiles.map(file => [file.path, file])),
    [novelWorkspaceFiles]
  )
  const projectScopeKey = novelWorkspaceRoot ? getProjectScopeKey(novelWorkspaceRoot) : null
  const novelDocumentTabs = React.useMemo<NovelDocumentTabsState>(
    () => getScopedTabs(rightWorkspaceTabsByScope, projectScopeKey, novelWorkspaceRoot),
    [novelWorkspaceRoot, projectScopeKey, rightWorkspaceTabsByScope],
  )
  const setNovelDocumentTabs = React.useCallback<React.Dispatch<React.SetStateAction<NovelDocumentTabsState>>>(
    (update) => {
      const root = novelWorkspaceRootRef.current
      if (!root) return
      const scopeKey = getProjectScopeKey(root)
      setRightWorkspaceTabsByScope((previous) => {
        const current = getScopedTabs(previous, scopeKey, root)
        const next = typeof update === 'function' ? update(current) : update
        if (next === current) return previous
        return { ...previous, [scopeKey]: next }
      })
    },
    [setRightWorkspaceTabsByScope],
  )
  const selectedNovelFilePath = novelDocumentTabs.activePath

  React.useEffect(() => {
    if (!projectScopeKey || !novelWorkspaceRoot || !showNovelWorkspaceSidebar) return
    if (rightWorkspaceTabsByScope[projectScopeKey]) {
      storage.set(storage.KEYS.lastProjectDocument, selectedNovelFilePath, projectScopeKey)
      return
    }
    const path = storage.get<string | null>(storage.KEYS.lastProjectDocument, null, projectScopeKey)
    if (!path || !isTextDocumentPath(path)) return
    if (!novelWorkspaceFileByPath.has(path)) {
      // The initial search probe and truncated catalogs cannot establish absence.
      if (catalogStatus === 'complete') {
        storage.remove(storage.KEYS.lastProjectDocument, projectScopeKey)
      }
      return
    }
    setRightWorkspaceTabsByScope(current => current[projectScopeKey] ? current : openScopedTab(current, projectScopeKey, novelWorkspaceRoot, path))
  }, [projectScopeKey, novelWorkspaceRoot, showNovelWorkspaceSidebar, rightWorkspaceTabsByScope,
    selectedNovelFilePath, novelWorkspaceFileByPath, catalogStatus, setRightWorkspaceTabsByScope])

  React.useEffect(() => {
    setNarrowProjectDirectoryOverride(null)
  }, [isWideRightWorkspace, novelWorkspaceRoot])

  React.useEffect(() => {
    if (!novelWorkspaceRoot) return

    const syncWorkspaceTreeFromDisk = (): void => {
      void refreshNovelWorkspaceFilesAfterMutation(novelWorkspaceRoot)
      // The catalog carries no mtime, so the open document re-reads itself; a dirty draft is kept and only flagged as a conflict.
      setNovelDocumentReloadVersion(version => version + 1)
    }
    const handleVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') syncWorkspaceTreeFromDisk()
    }

    window.addEventListener('focus', syncWorkspaceTreeFromDisk)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      window.removeEventListener('focus', syncWorkspaceTreeFromDisk)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [novelWorkspaceRoot, refreshNovelWorkspaceFilesAfterMutation])

  const selectedNovelFile = React.useMemo(() => {
    const canResolveSelectedNovelFile = showNovelWorkspaceSidebar || showNovelWorkspacePending
    if (!canResolveSelectedNovelFile) return undefined
    if (!selectedNovelFilePath) return undefined

    const listedFile = novelWorkspaceFileByPath.get(selectedNovelFilePath)
    if (listedFile) return listedFile

    if (novelWorkspaceRoot && isNovelWorkspaceFilePathInRoot(selectedNovelFilePath, novelWorkspaceRoot)) {
      return {
        path: selectedNovelFilePath,
        relativePath: getNovelWorkspaceRelativePath(selectedNovelFilePath, novelWorkspaceRoot),
      }
    }

    return undefined
  }, [novelWorkspaceFileByPath, novelWorkspaceRoot, selectedNovelFilePath, showNovelWorkspacePending, showNovelWorkspaceSidebar])

  // Preserve opened tabs across project switches, session switches, and Skills/Sources/Automations routes.
  // Project tabs are keyed by root in rightWorkspaceTabsByScopeAtom.

  const openNovelFiles = React.useMemo(
    () => novelDocumentTabs.paths.flatMap((path): NovelWorkspaceFile[] => {
      const listedFile = novelWorkspaceFileByPath.get(path)
      if (listedFile) return [listedFile]
      if (!novelWorkspaceRoot || !isNovelWorkspaceFilePathInRoot(path, novelWorkspaceRoot)) return []
      return [{
        path,
        relativePath: getNovelWorkspaceRelativePath(path, novelWorkspaceRoot),
      }]
    }),
    [novelDocumentTabs.paths, novelWorkspaceFileByPath, novelWorkspaceRoot],
  )

  const [novelSearchTarget, setNovelSearchTarget] = React.useState<(DocumentSearchRequest & { path: string; scopeKey: string }) | null>(null)
  React.useEffect(() => {
    // Switching projects hides the tab. Closing, deleting or moving it retires the search.
    if (novelSearchTarget && !rightWorkspaceTabsByScope[novelSearchTarget.scopeKey]?.paths.includes(novelSearchTarget.path)) {
      setNovelSearchTarget(null)
    }
  }, [novelSearchTarget, rightWorkspaceTabsByScope])
  const [novelDocumentReloadVersion, setNovelDocumentReloadVersion] = React.useState(0)
  // One draft per file; the view is only how it is shown. Markdown opens in the writing view.
  const [novelSourceViewPaths, setNovelSourceViewPaths] = React.useState<ReadonlySet<string>>(() => new Set())
  const selectedNovelDocumentPath = selectedNovelFile && isTextDocumentPath(selectedNovelFile.path)
    ? selectedNovelFile.path
    : null
  React.useEffect(() => {
    setRecoverySelectedPath(selectedNovelDocumentPath)
  }, [selectedNovelDocumentPath])
  const selectedNovelDocumentView: WritingDocumentView = selectedNovelDocumentPath
    && canWriteInRichText(selectedNovelDocumentPath)
    && !novelSourceViewPaths.has(selectedNovelDocumentPath)
    ? 'writing'
    : 'source'
  const documentPositions = activeWorkspaceId ? positionsForWorkspace(activeWorkspaceId) : undefined
  const novelDocumentEditorRef = React.useRef<NovelDocumentEditorPanelHandle>(null)
  const latestNovelDocumentPathRef = React.useRef<string | null>(null)
  const novelDocumentSwitchStartRef = React.useRef<{ filePath: string; startedAt: number } | null>(null)

  React.useEffect(() => {
    latestNovelDocumentPathRef.current = selectedNovelDocumentPath
  }, [selectedNovelDocumentPath])

  const {
    model: selectedNovelDocumentModel,
    state: selectedNovelDocumentState,
    flush: flushSelectedNovelDocument,
    save: saveSelectedNovelDocument,
    reload: reloadSelectedNovelDocument,
    isDirty: isCurrentNovelDocumentDirty,
    handleEditorChanged: handleNovelDocumentChanged,
  } = useWritingDocument({
    workspaceId: activeWorkspaceId ?? null,
    path: selectedNovelDocumentPath,
    view: selectedNovelDocumentView,
    refresh: `${selectedNovelFile?.modifiedAt ?? ''}:${novelDocumentReloadVersion}`,
    editorRef: novelDocumentEditorRef,
    snapshotBlockedMessage: t(
      'writing.snapshotSaveBlocked',
      '无法读取编辑器中的最新内容，请重试保存。'
    ),
    onLoaded: (filePath, content, durationMs) => {
      rendererPerf.recordNovelDocumentEvent({ filePath, phase: 'readFile', durationMs, contentLength: content.length })
      const switchStart = novelDocumentSwitchStartRef.current
      if (switchStart?.filePath !== filePath) return
      novelDocumentSwitchStartRef.current = null
      rendererPerf.recordNovelDocumentEvent({
        filePath,
        phase: 'readyAfterRead',
        durationMs: performance.now() - switchStart.startedAt,
      })
      window.requestAnimationFrame(() => {
        if (latestNovelDocumentPathRef.current !== filePath) return
        rendererPerf.recordNovelDocumentEvent({
          filePath,
          phase: 'paintAfterRead',
          durationMs: performance.now() - switchStart.startedAt,
        })
      })
    },
  })

  React.useLayoutEffect(() => {
    if (requestedCompact === isAutoCompact) return
    // Capture the live editor before the layout moves it between dock and dialog.
    // Autosave keeps its normal cadence; the new surface receives the unsaved text.
    // Retry the pending layout change when the editor snapshot becomes readable again.
    if (!flushSelectedNovelDocument()) return
    // A desktop-width rail would leave the compact conversation only a few characters wide.
    if (requestedCompact) setIsActivityRailVisible(false)
    if (requestedCompact || latestConversationFileRequestTargetRef.current !== 'desktop') {
      setConversationFileRequest(undefined)
    }
    setIsAutoCompact(requestedCompact)
  }, [requestedCompact, isAutoCompact, flushSelectedNovelDocument, selectedNovelDocumentState?.snapshotError])

  const novelDocumentDirty = !!selectedNovelDocumentState
    && selectedNovelDocumentState.content !== selectedNovelDocumentState.baseline
  const {
    expandedFolders, workspaceFileTreeRef, handleWorkspaceTreeExpandedChange, expandWorkspaceTreeDirectory,
    workspaceCreateEntryTarget, setWorkspaceCreateEntryTarget,
    workspaceCreateEntryValue, setWorkspaceCreateEntryValue, workspaceCreatingEntry,
    openWorkspaceCreateEntryDialog, handleSubmitWorkspaceCreateEntry, handleImportNovelFiles,
    handleMoveNovelWorkspaceEntry, handleRenameNovelWorkspaceEntry, handleDeleteNovelWorkspaceEntry,
  } = useWritingWorkspaceState({
    activeWorkspaceId, novelWorkspaceRoot, novelWorkspaceFiles, novelWorkspaceDirectories,
    setNovelWorkspaceFiles, setNovelWorkspaceDirectories, setNovelDocumentTabs,
    selectedNovelFilePath, isCurrentNovelDocumentDirty, ensureNovelDocumentSavedRef,
    invalidateNovelWorkspaceCatalogRequests, refreshNovelWorkspaceFilesAfterMutation,
    onCreatedDocumentOpened: (path) => setNovelSearchTarget(current => current?.path === path ? null : current),
  })

  const ensureNovelDocumentSaved = React.useCallback(async (sending = false): Promise<boolean> => {
    // The Project draft saves silently; other open documents go through the shared leave gate.
    if (!await saveSelectedNovelDocument()) {
      const state = selectedNovelDocumentModel?.state
      const error = state?.error ?? state?.saveFailure?.message
      toast.error(sending ? t('textDocument.notSent') : t('writing.autoSaveFailed', 'Failed to save document'), {
        description: state?.snapshotError ?? (error ? documentErrorMessage(t, error, true) : undefined),
      })
      return false
    }
    const ready = await requestDocumentLeave()
    if (!ready && sending) toast.error(t('textDocument.notSent'))
    return ready
  }, [saveSelectedNovelDocument, selectedNovelDocumentModel, t])
  ensureNovelDocumentSavedRef.current = ensureNovelDocumentSaved

  /** Returns false when `automatic` is set and opening would cover the conversation; nothing changes then. */
  const revealRightWorkspace = React.useCallback((options?: { preserveMaximized?: boolean; automatic?: boolean }): boolean => {
    // Read live DOM geometry first so an immediate open right after a window resize
    // never relies on an older ResizeObserver-driven React state snapshot.
    const liveShellWidth = syncShellWidth()
    const liveCompact = liveShellWidth > 0 ? liveShellWidth < MOBILE_THRESHOLD : isAutoCompactRef.current
    if (liveCompact) return true
    if (activeWritingWorkspaceRoot && !novelWorkspaceCatalogCacheRef.current.has(activeWritingWorkspaceRoot)) {
      void loadNovelWorkspaceFiles(activeWritingWorkspaceRoot, undefined, true).catch(() => {})
    }
    const isLiveDesktopViewport = shouldResolveInitialShellLayoutWidths(liveShellWidth, MOBILE_THRESHOLD)
    const measuredLiveShellWidth = isLiveDesktopViewport
      ? liveShellWidth
      : Math.max(typeof window !== 'undefined' ? window.innerWidth : 1440, 1280)
    const livePanelGap = showActivityRail ? 0 : PANEL_GAP
    const liveMainAreaWidth = Math.max(
      0,
      measuredLiveShellWidth
        - latestActivityRailOffsetRef.current
        - latestVisibleSessionListWidthRef.current
        - livePanelGap,
    )
    const availableRightBudget = liveMainAreaWidth
      - WRITING_ASSISTANT_MIN_WIDTH
      - livePanelGap
    const coversConversation = availableRightBudget < RIGHT_WORKSPACE_MIN_WIDTH
    if (options?.automatic && coversConversation && !latestRightWorkspaceVisibleRef.current) return false
    setUserRightWorkspaceVisible(true)
    if (coversConversation) {
      pendingRightWorkspaceRevealRef.current = false
      setRightWorkspaceMaximized(true)
    } else if (!options?.preserveMaximized || !latestRightWorkspaceVisibleRef.current) {
      pendingRightWorkspaceRevealRef.current = true
      setRightWorkspaceMaximized(false)
    } else {
      pendingRightWorkspaceRevealRef.current = false
    }
    return true
  }, [activeWritingWorkspaceRoot, loadNovelWorkspaceFiles, showActivityRail, syncShellWidth])

  const handleSelectNovelFile = React.useCallback(async (
    file: NovelWorkspaceFile,
    openMode: NovelDocumentOpenMode = 'append',
    origin: 'open' | 'tab' = 'open',
  ): Promise<boolean> => {
    const liveShellWidth = syncShellWidth()
    const liveCompact = liveShellWidth > 0 ? liveShellWidth < MOBILE_THRESHOLD : isAutoCompactRef.current
    if (liveCompact) setCompactWorkspaceRoot(novelWorkspaceRoot ?? activeWritingWorkspaceRoot)
    const root = novelWorkspaceRoot ?? activeWritingWorkspaceRoot
    if (file.path === selectedNovelFilePath) {
      if (origin === 'open') setNovelSearchTarget(null)
      setNarrowProjectDirectoryOverride(null)
      if (root) {
        const scopeKey = getProjectScopeKey(root)
        setRightWorkspaceCapabilityByScope(previous => (
          previous[scopeKey] === 'files' ? previous : { ...previous, [scopeKey]: 'files' }
        ))
      }
      revealRightWorkspace({ preserveMaximized: true })
      return true
    }

    const switchStartedAt = performance.now()
    const saveStartedAt = performance.now()
    const saved = await ensureNovelDocumentSaved()
    rendererPerf.recordNovelDocumentEvent({
      filePath: selectedNovelFilePath ?? file.path,
      phase: 'saveBeforeSwitch',
      durationMs: performance.now() - saveStartedAt,
    })
    if (!saved) return false
    if (origin === 'open') setNovelSearchTarget(null)
    setNarrowProjectDirectoryOverride(null)

    novelDocumentSwitchStartRef.current = {
      filePath: file.path,
      startedAt: switchStartedAt,
    }
    if (root) {
      const scopeKey = getProjectScopeKey(root)
      setRightWorkspaceCapabilityByScope(previous => (
        previous[scopeKey] === 'files' ? previous : { ...previous, [scopeKey]: 'files' }
      ))
      setRightWorkspaceTabsByScope(previous => openScopedTab(
        previous,
        scopeKey,
        root,
        file.path,
        openMode,
      ))
    }
    revealRightWorkspace({ preserveMaximized: true })
    rendererPerf.recordNovelDocumentEvent({
      filePath: file.path,
      phase: 'select',
      durationMs: performance.now() - switchStartedAt,
    })
    return true
  }, [
    activeWritingWorkspaceRoot,
    ensureNovelDocumentSaved,
    novelWorkspaceRoot,
    revealRightWorkspace,
    selectedNovelFilePath,
    setRightWorkspaceCapabilityByScope,
    setRightWorkspaceTabsByScope,
    syncShellWidth,
  ])

  const handleSelectNovelFileByPath = React.useCallback(async (filePath: string | null, target?: DocumentSearchTarget) => {
    if (!filePath) return
    const root = novelWorkspaceRoot ?? activeWritingWorkspaceRoot
    const file = novelWorkspaceFileByPath.get(filePath)
      ?? (root && isNovelWorkspaceFilePathInRoot(filePath, root)
        ? { path: filePath, relativePath: getNovelWorkspaceRelativePath(filePath, root) }
        : undefined)
    if (!file) {
      onOpenFile(filePath)
      return
    }
    // A clean open editor may have changed on disk since the previous search.
    // Reuse its loader; unsaved edits remain the current source of truth.
    const refreshCleanDocument = !!target && filePath === selectedNovelDocumentPath && !isCurrentNovelDocumentDirty()
    const selected = await handleSelectNovelFile(file)
    if (selected && refreshCleanDocument) {
      setNovelDocumentReloadVersion(version => version + 1)
    }
    if (selected) setNovelSearchTarget(target && root ? {
      ...target,
      path: filePath,
      scopeKey: getProjectScopeKey(root),
      // Completion belongs to this search across editor remounts and view changes.
      onResult: (result, source) => setNovelSearchTarget(current => {
        if (current?.requestId !== target.requestId) return current
        return { ...current, result: { ...result, source } }
      }),
    } : null)
    if (selected && !isWritingNavigation(navState) && !isSessionsNavigation(navState)) {
      onOpenWritingWorkspace()
    }
  }, [activeWritingWorkspaceRoot, handleSelectNovelFile, isCurrentNovelDocumentDirty, navState, novelWorkspaceFileByPath, novelWorkspaceRoot, onOpenFile, onOpenWritingWorkspace, selectedNovelDocumentPath])

  const handleCloseNovelFileTab = React.useCallback(async (filePath: string) => {
    if (filePath !== selectedNovelFilePath) {
      setNovelDocumentTabs(current => closeNovelDocumentTab(current, filePath))
      return
    }

    if (!await ensureNovelDocumentSaved()) return
    const nextTabs = closeNovelDocumentTab(novelDocumentTabs, filePath)
    if (nextTabs.activePath) {
      novelDocumentSwitchStartRef.current = {
        filePath: nextTabs.activePath,
        startedAt: performance.now(),
      }
    }
    setNovelDocumentTabs(nextTabs)
  }, [ensureNovelDocumentSaved, novelDocumentTabs, selectedNovelFilePath, setNovelDocumentTabs])

  const waitForRecoveryDocument = React.useCallback(async (model: DocumentModel): Promise<boolean> => {
    const deadline = Date.now() + 5000
    while (model.state.loading && Date.now() < deadline) await new Promise(resolve => window.setTimeout(resolve, 25))
    return !model.state.loading
  }, [])
  const restoreDocumentRecovery = React.useCallback(async (allowExternal: boolean) => {
    const recovery = recoveryTarget
    if (!recovery || recoveryBusy) return
    if (recovery.path === selectedNovelDocumentPath) {
      if (!flushSelectedNovelDocument()) {
        setRecoveryDraftPresent(true)
        setRecoveryError(null)
        setRecoveryErrorKind('restore')
        return
      }
      if (selectedNovelDocumentModel && (selectedNovelDocumentModel.state.content !== selectedNovelDocumentModel.state.baseline || selectedNovelDocumentModel.state.conflict)) {
        setRecoveryDraftPresent(true)
        setRecoveryError(null)
        setRecoveryErrorKind('restore')
        return
      }
    }
    setRecoveryBusy(true)
    setRecoveryError(null)
    setRecoveryErrorKind('restore')
    try {
      let disk: Awaited<ReturnType<typeof window.electronAPI.readTextDocument>>
      let externalChanged = false
      try {
        disk = await window.electronAPI.readTextDocument({ path: recovery.path })
        externalChanged = disk.version !== recovery.version
      } catch (error) {
        if (!String(error).includes('ENOENT')) throw error
        if (!recoveryMissing) {
          setRecoveryMissing(true)
          setRecoveryDraftPresent(false)
          setRecoveryError(null)
          setRecoveryErrorKind('restore')
          return
        }
        disk = { content: '', version: '', format: recovery.format, readOnly: false }
      }
      if (externalChanged && !allowExternal) {
        setRecoveryExternalChanged(true)
        return
      }
      const root = activeWritingWorkspaceRoot
      if (!root) throw new Error('No active writing project for recovery')
      const file: NovelWorkspaceFile = novelWorkspaceFileByPath.get(recovery.path)
        ?? { path: recovery.path, relativePath: getNovelWorkspaceRelativePath(recovery.path, root) }
      if (!await handleSelectNovelFile(file)) throw new Error('Could not open the recovered document')
      if (!activeWorkspaceId) throw new Error('No active workspace for recovery')
      const recoveryModel = documentModel(activeWorkspaceId, { path: recovery.path })
      const reloadFinished = await Promise.race([
        reloadDocument(recoveryModel).then(() => true),
        new Promise<boolean>(resolve => window.setTimeout(() => resolve(false), 5000)),
      ])
      if (!reloadFinished) throw new Error('Recovered document read timed out')
      if (!await waitForRecoveryDocument(recoveryModel)) throw new Error('Recovered document load timed out')
      recoveryModel.recoveryId = recovery.id
      recoveryModel.format = disk.format
      updateDocument(recoveryModel, {
        content: recovery.content,
        baseline: disk.content,
        version: disk.version,
        readOnly: disk.readOnly,
        loading: false,
        error: externalChanged ? 'conflict' : null,
        conflict: externalChanged,
        saveFailure: undefined,
      })
      setDocumentRecoveries(current => current.filter(item => item.id !== recovery.id))
      setRecoveryTarget(null)
      setRecoveryDialogVisible(false)
      setRecoveryExternalChanged(false)
      setRecoveryMissing(false)
      setRecoveryDraftPresent(false)
      setRecoveryError(null)
    } catch (error) {
      setRecoveryExternalChanged(false)
      setRecoveryMissing(false)
      setRecoveryDraftPresent(false)
      setRecoveryErrorKind('restore')
      setRecoveryError(String(error))
      setRecoveryDialogVisible(true)
    } finally {
      setRecoveryBusy(false)
    }
  }, [activeWorkspaceId, activeWritingWorkspaceRoot, flushSelectedNovelDocument, handleSelectNovelFile, novelWorkspaceFileByPath, recoveryBusy, recoveryMissing, recoveryTarget, selectedNovelDocumentModel, selectedNovelDocumentPath, waitForRecoveryDocument])
  const discardDocumentRecovery = React.useCallback(async () => {
    const recovery = recoveryTarget
    if (!recovery || recoveryBusy) return
    if (!window.confirm(t(['documentRecovery', 'discardConfirmation'].join('.'), '放弃这份恢复副本？此操作无法撤销。'))) return
    setRecoveryBusy(true)
    setRecoveryError(null)
    setRecoveryErrorKind('discard')
    const result = await tryDeleteDocumentRecovery(window.electronAPI.deleteDocumentRecovery, recovery.id)
    if (!result.deleted) {
      setRecoveryError(result.error)
      setRecoveryBusy(false)
      return
    }
    setDocumentRecoveries(current => current.filter(item => item.id !== recovery.id))
    setRecoveryTarget(null)
    setRecoveryDialogVisible(false)
    setRecoveryExternalChanged(false)
    setRecoveryMissing(false)
    setRecoveryDraftPresent(false)
    setRecoveryBusy(false)
  }, [recoveryBusy, recoveryTarget, t])

  const dismissDocumentRecovery = React.useCallback(() => {
    if (recoveryBusy) return
    if (recoveryTarget) {
      setDeferredRecoveryIds(current => new Set(current).add(recoveryTarget.id))
      setRecoveryTarget(null)
    }
    setRecoveryDialogVisible(false)
  }, [recoveryBusy, recoveryTarget])

  React.useEffect(() => {
    if (!selectedNovelDocumentPath || novelDocumentDirty || latestNovelFileChanges.length === 0) return

    const hasSelectedFileChange = reviewableNovelFileChanges.some(change =>
      !change.error && change.filePath === selectedNovelDocumentPath
    )
    if (!hasSelectedFileChange) return

    const timeoutId = window.setTimeout(() => {
      void reloadSelectedNovelDocument()
    }, 250)

    return () => {
      window.clearTimeout(timeoutId)
    }
  }, [
    latestNovelFileChanges.length,
    novelDocumentDirty,
    reviewableNovelFileChanges,
    reloadSelectedNovelDocument,
    selectedNovelDocumentPath,
  ])

  const handleAskAiForNovelSelection = React.useCallback(async ({ selectedText, instruction }: NovelSelectionAiRequest) => {
    if (!selectedNovelFile || !effectiveSessionId) {
      throw new Error('No active writing document or session')
    }
    const saved = await ensureNovelDocumentSaved()
    if (!saved) {
      throw new Error('Document was not saved')
    }

    try {
      const request = {
        filePath: selectedNovelFile.path,
        relativePath: selectedNovelFile.relativePath,
        selectedText,
        instruction,
      }
      if (typeof window.electronAPI.rewriteNovelSelection !== 'function') {
        const message = t(
          'writing.selectionRewrite.runtimeReloadRequired',
          'The selection rewrite runtime is out of date. Restarting the app to load the update.'
        )
        if (typeof window.electronAPI.relaunchApp === 'function') {
          toast.info(message)
          await window.electronAPI.relaunchApp()
        }
        throw new Error(message)
      }

      const result = await window.electronAPI.rewriteNovelSelection(effectiveSessionId, request)
      return result.replacement
    } catch (error) {
      toast.error(t('writing.selectionRewrite.failed', '改写选中文本失败'), {
        description: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }, [effectiveSessionId, ensureNovelDocumentSaved, selectedNovelFile, t])

  const handleAddNovelSelectionToChat = React.useCallback((message: string, files?: File[]) => {
    if (!effectiveSessionId) return

    const currentDraft = getDraft(effectiveSessionId)
    const nextDraft = currentDraft.trim()
      ? `${currentDraft.trimEnd()}\n\n${message}`
      : message

    onInputChange(effectiveSessionId, nextDraft)
    window.dispatchEvent(new CustomEvent('craft:restore-input', {
      detail: { sessionId: effectiveSessionId, text: nextDraft },
    }))
    if (files?.length) {
      window.dispatchEvent(new CustomEvent('craft:paste-files', { detail: { files, sessionId: effectiveSessionId } }))
    }
    toast.success(t('writing.selectionContext.addedToChat', '已添加到对话框'))
  }, [effectiveSessionId, getDraft, onInputChange, t])

  const handleNovelWorkspaceSendMessage = React.useCallback<AppShellContextType['onSendMessage']>(async (
    sessionId,
    message,
    attachments,
    skillSlugs,
    badges,
    options,
  ) => {
    // The server briefs the agent on outside file changes; it can only see what is on disk.
    return sendNovelWorkspaceMessage({
      sessionId,
      effectiveSessionId,
      novelWorkspaceRoot,
      payload: { message, attachments, skillSlugs, badges, options },
      ensureNovelDocumentSaved,
      send: payload => onSendMessage(sessionId, payload.message, payload.attachments, payload.skillSlugs, payload.badges, payload.options),
    })
  }, [effectiveSessionId, ensureNovelDocumentSaved, novelWorkspaceRoot, onSendMessage])

  const handleSendNovelSelectionToChat = React.useCallback(async (message: string) => {
    if (!effectiveSessionId) return
    const saved = await ensureNovelDocumentSaved()
    if (!saved) return
    await handleNovelWorkspaceSendMessage(effectiveSessionId, message)
  }, [effectiveSessionId, ensureNovelDocumentSaved, handleNovelWorkspaceSendMessage])

  const webPageActions = useWebPageActions({
    addToDraft: handleAddNovelSelectionToChat,
    sendToChat: handleSendNovelSelectionToChat,
    document: selectedNovelDocumentModel,
    documentView: selectedNovelDocumentView,
    editorRef: novelDocumentEditorRef,
    openFile: handleSelectNovelFileByPath,
    projectRoot: isFreeConversationRuntime ? null : novelWorkspaceRoot,
    showSaved: async (root, directories) => {
      await refreshNovelWorkspaceFilesAfterMutation(root)
      directories.forEach(expandWorkspaceTreeDirectory)
    },
  })
  // Only the desktop window can be captured.
  const annotatePreview = window.sidebarBrowser ? webPageActions.annotate : undefined

  // The navigator column now holds exactly one role — the conversation list —
  // so its width no longer flips meaning with the route.
  const navigatorPanelWidth = sessionListWidth
  const isNovelWorkspaceNavigatorActive = showNovelDocumentNavigator || showNovelWorkspacePending || showNovelWorkspaceUnavailable
  const canToggleDesktopRightWorkspace = !isAutoCompact
    && isWorkspaceContentRoute
    && (isProjectRuntime
      ? (isNovelWorkspaceNavigatorActive && !showEmptyProjectSession)
      : isFreeConversationRuntime)

  const handleExpandRightWorkspace = React.useCallback(() => {
    if (!canToggleDesktopRightWorkspace) return
    revealRightWorkspace()
  }, [canToggleDesktopRightWorkspace, revealRightWorkspace])

  const handleToggleRightWorkspace = React.useCallback(() => {
    if (!canToggleDesktopRightWorkspace) return
    if (rightWorkspaceVisible) {
      void collapseRightWorkspaceFromShell()
      return
    }
    handleExpandRightWorkspace()
  }, [
    canToggleDesktopRightWorkspace,
    collapseRightWorkspaceFromShell,
    handleExpandRightWorkspace,
    rightWorkspaceVisible,
  ])

  const handleToggleRightWorkspaceMaximize = React.useCallback(() => {
    if (!canToggleDesktopRightWorkspace) return
    pendingRightWorkspaceRevealRef.current = false
    if (!userRightWorkspaceVisible) setUserRightWorkspaceVisible(true)
    setRightWorkspaceMaximized(previous => !previous)
  }, [canToggleDesktopRightWorkspace, userRightWorkspaceVisible])

  useAction('view.toggleRightSidebar', handleToggleRightWorkspace, {
    enabled: () => canToggleDesktopRightWorkspace,
  })

  React.useEffect(() => {
    return window.electronAPI.onMenuToggleRightSidebar?.(() => {
      handleToggleRightWorkspace()
    })
  }, [handleToggleRightWorkspace])

  const rightWorkspaceToggleButton = React.useMemo(() => {
    if (isAutoCompact) {
      if (!isNovelWorkspaceNavigatorActive) return null
      return (
        <HeaderIconButton
          icon={<FolderOpen className="h-4 w-4" />}
          tooltip="打开项目文件"
          aria-label="打开项目文件"
          onClick={() => setCompactWorkspaceRoot(novelWorkspaceRoot)}
          className="h-[26px] w-[26px] rounded-lg"
        />
      )
    }

    if (!canToggleDesktopRightWorkspace || rightWorkspaceVisible) return null

    const label = t('rightWorkspace.expand', '展开右侧栏')
    return (
      <HeaderIconButton
        icon={<PanelRightOpen className="h-4 w-4" strokeWidth={1.7} />}
        tooltip={label}
        data-testid="expand-right-workspace"
        aria-label={label}
        aria-expanded={false}
        onClick={handleExpandRightWorkspace}
        className="h-[26px] w-[26px] rounded-lg"
      />
    )
  }, [
    canToggleDesktopRightWorkspace,
    handleExpandRightWorkspace,
    isAutoCompact,
    isNovelWorkspaceNavigatorActive,
    novelWorkspaceRoot,
    rightWorkspaceVisible,
    t,
  ])

  const hasProjectFiles = novelWorkspaceFiles.length > 0 || novelWorkspaceDirectories.length > 0
  const projectDirectoryMode = resolveWorkspaceDirectoryMode({
    isWide: isWideRightWorkspace,
    hasFiles: hasProjectFiles,
    hasOpenFile: Boolean(selectedNovelFile),
    wideDirectoryVisible: workspaceDirectoryVisible,
    narrowDirectoryOverride: narrowProjectDirectoryOverride,
  })
  const projectDirectoryVisible = projectDirectoryMode !== 'hidden'
  const effectiveProjectDirectoryVisible = isAutoCompact ? workspaceDirectoryVisible : projectDirectoryVisible
  const directoryToggleLabel = effectiveProjectDirectoryVisible
    ? t('writing.directory.collapse', '收起目录')
    : t('writing.directory.expand', '展开目录')
  const handleToggleProjectDirectory = React.useCallback(() => {
    if (isAutoCompact || isWideRightWorkspace) {
      setWorkspaceDirectoryVisible((visible) => !visible)
      return
    }
    setNarrowProjectDirectoryOverride((previous) => {
      const currentlyVisible = previous !== null ? previous : (!selectedNovelFile && hasProjectFiles)
      return !currentlyVisible
    })
  }, [hasProjectFiles, isAutoCompact, isWideRightWorkspace, selectedNovelFile])

  const directoryToggleButton = showNovelWorkspaceSidebar
    ? (
      <HeaderIconButton
        icon={<FolderTree className="h-4 w-4" strokeWidth={1.7} />}
        tooltip={directoryToggleLabel}
        data-testid="toggle-directory"
        aria-label={directoryToggleLabel}
        aria-expanded={effectiveProjectDirectoryVisible}
        data-state={effectiveProjectDirectoryVisible ? 'open' : 'closed'}
        onClick={handleToggleProjectDirectory}
        className="h-[26px] w-[26px] rounded-lg"
      />
    )
    : null

  // Keep right-pane min-width bounds non-destructively in sync without erasing user desired width when temporarily narrowed.
  React.useEffect(() => {
    if (!shouldResolveInitialShellLayoutWidths(shellWidth, MOBILE_THRESHOLD)) return
    if (latestRightWorkspaceWidthRef.current < RIGHT_WORKSPACE_MIN_WIDTH) {
      latestRightWorkspaceWidthRef.current = RIGHT_WORKSPACE_MIN_WIDTH
      setRightWorkspaceWidth(RIGHT_WORKSPACE_MIN_WIDTH)
    }
  }, [shellWidth])

  React.useEffect(() => {
    if (!activeWorkspaceId) return
    const skillsCwd = activeSessionWorkingDirectory || activeWorkspace?.rootPath
    let cancelled = false
    loadSkillsForWorkspace(activeWorkspaceId, skillsCwd).then((loaded) => {
      if (!cancelled) setSkills(loaded || [])
    }).catch(err => {
      console.error('[Chat] Failed to load skills:', err)
    })
    return () => { cancelled = true }
  }, [activeSessionWorkingDirectory, activeWorkspace?.rootPath, activeWorkspaceId])

  // Derive "pinned" (non-removable) filters from the current sessionFilter path.
  // These represent filters that are implicit in the current deeplink/route and
  // should be displayed as fixed chips in the filter bar that users cannot remove.
  const pinnedFilters = useMemo(() => {
    if (!sessionFilter) return { pinnedStatusId: null as string | null, pinnedLabelId: null as string | null, pinnedFlagged: false }
    switch (sessionFilter.kind) {
      case 'state':
        return { pinnedStatusId: sessionFilter.stateId, pinnedLabelId: null, pinnedFlagged: false }
      case 'label':
        // Don't pin the __all__ pseudo-label — that just means "any label"
        return { pinnedStatusId: null, pinnedLabelId: sessionFilter.labelId !== '__all__' ? sessionFilter.labelId : null, pinnedFlagged: false }
      case 'flagged':
        return { pinnedStatusId: null, pinnedLabelId: null, pinnedFlagged: true }
      default:
        return { pinnedStatusId: null, pinnedLabelId: null, pinnedFlagged: false }
    }
  }, [sessionFilter])

  const formatGlobalSearchNovelFileTitle = useCallback(
    (file: NovelWorkspaceFile) => formatNovelWorkspaceFileTitle(file, t),
    [t],
  )
  const hasRemoteWorkspaces = useMemo(
    () => workspaces.some(workspace => workspace.remoteServer),
    [workspaces],
  )

  // Load the selected session transcript and keep only the working-set of full
  // transcripts (open panels + small recency buffer). The loader re-reads these
  // hard pins when async IPC completes, so stale loads cannot escape eviction.
  React.useEffect(() => {
    const openIds = panelStack
      .map((entry) => parseSessionIdFromRoute(entry.route))
      .filter((id): id is string => !!id)
    if (session.selected && !openIds.includes(session.selected)) {
      openIds.push(session.selected)
    }
    reconcileSessionTranscriptWorkingSet(openIds)
    if (session.selected) {
      // ChatPage handles the shared request's error and retry UI.
      void ensureMessagesLoaded(session.selected).catch(error => {
        console.error('[AppShell] Failed to preload session messages:', error)
      })
    }
  }, [session.selected, panelStack, ensureMessagesLoaded, reconcileSessionTranscriptWorkingSet])

  const handleDeleteSession = useCallback(async (sessionId: string, skipConfirmation?: boolean, workspaceId?: string): Promise<boolean> => {
    const deleted = await onDeleteSession(sessionId, skipConfirmation, workspaceId)
    if (deleted && (!workspaceId || workspaceId === activeWorkspaceId)) {
      setSession(current => current.selected === sessionId ? createInitialState() : current)
    }
    return deleted
  }, [setSession, onDeleteSession, activeWorkspaceId])

  const activityRailSessionActions = React.useMemo(() => ({
    onRename: onRenameSession,
    onPin: onPinSession,
    onUnpin: onUnpinSession,
    onArchive: onArchiveSession,
    onDelete: async (sessionId: string, workspaceId: string) => { await handleDeleteSession(sessionId, undefined, workspaceId) },
  }), [onRenameSession, onPinSession, onUnpinSession, onArchiveSession, handleDeleteSession])

  const mentionFiles = React.useMemo<MentionFileReference[]>(() => {
    return novelWorkspaceFiles.map(file => ({
      path: file.path,
      relativePath: file.relativePath,
      label: formatNovelWorkspaceFileTitle(file, t),
      type: 'file',
      description: file.relativePath,
    }))
  }, [novelWorkspaceFiles, t])

  const handleOpenProjectSkills = React.useCallback(() => {
    navigate(routes.view.skills())
  }, [])
  const {
    openingProjectState,
    handleOpeningCommand: handleWorkspaceOpeningCommand,
  } = useWorkspaceProjectSurface({
    isProjectRuntime,
    fileCount: novelWorkspaceFiles.length,
    directoryCount: novelWorkspaceDirectories.length,
    createFileTitle: t('writing.createFile.menu', '新建文件'),
    createFilePlaceholder: t('writing.createFile.placeholder', '文件名，例如 新章节.md'),
    openCreateEntryDialog: openWorkspaceCreateEntryDialog,
    importFiles: handleImportNovelFiles,
    openSkills: handleOpenProjectSkills,
  })

  // Extend context value with local overrides for workspace-specific chat resources.
  const appShellContextValue = React.useMemo<AppShellContextType>(() => ({
    ...contextValue,
    onDeleteSession: handleDeleteSession,
    onSendMessage: handleNovelWorkspaceSendMessage,
    enabledSources: sources,
    skills,
    mentionFiles,
    activeSessionWorkingDirectory,
    openingProjectState,
    onWorkspaceOpeningCommand: handleWorkspaceOpeningCommand,
    labels: displayLabelConfigs,
    onSessionLabelsChange: handleSessionLabelsChange,
    enabledModes,
    sessionStatuses,
    onSessionSourcesChange: handleSessionSourcesChange,
    rightSidebarButton: null,
    isCompactMode: isAutoCompact,
    chatDisplayRef,
    onChatMatchInfoChange: handleChatMatchInfoChange,
    onTestAutomation: handleTestAutomation,
    onToggleAutomation: handleToggleAutomation,
    onDuplicateAutomation: handleDuplicateAutomation,
    onDeleteAutomation: handleDeleteAutomation,
    automationTestResults,
    getAutomationHistory,
    onReplayAutomation: handleReplayAutomation,
  }), [contextValue, handleDeleteSession, handleNovelWorkspaceSendMessage, sources, skills, mentionFiles, activeSessionWorkingDirectory, openingProjectState, handleWorkspaceOpeningCommand, displayLabelConfigs, handleSessionLabelsChange, enabledModes, sessionStatuses, handleSessionSourcesChange, isAutoCompact, handleChatMatchInfoChange, handleTestAutomation, handleToggleAutomation, handleDuplicateAutomation, handleDeleteAutomation, automationTestResults, getAutomationHistory, handleReplayAutomation])

  // Persist sidebar visibility to localStorage
  React.useEffect(() => {
    storage.set(storage.KEYS.sidebarVisible, isSidebarVisible)
  }, [isSidebarVisible])

  React.useEffect(() => {
    storage.set(storage.KEYS.activityRailVisible, isActivityRailVisible)
  }, [isActivityRailVisible])

  // Listen for sidebar toggle from menu (View → Toggle Sidebar)
  React.useEffect(() => {
    const cleanup = window.electronAPI.onMenuToggleSidebar?.(() => {
      handleToggleSidebar()
    })
    return cleanup
  }, [handleToggleSidebar])

  // Persist per-view filter map to localStorage (workspace-scoped)
  React.useEffect(() => {
    if (!activeWorkspaceId) return
    storage.set(storage.KEYS.viewFilters, viewFiltersMap, activeWorkspaceId)
  }, [viewFiltersMap, activeWorkspaceId])

  const activeRightWorkspaceScopeKey = isFreeConversationRuntime
    ? (effectiveSessionId ? getSessionScopeKey(effectiveSessionId) : null)
    : (novelWorkspaceRoot
        ? getProjectScopeKey(novelWorkspaceRoot)
        : (activeWritingWorkspaceRoot ? getProjectScopeKey(activeWritingWorkspaceRoot) : null))

  const browserAvailable = Boolean(effectiveSessionId && activeRightWorkspaceScopeKey && window.sidebarBrowser)
  React.useEffect(() => {
    const browserPane = window.electronAPI?.browserPane
    if (!browserPane
      || typeof browserPane.onStateChanged !== 'function'
      || !effectiveSessionId
      || !activeRightWorkspaceScopeKey) return

    const handleBrowserReveal = createBrowserRevealListener({
      sessionId: effectiveSessionId,
      scopeKey: activeRightWorkspaceScopeKey,
      revealedSessions: browserRevealSessionsRef.current,
      setBrowserCapability: scopeKey => setRightWorkspaceCapabilityByScope(previous => (
        previous[scopeKey] === 'browser'
          ? previous
          : { ...previous, [scopeKey]: 'browser' }
      )),
      revealRightWorkspace: () => revealRightWorkspace({ preserveMaximized: true, automatic: true }),
      onNoRoom: sessionId => markBrowserPageUnseen(sessionId, true),
    })
    return browserPane.onStateChanged(handleBrowserReveal)

  }, [activeRightWorkspaceScopeKey, effectiveSessionId, markBrowserPageUnseen, revealRightWorkspace, setRightWorkspaceCapabilityByScope])
  const fallbackReviewableChanges = React.useMemo(
    () => (isFreeConversationRuntime ? latestNovelFileChanges : reviewableNovelFileChanges).filter(change => !change.error),
    [isFreeConversationRuntime, latestNovelFileChanges, reviewableNovelFileChanges],
  )
  const activeSessionDiffReview = effectiveSessionId ? diffReviewBySession[effectiveSessionId] : undefined
  const diffChanges = activeSessionDiffReview?.changes ?? fallbackReviewableChanges
  const hasDiffChanges = diffChanges.length > 0
  const scopedCapability = activeRightWorkspaceScopeKey
    ? (rightWorkspaceCapabilityByScope[activeRightWorkspaceScopeKey] ?? 'files')
    : 'files'

  const activeRightCapability = (scopedCapability === 'browser' && !browserAvailable)
    || (scopedCapability === 'diff' && !hasDiffChanges)
    ? 'files'
    : scopedCapability

  const handleSelectRightCapability = React.useCallback((nextCapability: RightWorkspaceCapabilityId) => {
    if (activeRightCapability === 'files' && nextCapability !== 'files') {
      flushSelectedNovelDocument()
    }
    if (!activeRightWorkspaceScopeKey) return
    setRightWorkspaceCapabilityByScope(previous => (
      previous[activeRightWorkspaceScopeKey] === nextCapability
        ? previous
        : { ...previous, [activeRightWorkspaceScopeKey]: nextCapability }
    ))
  }, [activeRightCapability, activeRightWorkspaceScopeKey, flushSelectedNovelDocument, setRightWorkspaceCapabilityByScope])

  React.useEffect(() => {
    const showBrowserPage = (event: Event) => {
      if ((event as CustomEvent<{ sessionId: string }>).detail.sessionId !== effectiveSessionId) return
      handleSelectRightCapability('browser')
      revealRightWorkspace({ preserveMaximized: true })
    }
    window.addEventListener('craft:show-browser-page', showBrowserPage)
    return () => window.removeEventListener('craft:show-browser-page', showBrowserPage)
  }, [effectiveSessionId, handleSelectRightCapability, revealRightWorkspace])

  const handleOpenConversationFileChanges = React.useCallback<NonNullable<AppShellContextType['onOpenFileChanges']>>(
    (sessionId, changes, options) => {
      if (sessionId !== effectiveSessionId) return
      const reviewableChanges = changes.filter(change => !change.error)
      if (reviewableChanges.length === 0) return
      if (activeRightCapability === 'files') {
        flushSelectedNovelDocument()
      }
      setDiffReviewBySession(previous => ({
        ...previous,
        [sessionId]: {
          changes: reviewableChanges,
          consolidated: options?.consolidated ?? true,
          focusedChangeId: options?.focusedChangeId,
        },
      }))
      if (activeRightWorkspaceScopeKey) {
        setRightWorkspaceCapabilityByScope(previous => (
          previous[activeRightWorkspaceScopeKey] === 'diff'
            ? previous
            : { ...previous, [activeRightWorkspaceScopeKey]: 'diff' }
        ))
      }
      revealRightWorkspace({ preserveMaximized: true })
    },
    [
      activeRightCapability,
      activeRightWorkspaceScopeKey,
      effectiveSessionId,
      flushSelectedNovelDocument,
      revealRightWorkspace,
      setRightWorkspaceCapabilityByScope,
    ]
  )

  const handleOpenWorkspaceFile = React.useCallback((path: string) => {
    if (!isFreeConversationRuntime) {
      void handleSelectNovelFileByPath(path)
      return
    }
    if (!effectiveSessionId) {
      onOpenFile(path)
      return
    }
    const scopeKey = getSessionScopeKey(effectiveSessionId)
    setRightWorkspaceCapabilityByScope(previous => (
      previous[scopeKey] === 'files' ? previous : { ...previous, [scopeKey]: 'files' }
    ))
    const nextRequestId = ++conversationFileRequestIdRef.current
    const liveShellWidth = syncShellWidth()
    const liveCompact = liveShellWidth > 0 ? liveShellWidth < MOBILE_THRESHOLD : isAutoCompactRef.current
    latestConversationFileRequestTargetRef.current = liveCompact ? 'compact' : 'desktop'
    setConversationFileRequest({ sessionId: effectiveSessionId, path, requestId: nextRequestId })
    revealRightWorkspace({ preserveMaximized: true })
  }, [
    effectiveSessionId,
    handleSelectNovelFileByPath,
    isFreeConversationRuntime,
    onOpenFile,
    revealRightWorkspace,
    setRightWorkspaceCapabilityByScope,
    syncShellWidth,
  ])

  const handleConsumeConversationFileRequest = React.useCallback((request: {
    sessionId?: string
    path: string
    requestId?: number
  }) => {
    setConversationFileRequest(current => {
      if (!current) return current
      if (request.requestId !== undefined) {
        return current.requestId === request.requestId ? undefined : current
      }
      if (request.sessionId !== undefined && current.sessionId !== request.sessionId) {
        return current
      }
      return current.path === request.path ? undefined : current
    })
  }, [])

  const appShellContextValueWithWorkspace = React.useMemo<AppShellContextType>(() => ({
    ...appShellContextValue,
    onOpenFile: handleOpenWorkspaceFile,
    conversationFileRequest,
    onConsumeConversationFileRequest: handleConsumeConversationFileRequest,
    onOpenFileChanges: canPresentConversationDiffInWorkspace ? handleOpenConversationFileChanges : undefined,
  }), [
    appShellContextValue,
    handleOpenWorkspaceFile,
    conversationFileRequest,
    handleConsumeConversationFileRequest,
    canPresentConversationDiffInWorkspace,
    handleOpenConversationFileChanges,
  ])

  // Handler for sources view (all sources)
  const handleSourcesClick = useCallback(() => {
    navigate(routes.view.sources())
  }, [])

  // Handler for skills view
  const handleSkillsClick = useCallback(() => {
    navigate(routes.view.skills())
  }, [])

  // Handler for settings view
  const handleSettingsClick = useCallback((subpage: SettingsSubpage = 'app') => {
    navigate(routes.view.settings(subpage))
  }, [])

  const markWhatsNewSeen = useCallback(async (manifestOverride?: WhatsNewManifest | null) => {
    const manifest = manifestOverride ?? whatsNewManifest ?? await window.electronAPI.getWhatsNewManifest()
    onReleaseNotesSeen()

    if (manifest) {
      storage.set(storage.KEYS.whatsNewLastSeenDigest, manifest.digest)
      storage.set(storage.KEYS.whatsNewLastSeenVersion, manifest.version)
    } else {
      const latestVersion = await window.electronAPI.getLatestReleaseVersion()
      if (latestVersion) {
        storage.set(storage.KEYS.whatsNewLastSeenVersion, latestVersion)
      }
    }
  }, [onReleaseNotesSeen, whatsNewManifest])

  const handleWhatsNewAnnouncementOpenChange = useCallback((open: boolean) => {
    setShowWhatsNewAnnouncement(open)
    if (!open) {
      void markWhatsNewSeen()
    }
  }, [markWhatsNewSeen])

  // Handler for full release-notes history overlay (versioned, newest first)
  const handleWhatsNewClick = useCallback(async () => {
    setShowWhatsNewAnnouncement(false)
    try {
      const content = await window.electronAPI.getReleaseNotes()
      setReleaseNotesContent(
        content?.trim()
          ? content
          : '# 暂无更新记录\n\n当前安装包未附带历史 release notes。',
      )
      setShowWhatsNew(true)
      await markWhatsNewSeen()
    } catch (error) {
      console.warn('[whats-new] Failed to load release notes history:', error)
      setReleaseNotesContent(
        `# 无法加载更新记录\n\n${error instanceof Error ? error.message : 'Unknown error'}`,
      )
      setShowWhatsNew(true)
    }
  }, [markWhatsNewSeen])

  useEffect(() => {
    if (openWhatsNewSignal <= 0) return
    onOpenWhatsNewSignalHandled()
    void handleWhatsNewClick()
  }, [handleWhatsNewClick, onOpenWhatsNewSignalHandled, openWhatsNewSignal])

  const handleWhatsNewAnnouncementDetailsClick = useCallback(() => {
    setShowWhatsNewAnnouncement(false)
    void handleWhatsNewClick()
  }, [handleWhatsNewClick])

  // Create a new chat and select it
  const handleNewChat = useCallback((newPanel: boolean = false) => {
    if (!activeWorkspace) return

    // Exit search mode and switch to All Sessions
    setSearchActive(false)
    setSearchQuery('')

    // Delegate to NavigationContext which handles session creation
    navigate(
      routes.action.newSession(),
      { newPanel },
    )

    // Focus the chat input after navigation completes
    setTimeout(() => focusZone('chat', { intent: 'programmatic' }), 50)
  }, [activeWorkspace, focusZone, navigate])

  // Respond to menu bar "New Chat" trigger
  const menuTriggerRef = useRef(menuNewChatTrigger)
  useEffect(() => {
    // Skip initial render
    if (menuTriggerRef.current === menuNewChatTrigger) return
    menuTriggerRef.current = menuNewChatTrigger
    handleNewChat()
  }, [menuNewChatTrigger, handleNewChat])

  const getNovelWorkspaceTreeMenuActions = React.useCallback((
    entry: WorkspaceFileTreeNode,
  ): readonly WorkspaceFileTreeMenuAction[] => {
    const createEntryAction = (
      id: string,
      kind: WorkspaceCreateEntryKind,
      parentRelativePath: string,
    ): WorkspaceFileTreeMenuAction => ({
      id,
      label: kind === 'file'
        ? t('writing.createFile.menu', '新建文件')
        : t('writing.createFolder.menu', '新建文件夹'),
      icon: kind === 'file'
        ? <FilePlus className="h-3.5 w-3.5" />
        : <FolderPlus className="h-3.5 w-3.5" />,
      onSelect: () => openWorkspaceCreateEntryDialog({
        kind,
        parentRelativePath,
        title: kind === 'file'
          ? t('writing.createFile.menu', '新建文件')
          : t('writing.createFolder.menu', '新建文件夹'),
        placeholder: kind === 'file'
          ? t('writing.createFile.placeholder', '文件名，例如 新章节.md')
          : t('writing.createFolder.placeholder', '文件夹名称'),
      }),
    })
    const importAction = (
      id: string,
      parentRelativePath: string,
    ): WorkspaceFileTreeMenuAction => ({
      id,
      label: t('writing.importFile.menu', '导入文件'),
      icon: <FileUp className="h-3.5 w-3.5" />,
      onSelect: () => void handleImportNovelFiles(parentRelativePath),
    })
    const createActions = (parentRelativePath: string): WorkspaceFileTreeMenuAction[] => [
      createEntryAction(`create-file:${parentRelativePath}`, 'file', parentRelativePath),
      createEntryAction(`create-folder:${parentRelativePath}`, 'directory', parentRelativePath),
      importAction(`import-file:${parentRelativePath}`, parentRelativePath),
    ]
    const fileManagerName = getFileManagerName()

    if (entry.type === 'root') {
      return [
        ...createActions(''),
        {
          id: 'reveal-root',
          label: t('sessionMenu.showInFileManager', { fileManager: fileManagerName }),
          icon: <FolderOpen className="h-3.5 w-3.5" />,
          onSelect: () => {
            void window.electronAPI.showInFolder(entry.path)
          },
        },
        ...(activeProjectId && onOpenProjectInNewWindow ? [{
          id: 'open-project-in-new-window',
          label: t('sidebarMenu.openInNewWindow'),
          icon: <ArrowUpRight className="h-3.5 w-3.5" />,
          onSelect: () => onOpenProjectInNewWindow(activeProjectId),
        }] satisfies readonly WorkspaceFileTreeMenuAction[] : []),
        ...(activeWorkspace && onRenameProject ? [{
          id: 'rename-project',
          label: t('common.rename'),
          icon: <Pencil className="h-3.5 w-3.5" />,
          onSelect: () => {
            setNovelProjectRenameValue(activeWorkspace.name)
            setNovelProjectRenameOpen(true)
          },
        }] satisfies readonly WorkspaceFileTreeMenuAction[] : []),
        ...(activeProjectId && onSetProjectArchived ? [{
          id: 'archive-project',
          label: t('rail.archiveProject'),
          icon: <Archive className="h-3.5 w-3.5" />,
          onSelect: () => void onSetProjectArchived(activeProjectId, true),
        }] satisfies readonly WorkspaceFileTreeMenuAction[] : []),
        ...(activeProjectId && activeWorkspace && onRemoveProject ? [{
          id: 'remove-project',
          label: t('workspace.removeWorkspace'),
          icon: <Trash2 className="h-3.5 w-3.5" />,
          separatorBefore: true,
          variant: 'destructive' as const,
          onSelect: () => {
            const confirmed = window.confirm(
              t('rail.remove', { name: activeWorkspace.name })
            )
            if (confirmed) void onRemoveProject(activeProjectId)
          },
        }] satisfies readonly WorkspaceFileTreeMenuAction[] : []),
      ]
    }

    if (entry.type === 'file') {
      return [{
        id: `reveal:${entry.relativePath}`,
        label: t('sessionMenu.showInFileManager', { fileManager: fileManagerName }),
        icon: <FolderOpen className="h-3.5 w-3.5" />,
        onSelect: () => {
          void revealWorkspaceFile({
            path: entry.path,
            showInFolder: path => window.electronAPI.showInFolder(path),
            onError: (error) => {
              toast.error(t('toast.failedToReveal', { fileManager: fileManagerName }), {
                description: error instanceof Error ? error.message : String(error),
              })
            },
          })
        },
      }]
    }

    return [
      ...createActions(entry.relativePath),
      {
        id: `reveal:${entry.relativePath}`,
        label: t('sessionMenu.showInFileManager', { fileManager: fileManagerName }),
        icon: <FolderOpen className="h-3.5 w-3.5" />,
        onSelect: () => {
          void revealWorkspaceFile({
            path: entry.path,
            showInFolder: path => window.electronAPI.showInFolder(path),
            onError: (error) => {
              toast.error(t('toast.failedToReveal', { fileManager: fileManagerName }), {
                description: error instanceof Error ? error.message : String(error),
              })
            },
          })
        },
      },
    ]
  }, [
    activeProjectId,
    activeWorkspace,
    handleImportNovelFiles,
    onOpenProjectInNewWindow,
    onRemoveProject,
    onRenameProject,
    onSetProjectArchived,
    openWorkspaceCreateEntryDialog,
    t,
  ])

  const workspaceFileTreeLabels = React.useMemo(() => ({
    rename: t('writing.renameFile.title', '重命名'),
    delete: t('writing.deleteFile.title', '删除'),
  }), [t])

  const hasPrimarySidebar = showNovelWorkspaceSidebar || showNovelWorkspacePending || showNovelWorkspaceUnavailable
  const showPrimarySidebar = hasPrimarySidebar && showWritingWorkspaceShell
  const activeActivityRailItem = React.useMemo<ActivityRailItemId>(() => {
    if (globalSearchOpen) return 'search'
    if (settingsSubpage) return 'settings'
    if (isAutomationsNavigation(navState)) return 'automations'
    if (isSourcesNavigation(navState)) return 'sources'
    if (isSkillsNavigation(navState)) return 'skills'
    if (isSessionsNavigation(navState)) return 'recent'
    return 'writing'
  }, [globalSearchOpen, navState, settingsSubpage])
  const activityRailControls = (
    <div
      data-testid="activity-rail-titlebar-actions"
      className="pointer-events-none fixed left-0 top-0 z-overlay flex shrink-0 translate-y-0.5 items-center justify-end gap-0.5 px-2"
      style={{ width: activityRailControlsWidth, height: WINDOW_TITLE_BAR_HEIGHT }}
    >
      <button
        type="button"
        aria-label={isActivityRailVisible ? t('rail.collapse') : t('rail.expand')}
        aria-expanded={isActivityRailVisible}
        title={isActivityRailVisible ? t('rail.collapse') : t('rail.expand')}
        className="titlebar-no-drag pointer-events-auto flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
        onClick={() => setIsActivityRailVisible((visible) => !visible)}
      >
        <PanelLeftRounded className="h-4 w-4" />
      </button>
      <button
        type="button"
        aria-label={t('sidebar.search')}
        title={t('sidebar.search')}
        data-tutorial="activity-search"
        className={cn(
          'titlebar-no-drag pointer-events-auto flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-muted-foreground outline-none transition-colors',
          'hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring',
          activeActivityRailItem === 'search' && 'bg-foreground/[0.07] text-foreground',
        )}
        onClick={() => setGlobalSearchOpen(true)}
      >
        <Search className="h-4 w-4" />
      </button>
    </div>
  )

  // One rail callback for every conversation, free or project. The domain rule
  // lives here, not in two parallel handlers: if the session already belongs to
  // the active runtime, just focus it in place; otherwise perform the EXPLICIT
  // cross-domain switch (activate the owning runtime, deep-link to the session).
  // Activating the runtime IS the visible whole-runtime move the ADR requires —
  // never a silent overlay — so this stays inside ADR 0006's boundary.
  const handleActivitySessionSelect = React.useCallback(async (
    sessionId: string,
    workspaceId: string,
  ) => {
    if (workspaceId === activeWorkspaceId) {
      navigateToSessionInPanel(sessionId)
    } else if (onSelectProjectSession) {
      await onSelectProjectSession(workspaceId, sessionId)
    }
    focusChatInputForSession(sessionId)
  }, [activeWorkspaceId, focusChatInputForSession, navigateToSessionInPanel, onSelectProjectSession])

  const handleActivityProjectSessionCreate = React.useCallback(async (workspaceId: string) => {
    // A navigation retry must reuse a Session whose creation already succeeded.
    let session: Session | undefined
    await createConversationWithFeedback(async () => {
      if (workspaceId === activeWorkspaceId) {
        session ??= await onCreateSession(workspaceId)
        navigateToSessionInPanel(session.id)
        return
      }

      await onSelectWorkspace(workspaceId)
      session ??= await onCreateSession(workspaceId)
      if (onSelectProjectSession) {
        await onSelectProjectSession(workspaceId, session.id)
      } else {
        navigateToSessionInPanel(session.id)
      }
    }, t)
  }, [activeWorkspaceId, navigateToSessionInPanel, onCreateSession, onSelectProjectSession, onSelectWorkspace, t])

  const handleSidebarFocus = React.useCallback((event: React.FocusEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    requestAnimationFrame(() => workspaceFileTreeRef.current?.focusSelected())
  }, [])

  // Get title based on navigation state
  const listTitle = React.useMemo(() => {
    // Sources navigator
    if (isSourcesNavigation(navState)) {
      return t("sidebar.sources")
    }

    // Skills navigator
    if (isSkillsNavigation(navState)) {
      return t("sidebar.allSkills")
    }

    // Automations navigator
    if (isAutomationsNavigation(navState)) {
      if (!automationFilter) return t("sidebar.allAutomations")
      switch (automationFilter.automationType) {
        case 'scheduled': return t("sidebar.scheduled")
        case 'event': return t("sidebar.eventBased")
        case 'agentic': return t("sidebar.agentic")
        default: return t("sidebar.allAutomations")
      }
    }

    // Sessions navigator - use sessionFilter
    if (!sessionFilter) return t("sidebar.allSessions")

    switch (sessionFilter.kind) {
      case 'archived':
        return t('rail.archivedSessions')
      case 'flagged':
        return t("sidebar.flagged")
      case 'state': {
        const state = sessionStatuses.find(s => s.id === sessionFilter.stateId)
        return state ? t(`status.${state.id}`, state.label) : t("sidebar.allSessions")
      }
      case 'label':
        return sessionFilter.labelId === '__all__' ? t("sidebar.labels") : getLabelDisplayName(labelConfigs, sessionFilter.labelId)
      case 'view':
        return sessionFilter.viewId === '__all__' ? t("sidebar.views") : viewConfigs.find(v => v.id === sessionFilter.viewId)?.name || t("sidebar.views")
      default:
        return t("sidebar.allSessions")
    }
  }, [navState, t, sessionFilter, automationFilter, labelConfigs, viewConfigs, sessionStatuses])

  const catalogError = catalogFailure && novelWorkspaceCandidateRootSet.has(catalogFailure.rootPath) ? (
    <div role="alert" className="px-3 py-2 text-sm text-destructive">
      {catalogFailure.message}
      <Button variant="ghost" size="sm" onClick={() => {
        invalidateNovelWorkspaceCatalogRequests(catalogFailure.rootPath)
        setCatalogFailure(null)
        setCatalogRetry(value => value + 1)
      }}>{t('common.retry', '重试')}</Button>
    </div>
  ) : null

  const activityWorkspaceDirectory = showPrimarySidebar
    && showNovelWorkspaceSidebar
    && novelWorkspaceRoot
    && activeWorkspaceId
    ? (
      <>
      {catalogError}
      <WorkspaceProjectSidebar
        sidebarRef={sidebarRef}
        treeRef={workspaceFileTreeRef}
        focused={sidebarFocused}
        onFocus={handleSidebarFocus}
        loadingLabel={t('writing.loadingWorkspace', '正在加载项目目录...')}
        emptyHint={t('chatOpening.project.emptyHint', '先说目标即可；Storyflow 不会预先创建目录。')}
        treeProps={{
          workspaceId: activeWorkspaceId,
          workspaceName: activeWorkspace?.name ?? t('writing.workspace'),
          rootPath: novelWorkspaceRoot,
          files: novelWorkspaceFiles,
          directories: novelWorkspaceDirectories,
          truncated: catalogStatus === 'truncated',
          selectedPath: selectedNovelFile?.path,
          expandedIds: expandedFolders,
          labels: workspaceFileTreeLabels,
          onExpandedChange: handleWorkspaceTreeExpandedChange,
          onSelectFile: handleSelectNovelFile,
          onMoveEntry: handleMoveNovelWorkspaceEntry,
          onRenameEntry: handleRenameNovelWorkspaceEntry,
          onDeleteEntry: handleDeleteNovelWorkspaceEntry,
          getMenuActions: getNovelWorkspaceTreeMenuActions,
        }}
      />
      </>
    )
    : undefined

  // The document and the conversation list are distinct roles and therefore own
  // distinct columns. Sharing one slot is what let a route change (opening a new
  // conversation) silently replace the manuscript.
  const selectedNovelDocumentStatus = selectedNovelDocumentModel && selectedNovelDocumentState
    ? getTextDocumentStatus(selectedNovelDocumentModel, selectedNovelDocumentState)
    : null
  const writingDocumentStatusNode = selectedNovelDocumentStatus ? (
    <span
      role="status"
      className={cn(
        'shrink-0',
        selectedNovelDocumentStatus.dirty ? 'font-medium text-foreground/85' : 'text-muted-foreground',
      )}
    >
      {t(`textDocument.${selectedNovelDocumentStatus.status}`)}
    </span>
  ) : null
  const switchWritingDocumentView = (view: WritingDocumentView) => {
    if (!selectedNovelFile || !flushSelectedNovelDocument()) return
    const path = selectedNovelFile.path
    setNovelSourceViewPaths(current => {
      const next = new Set(current)
      if (view === 'source') next.add(path)
      else next.delete(path)
      return next
    })
  }
  const writingDocumentViewToggle = selectedNovelFile && canWriteInRichText(selectedNovelFile.path) ? (
    <SettingsSegmentedControl<WritingDocumentView>
      size="sm"
      value={selectedNovelDocumentView}
      onValueChange={switchWritingDocumentView}
      options={[
        { value: 'writing', label: t('textDocument.viewWriting') },
        { value: 'source', label: t('textDocument.viewSource') },
      ]}
    />
  ) : undefined

  const writingDocumentSurface = showNovelDocumentNavigator && novelWorkspaceRoot ? (
              selectedNovelFile ? selectedNovelDocumentModel && selectedNovelDocumentState ? (
                <div
                  className="flex h-full min-h-0 min-w-0 flex-col bg-background"
                  data-testid="text-document"
                  data-document-view={selectedNovelDocumentView}
                  onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                      event.preventDefault()
                      void ensureNovelDocumentSaved()
                    }
                  }}
                >
                  <TextDocumentAlertBanner
                    model={selectedNovelDocumentModel}
                    state={selectedNovelDocumentState}
                    save={saveSelectedNovelDocument}
                  />
                  {selectedNovelDocumentView === 'writing' && !selectedNovelDocumentState.page ? (
                    <NovelDocumentEditorPanel
                      ref={novelDocumentEditorRef}
                      positions={documentPositions?.writing}
                      className="h-auto min-h-0 flex-1"
                      file={selectedNovelFile}
                      content={selectedNovelDocumentState.content}
                      searchTarget={novelSearchTarget?.path === selectedNovelFile.path && !selectedNovelDocumentState.loading ? novelSearchTarget : undefined}
                      loading={selectedNovelDocumentState.loading}
                      editable={!selectedNovelDocumentState.readOnly}
                      saving={selectedNovelDocumentState.saving}
                      toolbarAccessory={writingDocumentViewToggle}
                      documentStatus={writingDocumentStatusNode}
                      onDocumentChanged={handleNovelDocumentChanged}
                      onAskAiForSelection={handleAskAiForNovelSelection}
                      onAddSelectionToChat={handleAddNovelSelectionToChat}
                      onSendSelectionToChat={handleSendNovelSelectionToChat}
                      onSwitchToSource={() => switchWritingDocumentView('source')}
                    />
                  ) : (
                    <>
                      {writingDocumentViewToggle && !selectedNovelDocumentState.page ? (
                        <div
                          data-testid="source-view-bar"
                          className="flex h-[36px] shrink-0 items-center justify-end border-b border-foreground/[0.06] bg-background px-2"
                        >
                          {writingDocumentViewToggle}
                        </div>
                      ) : null}
                      <div className="relative flex min-h-0 flex-1 flex-col">
                        <TextDocumentSource
                          positions={documentPositions?.source}
                          model={selectedNovelDocumentModel}
                          state={selectedNovelDocumentState}
                          searchTarget={novelSearchTarget?.path === selectedNovelFile.path ? novelSearchTarget : undefined}
                        />
                        {writingDocumentStatusNode ? (
                          <div className="tiptap-editor-status-badge">
                            <SourceDocumentStatus model={selectedNovelDocumentModel} state={selectedNovelDocumentState} status={writingDocumentStatusNode} />
                          </div>
                        ) : null}
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <FileViewer
                  path={selectedNovelFile.path}
                  searchTarget={novelSearchTarget?.path === selectedNovelFile.path ? novelSearchTarget : undefined}
                  onClose={() => { void handleCloseNovelFileTab(selectedNovelFile.path) }}
                />
              ) : (
                <WorkspaceEmptyState
                  workspaceName={activeWorkspace?.name ?? t('writing.workspace')}
                  rootPath={novelWorkspaceRoot}
                  hasUserContent={novelWorkspaceFiles.length > 0 || novelWorkspaceDirectories.length > 0}
                  onCreateFile={() => handleWorkspaceOpeningCommand('create-file')}
                  onImportFiles={() => handleWorkspaceOpeningCommand('import-files')}
                  onOpenSkills={() => handleWorkspaceOpeningCommand('open-skills')}
                />
              )
            ) : showNovelWorkspacePending ? (
              <div className="flex h-full flex-col">
                <div className="flex flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
                  {t('writing.loadingWorkspace', '正在加载项目目录...')}
                </div>
              </div>
            ) : showNovelWorkspaceUnavailable ? (
              <div className="flex h-full flex-col">
                <div className="flex flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
                  {catalogError ?? t('writing.workspaceUnavailable', '未检测到项目目录')}
                </div>
              </div>
            ) : null
  const annotatableDocumentSurface = selectedNovelFile ? (
    <PreviewAnnotator path={selectedNovelFile.relativePath} onAnnotate={annotatePreview}>
      {writingDocumentSurface}
    </PreviewAnnotator>
  ) : writingDocumentSurface

  const canShowProjectWorkspace = isProjectRuntime && hasPrimarySidebar && !showEmptyProjectSession
  const canShowConversationWorkspace = isFreeConversationRuntime
  const canMountRightWorkspace = !isAutoCompact && (canShowProjectWorkspace || canShowConversationWorkspace)
  const isRightWorkspaceMaximizedForHost = isRightWorkspaceMaximized && canMountRightWorkspace
  const showWritingDocumentColumn = Boolean(
    canMountRightWorkspace && rightWorkspaceVisible && isWorkspaceContentRoute,
  )

  const renderWritingWorkspaceHeader = (embedded: boolean) => showNovelDocumentNavigator && novelWorkspaceRoot ? (
    <NovelDocumentTabStrip
      files={openNovelFiles}
      activePath={selectedNovelFilePath}
      onActivate={(file) => { void handleSelectNovelFile(file, 'append', 'tab') }}
      onClose={handleCloseNovelFileTab}
      onReorder={(nextPaths) => {
        const root = novelWorkspaceRootRef.current
        if (!root) return
        const scopeKey = getProjectScopeKey(root)
        setRightWorkspaceTabsByScope(previous => reorderScopedTabs(previous, scopeKey, nextPaths))
      }}
      onCloseOthers={async (keepPath) => {
        if (keepPath !== selectedNovelFilePath && !await ensureNovelDocumentSaved()) return
        const root = novelWorkspaceRootRef.current
        if (!root) return
        const scopeKey = getProjectScopeKey(root)
        setRightWorkspaceTabsByScope(previous => closeOtherScopedTabs(previous, scopeKey, keepPath))
      }}
      onCloseAll={async () => {
        if (selectedNovelFilePath && !await ensureNovelDocumentSaved()) return
        const root = novelWorkspaceRootRef.current
        if (!root) return
        const scopeKey = getProjectScopeKey(root)
        setRightWorkspaceTabsByScope(previous => closeAllScopedTabs(previous, scopeKey))
      }}
      onRevealInFinder={(path) => {
        void window.electronAPI?.showInFolder?.(path)
      }}
      onCreateFile={() => handleWorkspaceOpeningCommand('create-file')}
      embedded={embedded}
      visible={isAutoCompact ? (compactWorkspaceRoot === novelWorkspaceRoot) : (showWritingDocumentColumn && activeRightCapability === 'files')}
      trailingActions={(
        <>
          {selectedNovelFile ? (
            <WorkspaceFileHeaderActions
              compactMenu={embedded}
              path={selectedNovelFile.path}
              busy={!!selectedNovelDocumentState && (selectedNovelDocumentState.loading || selectedNovelDocumentState.saving)}
              beforeOpen={ensureNovelDocumentSaved}
              onRefresh={async () => {
                if (!await ensureNovelDocumentSaved()) return
                // A delayed save must not reload a different document or newer edits.
                if (latestNovelDocumentPathRef.current !== selectedNovelDocumentPath || isCurrentNovelDocumentDirty()) return
                setNovelDocumentReloadVersion(version => version + 1)
              }}
            />
          ) : null}
          {directoryToggleButton}
        </>
      )}
    />
  ) : null

  const writingWorkspaceHeader = renderWritingWorkspaceHeader(!isAutoCompact)

  const rightWorkspaceCapabilities: readonly RightWorkspaceCapabilityModule[] = [
    {
      id: 'files',
      label: t('rightWorkspace.capabilities.files', '文件'),
      icon: <FileText className="h-3.5 w-3.5" strokeWidth={1.7} />,
      render: (context) => isFreeConversationRuntime ? (
        <ConversationFilesPanel
          sessionId={effectiveSessionId ?? undefined}
          requestedFile={conversationFileRequest?.sessionId === effectiveSessionId ? conversationFileRequest : undefined}
          onConsumeRequestedFile={handleConsumeConversationFileRequest}
          isWide={isWideRightWorkspace}
          directoryWidth={clampedDirectoryWidth}
          overlayDirectoryWidth={overlayDirectoryWidth}
          wideDirectoryVisible={workspaceDirectoryVisible}
          onToggleWideDirectory={() => setWorkspaceDirectoryVisible(visible => !visible)}
          onDirectoryResize={beginResize}
          resizingDirectory={isResizing === 'directory-dock'}
          visible={context?.visible ?? (showWritingDocumentColumn && activeRightCapability === 'files')}
          onAnnotate={annotatePreview}
        />
      ) : (
        <WorkspaceDockLayout
          directory={projectDirectoryVisible ? activityWorkspaceDirectory : undefined}
          directoryMode={projectDirectoryMode}
          directoryWidth={clampedDirectoryWidth}
          overlayWidth={overlayDirectoryWidth}
          directoryLabel={t('writing.directory.title', '目录')}
          onDirectoryResize={beginResize}
          onDismissDirectoryOverlay={() => setNarrowProjectDirectoryOverride(false)}
          resizingDirectory={isResizing === 'directory-dock'}
        >
          {annotatableDocumentSurface}
        </WorkspaceDockLayout>
      ),
    },
    {
      id: 'browser',
      label: t('rightWorkspace.capabilities.browser', '浏览器'),
      icon: <Globe className="h-3.5 w-3.5" strokeWidth={1.7} />,
      disabled: !browserAvailable,
      keepAlive: true,
      render: (context) => (
        <SidebarBrowser
          sessionId={effectiveSessionId ?? null}
          actions={webPageActions}
          visible={context?.visible ?? (showWritingDocumentColumn && activeRightCapability === 'browser')}
          onVisibilityChange={(sessionId, visible) => {
            if (sessionId !== effectiveSessionId || !canMountRightWorkspace || !isWorkspaceContentRoute) return
            if (visible) {
              // Asked for by AI, not by the user.
              if (revealRightWorkspace({ preserveMaximized: true, automatic: true })) handleSelectRightCapability('browser')
              else markBrowserPageUnseen(sessionId, true)
            } else if (showWritingDocumentColumn && activeRightCapability === 'browser') {
              handleToggleRightWorkspace()
            }
          }}
        />
      ),
    },
    ...(hasDiffChanges ? [{
      id: 'diff' as const,
      label: t('rightWorkspace.capabilities.diff', '改动对比'),
      icon: <GitCompareArrows className="h-3.5 w-3.5" strokeWidth={1.7} />,
      badge: diffChanges.length,
      render: () => (
        <MultiDiffPreviewOverlay
          isOpen
          embedded
          consolidated={activeSessionDiffReview?.consolidated ?? true}
          focusedChangeId={activeSessionDiffReview?.focusedChangeId}
          changes={diffChanges}
          onClose={() => {
            if (effectiveSessionId) {
              setDiffReviewBySession(previous => {
                if (!(effectiveSessionId in previous)) return previous
                const next = { ...previous }
                delete next[effectiveSessionId]
                return next
              })
            }
            if (activeRightWorkspaceScopeKey) {
              setRightWorkspaceCapabilityByScope(previous => ({
                ...previous,
                [activeRightWorkspaceScopeKey]: 'files',
              }))
            }
          }}
        />
      ),
    }] : []),
  ]
  return (
    <AppShellProvider value={appShellContextValueWithWorkspace}>
      {/* === OUTER LAYOUT: Unified Panel Stack | Right Sidebar === */}
      <div
        ref={shellRef}
        className="flex items-stretch relative"
        style={{
          height: '100%',
          paddingRight: PANEL_EDGE_INSET,
          paddingLeft: 0,
          gap: showActivityRail ? 0 : PANEL_GAP,
        } as React.CSSProperties}
      >
        <AnimatePresence initial={false}>
          {showActivityRail && isActivityRailVisible ? (
            <motion.div
              key="activity-rail"
              data-testid="activity-rail-motion"
              data-resizing={isActivityRailResizing}
              initial={{ width: 0 }}
              animate={{ width: activityRailWidth }}
              // Motion writes animated width on its next frame; direct dragging must paint with the rail now.
              style={{ '--activity-rail-width': `${activityRailWidth}px` } as React.CSSProperties}
              exit={{ width: 0 }}
              transition={shouldReduceMotion || isActivityRailResizing ? { duration: 0 } : PANEL_SPRING}
              className="h-full min-w-0 shrink-0 overflow-hidden border-r border-border data-[resizing=true]:w-(--activity-rail-width)!"
            >
              <ActivityRail
                activeItem={activeActivityRailItem}
                newTaskShortcut={newTaskShortcut}
                width={activityRailWidth}
                onWidthChange={setActivityRailWidth}
                onResizeChange={setIsActivityRailResizing}
                workspaces={workspaces}
                runtimeWorkspaceId={activeWorkspaceId}
                activeWorkspaceId={projectWorkspaceId}
                activeSessionId={panelCount > 1 ? focusedSessionId : session.selected}
                onSelectSession={handleActivitySessionSelect}
                onCreateConversationInProject={handleActivityProjectSessionCreate}
                activeProjectSessionId={projectWorkspaceId
                  ? (panelCount > 1 ? focusedSessionId : session.selected)
                  : null}
                onAddLocalProject={onAddLocalProject}
                isAddingLocalProject={isAddingLocalProject}
                onBrowseSessions={browseSessions}
                openSessionList={sessionBrowserOpen ? sessionFilter?.kind : undefined}
                onOpenProject={onSelectWorkspace}
                onOpenProjectInNewWindow={onOpenProjectInNewWindow}
                onOpenProjectFolder={onOpenProjectFolder}
                onRelinkProject={onRelinkProject}
                onRenameProject={onRenameProject}
                onSetProjectArchived={onSetProjectArchived}
                onRemoveProject={onRemoveProject}
                onOpenFreeConversations={onOpenFreeConversations}
                onOpenSources={handleSourcesClick}
                onOpenSkills={handleSkillsClick}
                onOpenAutomations={() => navigate(routes.view.automationsScheduled())}
                onOpenSettings={handleSettingsClick}
                onSignOut={contextValue.clientAuthState?.user ? contextValue.onClientSignOut : undefined}
                profile={profile}
                onOpenWhatsNew={handleWhatsNewClick}
                sessionActions={activityRailSessionActions}
                whatsNew={{
                  unseen: hasUnseenReleaseNotes,
                }}
                updateIndicator={updateIndicator}
                onInstallUpdate={updateChecker.installUpdate}
              />
            </motion.div>
          ) : null}
        </AnimatePresence>

        <div
          data-testid="panel-stack-inset"
          data-right-yield-stage={rightWorkspaceLayout.yieldStage}
          data-right-maximized={isRightWorkspaceMaximizedForHost ? 'true' : 'false'}
          className="flex min-w-0 flex-1"
          style={{ paddingBottom: PANEL_EDGE_INSET, gap: PANEL_GAP }}
        >
          <div
            data-testid="panel-stack-host"
            aria-hidden={isRightWorkspaceMaximizedForHost}
            className={isRightWorkspaceMaximizedForHost ? 'hidden' : 'flex min-w-0 flex-1'}
          >
          <PanelStackContainer
          sidebarSlot={null}
          sidebarWidth={0}
          navigatorSlot={hideSessionListNavigator ? null :
            <div
              ref={sessionListPanelRef}
              style={{ width: isAutoCompact ? '100%' : navigatorPanelWidth }}
              className="h-full flex flex-col min-w-0 relative z-panel"
            >
            {(
              <>
            <PanelHeader
              title={isSidebarVisible || sessionFilter ? listTitle : undefined}
              compensateForStoplight={!isActivityRailVisible}
              badge={automationFilter?.automationType === 'scheduled' ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="text-muted-foreground/50 cursor-default flex items-center titlebar-no-drag">
                      <Info className="h-3 w-3" />
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-[220px]">
                    Scheduling requires your machine to be running. It can be locked, but must be powered on.
                  </TooltipContent>
                </Tooltip>
              ) : undefined}
              actions={
                <>
                  {/* Filter dropdown - available in ALL chat views.
                      Shows user-added filters (removable) and pinned filters (non-removable, derived from route).
                      Pinned filters: state views pin a status, label views pin a label, flagged pins the flag. */}
                  {isSessionsNavigation(navState) && (
                    <DropdownMenu onOpenChange={(open) => { if (!open) { setFilterDropdownQuery(''); setFilterAltHeld(false) } }}>
                      <DropdownMenuTrigger asChild>
                        <HeaderIconButton
                          aria-label={t("sidebar.filterChats")}
                          icon={<ListFilter className="h-4 w-4" />}
                          className={(listFilter.size > 0 || labelFilter.size > 0) ? "bg-accent/5 text-accent rounded-[8px] shadow-tinted" : "rounded-[8px]"}
                          style={(listFilter.size > 0 || labelFilter.size > 0) ? { '--shadow-color': 'var(--accent-rgb)' } as React.CSSProperties : undefined}
                        />
                      </DropdownMenuTrigger>
                      <StyledDropdownMenuContent
                        align="end"
                        light
                        minWidth="min-w-[200px]"
                        onKeyDown={(e: React.KeyboardEvent) => {
                          if (e.key === 'Alt') setFilterAltHeld(true)
                          // When on the first menu item and pressing Up, refocus the search input
                          if (e.key === 'ArrowUp' && !filterDropdownQuery.trim()) {
                            const menu = (e.target as HTMLElement).closest('[role="menu"]')
                            const items = menu?.querySelectorAll('[role="menuitem"]')
                            if (items && items.length > 0 && document.activeElement === items[0]) {
                              e.preventDefault()
                              e.stopPropagation()
                              filterDropdownInputRef.current?.focus()
                            }
                          }
                        }}
                        onKeyUp={(e: React.KeyboardEvent) => {
                          if (e.key === 'Alt') setFilterAltHeld(false)
                        }}
                      >
                        {/* Header with title and clear button (only clears user-added filters, never pinned) */}
                        <div className="flex items-center justify-between px-2 py-1.5">
                          <span className="text-xs font-medium text-muted-foreground">{t("sidebar.filterChats")}</span>
                          {(listFilter.size > 0 || labelFilter.size > 0) && (
                            <button
                              onClick={(e) => {
                                e.preventDefault()
                                setListFilter(new Map())
                                setLabelFilter(new Map())
                              }}
                              className="text-xs text-muted-foreground hover:text-foreground"
                            >
                              {t("common.clear")}
                            </button>
                          )}
                        </div>

                        {/* Search input — typing switches from hierarchical submenus to a flat filtered list.
                            stopPropagation prevents Radix from intercepting keys. Arrow/Enter handled for navigation. */}
                        <div className="px-1 pb-3 border-b border-foreground/5">
                          <div className="bg-background rounded-[6px] shadow-minimal px-2 py-1.5">
                            <input
                              ref={filterDropdownInputRef}
                              type="text"
                              value={filterDropdownQuery}
                              onChange={(e) => setFilterDropdownQuery(e.target.value)}
                              onKeyDown={(e) => {
                                // When input is empty, let ArrowDown/ArrowUp blur the input
                                // so Radix's native menu keyboard navigation takes over
                                if (!filterDropdownQuery.trim() && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                                  e.preventDefault()
                                  ;(e.target as HTMLInputElement).blur()
                                  // Focus the first menu item so Radix's keyboard navigation activates
                                  const menu = (e.target as HTMLElement).closest('[role="menu"]')
                                  const firstItem = menu?.querySelector('[role="menuitem"]') as HTMLElement | null
                                  firstItem?.focus()
                                  return
                                }
                                e.stopPropagation()
                                const { states: ms, labels: ml } = filterDropdownResults
                                const total = ms.length + ml.length
                                if (total === 0) return
                                switch (e.key) {
                                  case 'ArrowDown':
                                    e.preventDefault()
                                    setFilterDropdownSelectedIdx(prev => (prev < total - 1 ? prev + 1 : 0))
                                    break
                                  case 'ArrowUp':
                                    e.preventDefault()
                                    setFilterDropdownSelectedIdx(prev => (prev > 0 ? prev - 1 : total - 1))
                                    break
                                  case 'Enter': {
                                    e.preventDefault()
                                    const mode: FilterMode = e.altKey ? 'exclude' : 'include'
                                    const idx = filterDropdownSelectedIdx
                                    if (idx < ms.length) {
                                      // Toggle a status filter
                                      const state = ms[idx]
                                      if (state.id !== pinnedFilters.pinnedStatusId) {
                                        setListFilter(prev => {
                                          const next = new Map(prev)
                                          if (next.has(state.id)) next.delete(state.id)
                                          else next.set(state.id, mode)
                                          return next
                                        })
                                      }
                                    } else {
                                      // Toggle a label filter
                                      const item = ml[idx - ms.length]
                                      if (item && item.id !== pinnedFilters.pinnedLabelId) {
                                        setLabelFilter(prev => {
                                          const next = new Map(prev)
                                          if (next.has(item.id)) next.delete(item.id)
                                          else next.set(item.id, mode)
                                          return next
                                        })
                                      }
                                    }
                                    break
                                  }
                                }
                              }}
                              placeholder={t("sidebar.searchStatusesLabels")}
                              className="w-full bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none"
                              autoFocus
                            />
                          </div>
                        </div>

                        {/* ── Conditional body: hierarchical (no query) vs flat filtered list (has query) ── */}
                        {filterDropdownQuery.trim() === '' ? (
                          <>
                            {/* === HIERARCHICAL MODE (default) === */}

                            {/* Active filter chips: pinned (non-removable) + user-added (removable) */}
                            {(pinnedFilters.pinnedFlagged || pinnedFilters.pinnedStatusId || pinnedFilters.pinnedLabelId || listFilter.size > 0 || labelFilter.size > 0) && (
                              <>
                                {/* Pinned: flagged */}
                                {pinnedFilters.pinnedFlagged && (
                                  <StyledDropdownMenuItem disabled>
                                    <FilterMenuRow
                                      icon={<Flag className="h-3.5 w-3.5" />}
                                      label={t("sidebar.flagged")}
                                      accessory={<Check className="h-3 w-3 text-muted-foreground" />}
                                    />
                                  </StyledDropdownMenuItem>
                                )}
                                {/* Pinned: status from state view */}
                                {(() => {
                                  if (!pinnedFilters.pinnedStatusId) return null
                                  const state = sessionStatuses.find(s => s.id === pinnedFilters.pinnedStatusId)
                                  if (!state) return null
                                  return (
                                    <StyledDropdownMenuItem disabled key={`pinned-status-${state.id}`}>
                                      <FilterMenuRow
                                        icon={state.icon}
                                        label={state.label}
                                        accessory={<Check className="h-3 w-3 text-muted-foreground" />}
                                        iconStyle={state.iconColorable ? { color: state.resolvedColor } : undefined}
                                        noIconContainer
                                      />
                                    </StyledDropdownMenuItem>
                                  )
                                })()}
                                {/* Pinned: label from label view */}
                                {(() => {
                                  if (!pinnedFilters.pinnedLabelId) return null
                                  const label = labelConfigById.get(pinnedFilters.pinnedLabelId)
                                  if (!label) return null
                                  return (
                                    <StyledDropdownMenuItem disabled key={`pinned-label-${label.id}`}>
                                      <FilterMenuRow
                                        icon={<LabelIcon label={label} size="lg" />}
                                        label={label.name}
                                        accessory={<Check className="h-3 w-3 text-muted-foreground" />}
                                      />
                                    </StyledDropdownMenuItem>
                                  )
                                })()}
                                {/* User-added: selected statuses with mode pill (include/exclude) */}
                                {activeStatusFilters.map(({ state, mode }) => {
                                  const applyColor = state.iconColorable
                                  return (
                                    <DropdownMenuSub key={`sel-status-${state.id}`}>
                                      <StyledDropdownMenuSubTrigger onClick={(e) => { e.preventDefault(); setListFilter(prev => { const next = new Map(prev); next.delete(state.id); return next }) }}>
                                        <FilterMenuRow
                                          icon={state.icon}
                                          label={state.label}
                                          accessory={<FilterModeBadge mode={mode} />}
                                          iconStyle={applyColor ? { color: state.resolvedColor } : undefined}
                                          noIconContainer
                                        />
                                      </StyledDropdownMenuSubTrigger>
                                      <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                                        <FilterModeSubMenuItems
                                          mode={mode}
                                          onChangeMode={(newMode) => setListFilter(prev => {
                                            const next = new Map(prev)
                                            next.set(state.id, newMode)
                                            return next
                                          })}
                                          onRemove={() => setListFilter(prev => {
                                            const next = new Map(prev)
                                            next.delete(state.id)
                                            return next
                                          })}
                                        />
                                      </StyledDropdownMenuSubContent>
                                    </DropdownMenuSub>
                                  )
                                })}
                                {/* User-added: selected labels with mode pill (include/exclude) */}
                                {activeLabelFilters.map(({ label, mode }) => {
                                  return (
                                    <DropdownMenuSub key={`sel-label-${label.id}`}>
                                      <StyledDropdownMenuSubTrigger onClick={(e) => { e.preventDefault(); setLabelFilter(prev => { const next = new Map(prev); next.delete(label.id); return next }) }}>
                                        <FilterMenuRow
                                          icon={<LabelIcon label={label} size="lg" />}
                                          label={label.name}
                                          accessory={<FilterModeBadge mode={mode} />}
                                        />
                                      </StyledDropdownMenuSubTrigger>
                                      <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                                        <FilterModeSubMenuItems
                                          mode={mode}
                                          onChangeMode={(newMode) => setLabelFilter(prev => {
                                            const next = new Map(prev)
                                            next.set(label.id, newMode)
                                            return next
                                          })}
                                          onRemove={() => setLabelFilter(prev => {
                                            const next = new Map(prev)
                                            next.delete(label.id)
                                            return next
                                          })}
                                        />
                                      </StyledDropdownMenuSubContent>
                                    </DropdownMenuSub>
                                  )
                                })}
                                <StyledDropdownMenuSeparator />
                              </>
                            )}

                            {/* Statuses submenu - hierarchical with toggle selection */}
                            <DropdownMenuSub>
                              <StyledDropdownMenuSubTrigger>
                                <Inbox className="h-3.5 w-3.5" />
                                <span className="flex-1">{t("sidebar.statuses")}</span>
                              </StyledDropdownMenuSubTrigger>
                              <StyledDropdownMenuSubContent minWidth="min-w-[180px]">
                                {sessionStatuses.map(state => {
                                  const applyColor = state.iconColorable
                                  const isPinned = state.id === pinnedFilters.pinnedStatusId
                                  const currentMode = listFilter.get(state.id)
                                  const isActive = !!currentMode && !isPinned
                                  // Active status → DropdownMenuSub with mode options (Radix safe-triangle hover)
                                  if (isActive) {
                                    return (
                                      <DropdownMenuSub key={state.id}>
                                        <StyledDropdownMenuSubTrigger onClick={(e) => { e.preventDefault(); setListFilter(prev => { const next = new Map(prev); next.delete(state.id); return next }) }}>
                                          <FilterMenuRow
                                            icon={state.icon}
                                            label={state.label}
                                            accessory={<FilterModeBadge mode={currentMode} />}
                                            iconStyle={applyColor ? { color: state.resolvedColor } : undefined}
                                            noIconContainer
                                          />
                                        </StyledDropdownMenuSubTrigger>
                                        <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                                          <FilterModeSubMenuItems
                                            mode={currentMode}
                                            onChangeMode={(newMode) => setListFilter(prev => {
                                              const next = new Map(prev)
                                              next.set(state.id, newMode)
                                              return next
                                            })}
                                            onRemove={() => setListFilter(prev => {
                                              const next = new Map(prev)
                                              next.delete(state.id)
                                              return next
                                            })}
                                          />
                                        </StyledDropdownMenuSubContent>
                                      </DropdownMenuSub>
                                    )
                                  }
                                  // Inactive / pinned status → simple toggleable item
                                  return (
                                    <AltExcludeTooltip key={state.id} show={filterAltHeld && !isPinned}>
                                      <StyledDropdownMenuItem
                                        disabled={isPinned}
                                        onClick={(e) => {
                                          if (isPinned) return
                                          e.preventDefault()
                                          setListFilter(prev => {
                                            const next = new Map(prev)
                                            if (next.has(state.id)) next.delete(state.id)
                                            else next.set(state.id, e.altKey ? 'exclude' : 'include')
                                            return next
                                          })
                                        }}
                                      >
                                        <FilterMenuRow
                                          icon={state.icon}
                                          label={state.label}
                                          accessory={isPinned ? <Check className="h-3 w-3 text-muted-foreground" /> : null}
                                          iconStyle={applyColor ? { color: state.resolvedColor } : undefined}
                                          noIconContainer
                                        />
                                      </StyledDropdownMenuItem>
                                    </AltExcludeTooltip>
                                  )
                                })}
                              </StyledDropdownMenuSubContent>
                            </DropdownMenuSub>

                            {/* Labels submenu - hierarchical tree with recursive submenus */}
                            <DropdownMenuSub>
                              <StyledDropdownMenuSubTrigger>
                                <Tag className="h-3.5 w-3.5" />
                                <span className="flex-1">{t("sidebar.labels")}</span>
                              </StyledDropdownMenuSubTrigger>
                              <StyledDropdownMenuSubContent minWidth="min-w-[180px]">
                                {labelConfigs.length === 0 ? (
                                  <StyledDropdownMenuItem disabled>
                                    <span className="text-muted-foreground">{t("table.noLabelsConfigured")}</span>
                                  </StyledDropdownMenuItem>
                                ) : (
                                  <FilterLabelItems
                                    labels={displayLabelConfigs}
                                    labelFilter={labelFilter}
                                    setLabelFilter={setLabelFilter}
                                    pinnedLabelId={pinnedFilters.pinnedLabelId}
                                    altHeld={filterAltHeld}
                                  />
                                )}
                              </StyledDropdownMenuSubContent>
                            </DropdownMenuSub>

                            {/* Group by submenu - hidden in state sub-views (always date there) */}
                            {!isStateSubView && (
                              <>
                                <StyledDropdownMenuSeparator />
                                <DropdownMenuSub>
                                  <StyledDropdownMenuSubTrigger>
                                    <Layers className="h-3.5 w-3.5" />
                                    <span className="flex-1">{t("sidebar.group")}</span>
                                  </StyledDropdownMenuSubTrigger>
                                  <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                                    <StyledDropdownMenuItem onClick={() => setChatGroupingMode('date')}>
                                      <Calendar className="h-3.5 w-3.5" />
                                      <span className="flex-1">{t("sidebar.groupByDate")}</span>
                                      {chatGroupingMode === 'date' && <Check className="h-3 w-3 text-muted-foreground" />}
                                    </StyledDropdownMenuItem>
                                    <StyledDropdownMenuItem onClick={() => setChatGroupingMode('status')}>
                                      <Inbox className="h-3.5 w-3.5" />
                                      <span className="flex-1">{t("sidebar.groupByStatus")}</span>
                                      {chatGroupingMode === 'status' && <Check className="h-3 w-3 text-muted-foreground" />}
                                    </StyledDropdownMenuItem>
                                    <StyledDropdownMenuItem onClick={() => setChatGroupingMode('unread')}>
                                      <MailOpen className="h-3.5 w-3.5" />
                                      <span className="flex-1">{t("sidebar.groupByUnread")}</span>
                                      {chatGroupingMode === 'unread' && <Check className="h-3 w-3 text-muted-foreground" />}
                                    </StyledDropdownMenuItem>
                                  </StyledDropdownMenuSubContent>
                                </DropdownMenuSub>
                              </>
                            )}

                            <StyledDropdownMenuSeparator />
                            <StyledDropdownMenuItem
                              onClick={() => {
                                setTarget(null)
                                setSearchActive(true)
                              }}
                            >
                              <Search className="h-3.5 w-3.5" />
                              <span className="flex-1">{t("sidebar.search")}</span>
                            </StyledDropdownMenuItem>
                          </>
                        ) : (
                          <>
                            {/* === FLAT FILTERED MODE (has query) ===
                                Uses the same filter/score logic as the # inline menu.
                                Shows matching statuses and labels in a single flat list.
                                Supports keyboard navigation (ArrowUp/Down/Enter in input). */}
                            {filterDropdownResults.states.length === 0 && filterDropdownResults.labels.length === 0 ? (
                              <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                                No matching statuses or labels
                              </div>
                            ) : (
                              <div ref={filterDropdownListRef} className="max-h-[240px] overflow-y-auto py-1">
                                {/* Matched statuses */}
                                {filterDropdownResults.states.length > 0 && (
                                  <>
                                    <div className="px-3 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground/60 uppercase tracking-wider">
                                      Statuses
                                    </div>
                                    {filterDropdownResults.states.map((state, index) => {
                                      const applyColor = state.iconColorable
                                      const isPinned = state.id === pinnedFilters.pinnedStatusId
                                      const currentMode = listFilter.get(state.id)
                                      const isHighlighted = index === filterDropdownSelectedIdx
                                      const isActive = !!currentMode && !isPinned
                                      // Active status → DropdownMenuSub with mode options
                                      if (isActive) {
                                        return (
                                          <DropdownMenuSub key={`flat-status-${state.id}`}>
                                            <StyledDropdownMenuSubTrigger
                                              data-filter-selected={isHighlighted}
                                              onMouseEnter={() => setFilterDropdownSelectedIdx(index)}
                                              className={cn("mx-1", isHighlighted && "bg-foreground/5")}
                                              onClick={(e) => { e.preventDefault(); setListFilter(prev => { const next = new Map(prev); next.delete(state.id); return next }) }}
                                            >
                                              <FilterMenuRow
                                                icon={state.icon}
                                                label={state.label}
                                                accessory={<FilterModeBadge mode={currentMode} />}
                                                iconStyle={applyColor ? { color: state.resolvedColor } : undefined}
                                                noIconContainer
                                              />
                                            </StyledDropdownMenuSubTrigger>
                                            <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                                              <FilterModeSubMenuItems
                                                mode={currentMode}
                                                onChangeMode={(newMode) => setListFilter(prev => {
                                                  const next = new Map(prev)
                                                  next.set(state.id, newMode)
                                                  return next
                                                })}
                                                onRemove={() => setListFilter(prev => {
                                                  const next = new Map(prev)
                                                  next.delete(state.id)
                                                  return next
                                                })}
                                              />
                                            </StyledDropdownMenuSubContent>
                                          </DropdownMenuSub>
                                        )
                                      }
                                      // Inactive / pinned status → plain div with click-to-toggle
                                      return (
                                        <AltExcludeTooltip key={`flat-status-${state.id}`} show={filterAltHeld && !isPinned}>
                                          <div
                                            data-filter-selected={isHighlighted}
                                            onMouseEnter={() => setFilterDropdownSelectedIdx(index)}
                                            onClick={(e) => {
                                              if (isPinned) return
                                              e.preventDefault()
                                              setListFilter(prev => {
                                                const next = new Map(prev)
                                                if (next.has(state.id)) next.delete(state.id)
                                                else next.set(state.id, e.altKey ? 'exclude' : 'include')
                                                return next
                                              })
                                            }}
                                            className={cn(
                                              // SVG sizing matches StyledDropdownMenuSubTrigger so icons render at the same size
                                              "flex cursor-pointer select-none items-center gap-2 rounded-[4px] mx-1 px-2 py-1.5 text-sm [&_svg:not([class*='size-'])]:size-4 [&_svg]:shrink-0",
                                              isHighlighted && "bg-foreground/5",
                                              isPinned && "opacity-50 pointer-events-none",
                                            )}
                                          >
                                            <FilterMenuRow
                                              icon={state.icon}
                                              label={state.label}
                                              accessory={isPinned ? <Check className="h-3 w-3 text-muted-foreground" /> : null}
                                              iconStyle={applyColor ? { color: state.resolvedColor } : undefined}
                                              noIconContainer
                                            />
                                          </div>
                                        </AltExcludeTooltip>
                                      )
                                    })}
                                  </>
                                )}
                                {/* Separator between sections */}
                                {filterDropdownResults.states.length > 0 && filterDropdownResults.labels.length > 0 && (
                                  <div className="my-1 mx-2 border-t border-border/40" />
                                )}
                                {/* Matched labels — flat list with parent breadcrumbs */}
                                {filterDropdownResults.labels.length > 0 && (
                                  <>
                                    <div className="px-3 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground/60 uppercase tracking-wider">
                                      Labels
                                    </div>
                                    {filterDropdownResults.labels.map((item, index) => {
                                      // Offset by state count for unified index
                                      const flatIndex = filterDropdownResults.states.length + index
                                      const isPinned = item.id === pinnedFilters.pinnedLabelId
                                      const currentMode = labelFilter.get(item.id)
                                      const isHighlighted = flatIndex === filterDropdownSelectedIdx
                                      const isActive = !!currentMode && !isPinned
                                      const labelDisplay = item.parentPath
                                        ? <><span className="text-muted-foreground">{item.parentPath}</span>{item.label}</>
                                        : item.label
                                      // Active label → DropdownMenuSub with mode options
                                      if (isActive) {
                                        return (
                                          <DropdownMenuSub key={`flat-label-${item.id}`}>
                                            <StyledDropdownMenuSubTrigger
                                              data-filter-selected={isHighlighted}
                                              onMouseEnter={() => setFilterDropdownSelectedIdx(flatIndex)}
                                              className={cn("mx-1", isHighlighted && "bg-foreground/5")}
                                              onClick={(e) => { e.preventDefault(); setLabelFilter(prev => { const next = new Map(prev); next.delete(item.id); return next }) }}
                                            >
                                              <FilterMenuRow
                                                icon={<LabelIcon label={item.config} size="lg" />}
                                                label={labelDisplay}
                                                accessory={<FilterModeBadge mode={currentMode} />}
                                              />
                                            </StyledDropdownMenuSubTrigger>
                                            <StyledDropdownMenuSubContent minWidth="min-w-[140px]">
                                              <FilterModeSubMenuItems
                                                mode={currentMode}
                                                onChangeMode={(newMode) => setLabelFilter(prev => {
                                                  const next = new Map(prev)
                                                  next.set(item.id, newMode)
                                                  return next
                                                })}
                                                onRemove={() => setLabelFilter(prev => {
                                                  const next = new Map(prev)
                                                  next.delete(item.id)
                                                  return next
                                                })}
                                              />
                                            </StyledDropdownMenuSubContent>
                                          </DropdownMenuSub>
                                        )
                                      }
                                      // Inactive / pinned label → plain div with click-to-toggle
                                      return (
                                        <AltExcludeTooltip key={`flat-label-${item.id}`} show={filterAltHeld && !isPinned}>
                                          <div
                                            data-filter-selected={isHighlighted}
                                            onMouseEnter={() => setFilterDropdownSelectedIdx(flatIndex)}
                                            onClick={(e) => {
                                              if (isPinned) return
                                              e.preventDefault()
                                              setLabelFilter(prev => {
                                                const next = new Map(prev)
                                                if (next.has(item.id)) next.delete(item.id)
                                                else next.set(item.id, e.altKey ? 'exclude' : 'include')
                                                return next
                                              })
                                            }}
                                            className={cn(
                                              // SVG sizing matches StyledDropdownMenuSubTrigger so icons render at the same size
                                              "flex cursor-pointer select-none items-center gap-2 rounded-[4px] mx-1 px-2 py-1.5 text-sm [&_svg:not([class*='size-'])]:size-4 [&_svg]:shrink-0",
                                              isHighlighted && "bg-foreground/5",
                                              isPinned && "opacity-50 pointer-events-none",
                                            )}
                                          >
                                            <FilterMenuRow
                                              icon={<LabelIcon label={item.config} size="lg" />}
                                              label={labelDisplay}
                                              accessory={isPinned ? <Check className="h-3 w-3 text-muted-foreground" /> : null}
                                            />
                                          </div>
                                        </AltExcludeTooltip>
                                      )
                                    })}
                                  </>
                                )}
                              </div>
                            )}
                          </>
                        )}
                      </StyledDropdownMenuContent>
                    </DropdownMenu>
                  )}
                  {/* Add Automation button (only for automations mode) */}
                  {isAutomationsNavigation(navState) && automationWorkspace && (
                    <EditPopover
                      trigger={
                        <HeaderIconButton
                          icon={<Plus className="h-4 w-4" />}
                          tooltip={t("sidebarMenu.addAutomation")}
                        />
                      }
                      {...getEditConfig(isScheduledRoute ? 'scheduled-task' : 'automation-config', automationWorkspace.rootPath)}
                      conversationWorkspaceId={automationWorkspace.id}
                    />
                  )}
                </>
              }
            />
            {/* Content: SessionList, SourcesListPanel, or SettingsNavigator based on navigation state */}
            {isAutomationsNavigation(navState) && automationWorkspace && (
              /* Automations List - filtered by type if automationFilter is active */
              <AutomationsListPanel
                automations={automations}
                automationFilter={automationListFilter}
                onAutomationClick={handleAutomationSelect}
                onTestAutomation={handleTestAutomation}
                onToggleAutomation={handleToggleAutomation}
                onDuplicateAutomation={handleDuplicateAutomation}
                onRefresh={refreshAutomations}
                onDeleteAutomation={handleDeleteAutomation}
                selectedAutomationId={isAutomationsNavigation(navState) && navState.details ? navState.details.automationId : null}
                workspaceRootPath={automationWorkspace?.rootPath}
                activeWorkspaceId={automationWorkspace?.id}
                workspaces={workspaces}
              />
            )}
            {isSessionsNavigation(navState) && !hideSessionListNavigator && (
              /* Sessions List */
              <>
                {/* SessionList: Scrollable list of session cards */}
                {/* Key on sidebarMode forces full remount when switching views, skipping animations */}
                <SessionList
                  key={sessionFilter?.kind}
                  onDelete={handleDeleteSession}
                  onFlag={onFlagSession}
                  onUnflag={onUnflagSession}
                  onArchive={onArchiveSession}
                  onUnarchive={onUnarchiveSession}
                  onSessionStatusChange={onSessionStatusChange}
                  onRename={onRenameSession}
                  onFocusChatInput={(targetSessionId) => {
                    focusChatInputForSession(targetSessionId ?? focusedSessionId ?? session.selected)
                  }}
                  onNavigateToView={(view) => {
                    if (view === 'allSessions') {
                      navigate(routes.view.allSessions())
                    } else if (view === 'flagged') {
                      navigate(routes.view.flagged())
                    }
                  }}
                  searchActive={searchActive}
                  searchQuery={searchQuery}
                  onSearchChange={setSearchQuery}
                  onSearchClose={() => {
                    setSearchActive(false)
                    setSearchQuery('')
                  }}
                  sessionStatuses={sessionStatuses}
                  evaluateViews={evaluateViews}
                  labels={displayLabelConfigs}
                  onLabelsChange={handleSessionLabelsChange}
                  groupingMode={chatGroupingMode}
                  workspaceId={activeWorkspaceId ?? undefined}
                  remoteWorkspaceId={remoteWorkspaceId}
                  statusFilter={listFilter}
                  labelFilterMap={labelFilter}
                  focusedSessionId={panelCount === 0 ? null : panelCount > 1 ? focusedSessionId : undefined}
                  onNavigateToSession={panelCount > 1 ? navigateToSessionInPanel : undefined}
                  activeChatMatchInfo={chatMatchInfo}
                  hasRemoteWorkspaces={hasRemoteWorkspaces}
                  isCompactMode={isAutoCompact}
                />
              </>
            )}
              </>
            )}
            </div>
          }
          navigatorWidth={hideSessionListNavigator
            ? 0
            : isAutoCompact
              ? navigatorPanelWidth
              : (effectiveSidebarAndNavigatorHidden ? 0 : visibleSessionListWidth)}
          navigatorResizeSash={!effectiveSidebarAndNavigatorHidden && !hideSessionListNavigator ? (
            <div
              ref={sessionListHandleRef}
              data-panel-role="navigator-resize-sash"
              role="separator"
              aria-orientation="vertical"
              aria-label={isNovelWorkspaceNavigatorActive ? t('writing.workspace') : t('sidebar.allSessions')}
              onMouseDown={(e) => { beginResize('session-list', e) }}
              onMouseMove={(e) => {
                if (sessionListHandleRef.current) {
                  const rect = sessionListHandleRef.current.getBoundingClientRect()
                  setSessionListHandleY(e.clientY - rect.top)
                }
              }}
              onMouseLeave={() => {
                if (isResizing !== 'session-list') {
                  setSessionListHandleY(null)
                }
              }}
              className="relative h-full cursor-col-resize flex justify-center shrink-0 z-dropdown"
              style={{ width: 0 }}
            >
              <div
                className="absolute top-0 bottom-0 left-1/2 -translate-x-1/2 flex justify-center cursor-col-resize"
                style={{ width: PANEL_SASH_HIT_WIDTH }}
              >
                <div
                  className="absolute inset-y-0 left-1/2 -translate-x-1/2"
                  style={{
                    ...getResizeGradientStyle(sessionListHandleY, sessionListHandleRef.current?.clientHeight ?? null),
                    width: PANEL_SASH_LINE_WIDTH,
                  }}
                />
              </div>
            </div>
          ) : null}
          isSidebarAndNavigatorHidden={contentNeedsStoplightCompensation}
          stoplightLeadingInset={contentHeaderLeadingInset ?? undefined}
          isCompact={isAutoCompact}
          isResizing={!!isResizing}
          hidePanelCloseButton={showPrimarySidebar}
          rightSidebarButton={isAutoCompact
            ? (isNovelWorkspaceNavigatorActive ? rightWorkspaceToggleButton : undefined)
            : (!rightWorkspaceVisible ? rightWorkspaceToggleButton : undefined)}
          contentPanelMinWidth={showWritingDocumentColumn ? WRITING_ASSISTANT_MIN_WIDTH : PANEL_MIN_WIDTH}
        />
          </div>
        <RightWorkspaceHost
          visible={canMountRightWorkspace && rightWorkspaceVisible}
          suspendedByRoute={!isWorkspaceContentRoute}
          width={rightWorkspaceEffectiveWidth}
          isResizing={isResizing === 'document-dock'}
          maximized={isRightWorkspaceMaximizedForHost}
          onReturnToChat={() => {
            pendingRightWorkspaceRevealRef.current = false
            setRightWorkspaceMaximized(false)
          }}
          previewCollapse={rightDragPreviewCollapse}
          stoplightLeadingInset={!isActivityRailVisible && isRightWorkspaceMaximizedForHost ? activityRailWidth + 16 : undefined}
          headerTrailingSlot={(
            <HeaderIconButton
              data-testid="right-workspace-maximize-toggle"
              icon={isRightWorkspaceMaximizedForHost ? <Minimize2 className="h-4 w-4" strokeWidth={1.7} /> : <Maximize2 className="h-4 w-4" strokeWidth={1.7} />}
              tooltip={isRightWorkspaceMaximizedForHost ? t('tabStrip.restore', '还原分栏视图') : t('tabStrip.maximize', '铺满主区')}
              aria-label={isRightWorkspaceMaximizedForHost ? t('tabStrip.restore', '还原分栏视图') : t('tabStrip.maximize', '铺满主区')}
              aria-pressed={isRightWorkspaceMaximizedForHost}
              onClick={handleToggleRightWorkspaceMaximize}
              className="h-[26px] w-[26px] rounded-lg"
            />
          )}
          onResizeStart={beginResize}
          keyboardResize={{
            min: RIGHT_WORKSPACE_MIN_WIDTH,
            max: getRightWorkspaceMaxWidth({ shellWidth, activityRailWidth: activityRailOffset, navigatorWidth: visibleSessionListWidth }),
            onChange: width => {
              lastExpandedRightWorkspaceWidthRef.current = width
              latestRightWorkspaceWidthRef.current = width
              setRightWorkspaceWidth(width)
              storage.set(storage.KEYS.rightWorkspaceWidth, width)
            },
          }}
          onClose={handleToggleRightWorkspace}
          panelRef={navigatorPanelRef}
          capabilities={rightWorkspaceCapabilities}
          activeCapability={activeRightCapability}
          onSelectCapability={handleSelectRightCapability}
          headerCenterSlot={!isFreeConversationRuntime && activeRightCapability === 'files' ? writingWorkspaceHeader : undefined}
        />
        </div>

        {showActivityRail ? activityRailControls : null}
      </div>

      {isAutoCompact && <CompactWorkspaceDialog
        open={compactWorkspaceRoot !== null && compactWorkspaceRoot === novelWorkspaceRoot}
        onClose={() => { void ensureNovelDocumentSaved().then(saved => { if (saved) setCompactWorkspaceRoot(null) }) }}
        header={writingWorkspaceHeader}
        directory={workspaceDirectoryVisible ? activityWorkspaceDirectory : undefined}
      >
        {annotatableDocumentSurface}
      </CompactWorkspaceDialog>}

      <WhatsNewAnnouncementDialog
        open={showWhatsNewAnnouncement}
        copy={whatsNewAnnouncementCopy}
        accentColor={whatsNewManifest?.accentColor}
        onOpenChange={handleWhatsNewAnnouncementOpenChange}
        onShowDetails={handleWhatsNewAnnouncementDetailsClick}
      />

      <SettingsDialog
        open={settingsSubpage !== null}
        selectedSubpage={settingsSubpage ?? 'app'}
        availableSubpages={isProjectRuntime ? undefined : GLOBAL_SETTINGS_SUBPAGES}
        onSelectSubpage={handleSettingsClick}
        onClose={closeSettings}
      />

      {/* What's New overlay */}
      <DocumentFormattedMarkdownOverlay
        isOpen={showWhatsNew}
        onClose={() => setShowWhatsNew(false)}
        content={releaseNotesContent}
        onOpenUrl={(url) => window.electronAPI.openUrl(url)}
      />

      <GlobalSearchDialog
        open={globalSearchOpen}
        onOpenChange={setGlobalSearchOpen}
        workspaceId={activeWorkspaceId ?? undefined}
        workspaceLabel={activeWorkspace?.name}
        remoteWorkspaceId={remoteWorkspaceId}
        workspaces={workspaces}
        novelFiles={novelWorkspaceFiles}
        formatNovelFileTitle={formatGlobalSearchNovelFileTitle}
        onOpenWorkspace={onSelectWorkspace}
        onOpenSession={(workspaceId, sessionId, query) => {
          setSearchActive(false)
          setSearchQuery('')
          setTarget({ workspaceId, sessionId, query })
          void handleActivitySessionSelect(sessionId, workspaceId)
        }}
        onOpenNovelFile={handleSelectNovelFileByPath}
      />

      {/* Delete automation confirmation dialog */}
      <Dialog open={!!automationPendingDelete} onOpenChange={(open) => { if (!open) setAutomationPendingDelete(null) }}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{t("dialog.deleteAutomation.title")}</DialogTitle>
            <DialogDescription>
              <Trans
                i18nKey="dialog.deleteAutomation.description"
                values={{ name: pendingDeleteAutomation?.name }}
                components={{ strong: <strong /> }}
              />
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAutomationPendingDelete(null)}>{t("common.cancel")}</Button>
            <Button variant="destructive" onClick={confirmDeleteAutomation}>{t("common.delete")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Send to Workspace dialog (driven by sendToWorkspaceAtom) */}
      {sendToWorkspaceIds.length > 0 ? (
        <SendToWorkspaceDialog
          open={true}
          onOpenChange={(open) => { if (!open) setSendToWorkspaceIds([]) }}
          sessionIds={sendToWorkspaceIds}
          workspaces={workspaces}
          activeWorkspaceId={activeWorkspaceId}
          onTransferComplete={handleTransferComplete}
        />
      ) : null}

      <WorkspaceCreateEntryDialog
        target={workspaceCreateEntryTarget}
        value={workspaceCreateEntryValue}
        busy={workspaceCreatingEntry}
        onValueChange={setWorkspaceCreateEntryValue}
        onClose={() => {
          setWorkspaceCreateEntryTarget(null)
          setWorkspaceCreateEntryValue('')
        }}
        onSubmit={handleSubmitWorkspaceCreateEntry}
      />

      <RenameDialog
        open={novelProjectRenameOpen}
        onOpenChange={setNovelProjectRenameOpen}
        title={t('common.rename')}
        value={novelProjectRenameValue}
        onValueChange={setNovelProjectRenameValue}
        onSubmit={handleSubmitNovelProjectRename}
      />

      <DocumentRecoveryDialog
        recovery={recoveryTarget}
        visible={recoveryDialogVisible}
        externalChanged={recoveryExternalChanged}
        missingOriginal={recoveryMissing}
        draftPresent={recoveryDraftPresent}
        error={recoveryError}
        errorKind={recoveryErrorKind}
        busy={recoveryBusy}
        onRestore={() => { void restoreDocumentRecovery(false) }}
        onRestoreExternal={() => { void restoreDocumentRecovery(true) }}
        onDiscard={() => { void discardDocumentRecovery() }}
        onDismiss={dismissDocumentRecovery}
      />

      {/* Messaging dialogs (pairing-code + WA connect) — driven by messagingDialogAtom.
          Mounted here so they survive context-menu / dropdown close. */}
      <MessagingDialogHost />
      <DiagnosticBundleDialog />
      <FirstRunTour />

    </AppShellProvider>
  )
}
