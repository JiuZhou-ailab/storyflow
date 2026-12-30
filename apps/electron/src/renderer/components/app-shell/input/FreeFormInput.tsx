// input: Session draft text, attachments, reply-scoped suggestions, skill/model/source/permission controls, and processing state
// output: Free-form chat composer that submits messages and manages chat input affordances
// pos: Main app-shell message composer above the session transcript

import * as React from 'react'
import { useTranslation } from "react-i18next"
import { usePendingAction } from './usePendingAction'
import { toast } from 'sonner'
import { AnimatePresence, motion, useIsPresent } from 'motion/react'
import {
  Paperclip,
  ArrowUp,
  Square,
  Check,
  DatabaseZap,
  ChevronDown,
  AlertCircle,
  Brain,
  Image as ImageIcon,
  Info,
} from 'lucide-react'
import { Spinner } from '@craft-agent/ui'
import type { DraftFile } from '@/lib/drafts'
import type { SessionSendResult } from '@/contexts/session-creation-transaction'
import type { DraftClaim, SendReceipt, SessionDrafts } from '@/lib/session-drafts'

import * as storage from '@/lib/local-storage'
import { Button } from '@/components/ui/button'
import {
  InlineSlashCommand,
  useInlineSlashCommand,
  replaceSlashSkillSelection,
  type SlashCommandId,
} from '@/components/ui/slash-command-menu'
import {
  InlineMentionMenu,
  useInlineMention,
  type MentionItem,
  type MentionFileReference,
} from '@/components/ui/mention-menu'
import {
  InlineLabelMenu,
  useInlineLabelMenu,
} from '@/components/ui/label-menu'
import type { LabelConfig } from '@craft-agent/shared/labels'
import type { NextMessageSuggestion } from '@craft-agent/shared/protocol'
import { parseMentions } from '@/lib/mentions'
import { getCursorPosition, RichTextInput, type RichTextInputChangeMeta, type RichTextInputHandle } from '@/components/ui/rich-text-input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@craft-agent/ui'
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
} from '@/components/ui/styled-dropdown'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { coerceInputText } from '@/lib/input-text'
import { subscribeSendMessageKey } from '@/lib/input-settings'
import { getManagedModelDisplayName } from '@/lib/managed-model-display-name'
import { isMac } from '@/lib/platform'
import { applySmartTypography } from '@/lib/smart-typography'
import { AttachmentPreview } from '../AttachmentPreview'
import { ImageSupportWarningBanner } from './ImageSupportWarningBanner'
import { ANTHROPIC_MODELS, getModelShortName, getModelDisplayName, getModelContextWindow, type ModelDefinition } from '@config/models'
import { MANAGED_MODEL_CATALOG } from '@config/managed-model-catalog'
import {
  resolveEffectiveConnectionSlug,
  isCompatProvider,
  isLocalConnection,
  isManagedLlmConnectionSlug,
  modelSupportsImages,
  modelSupportsThinking,
  modelSupportsThinkingLevel,
  resolveModelThinkingLevel,
  setModelSupportsImages,
  type LlmConnection,
} from '@config/llm-connections'
import { EditPopover, getEditConfig } from '@/components/ui/EditPopover'
import { SourceAvatar } from '@/components/ui/source-avatar'
import { SourceSelectorPopover } from '@/components/ui/SourceSelectorPopover'
import { InputAddMenu } from './InputAddMenu'
import { ConnectionIcon } from '@/components/icons/ConnectionIcon'
import { FreeFormInputContextBadge } from './FreeFormInputContextBadge'
import type { FileAttachment, LoadedSource, LoadedSkill, LlmConnectionWithStatus } from '../../../../shared/types'
import type { SessionStatus } from '@/config/session-status-config'
import { PERMISSION_MODE_ORDER, type PermissionMode } from '@craft-agent/shared/agent/modes'
import { type ThinkingLevel, THINKING_LEVELS } from '@craft-agent/shared/agent/thinking-levels'
import { useEscapeInterrupt } from '@/context/EscapeInterruptContext'
import { hasOpenOverlay } from '@/lib/overlay-detection'
import { ToolbarStatusSlot } from './ToolbarStatusSlot'
import { buildPlanApprovalMessage } from '../plan-approval-message'
import { shouldHandleScopedInputEvent } from './input-event-guards'
import { clearPendingFocusForSession, consumePendingFocusForSession } from './focus-input-events'
import {
  getRecentWorkingDirs,
  addRecentWorkingDir,
} from './working-directory-history'
import { CompactPermissionModeSelector } from './CompactPermissionModeSelector'
import { DesktopPermissionModeSelector } from './DesktopPermissionModeSelector'
import { WorkingDirectoryBadge } from './WorkingDirectoryBadge'
import { formatTokenCount, resolveContextUsage } from './context-usage'
import { formatManagedModelPrice } from './model-pricing'
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_MIB,
  oversizedAttachmentNames,
  MAX_DROPPED_ATTACHMENT_FILES,
  assignSharedInputHandle,
  getPrimaryInputAction,
  getAttachmentBatchLimitError,
  groupModelMenuOptions,
  isCompositionInput,
  splitModelName,
  collectDroppedFiles,
  readAttachmentBatch,
  resolveAutoCapitalisedInput,
  resolveReportedHeight,
  shouldShowTextInput,
  type ModelMenuOption,
  type ModelMenuSeries,
} from './free-form-input-behavior'

function stripPiPrefixForDisplay(value: string): string {
  return value.startsWith('pi/') ? value.slice(3) : value
}

function toModelMenuOption(model: ModelDefinition | string): ModelMenuOption {
  if (typeof model === 'string') {
    return {
      id: model,
      name: stripPiPrefixForDisplay(getModelDisplayName(model)),
      series: stripPiPrefixForDisplay(getModelShortName(model)),
    }
  }

  const name = model.name ?? stripPiPrefixForDisplay(model.id)
  return {
    id: model.id,
    name,
    series: model.shortName?.trim() || name,
    description: model.description,
    descriptionKey: model.descriptionKey,
    pricing: model.pricing,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.fallbackCapabilities?.maxOutputTokens,
  }
}

interface ModelDetailsTarget {
  key: string
  option: ModelMenuOption
  connection?: LlmConnection
}

// Every row shares these columns: name, price, details button, image input, current mark.
// Cells carry their own left padding, so a column no row uses takes no space.
const MODEL_MENU_GRID = 'grid grid-cols-[minmax(0,1fr)_repeat(4,auto)] gap-y-[2px]'
const MODEL_MENU_ROW = 'col-span-full grid grid-cols-subgrid items-center gap-x-0 pr-[8px]'
// Only the focused row is highlighted. Radix moves focus with the pointer, so a separate hover
// fill would light up a second row when the keyboard moves away from a resting pointer.
const MENU_ROW_HIGHLIGHT = 'hover:bg-transparent data-[highlighted]:bg-foreground/5'
const MENU_LABEL = 'col-span-full select-none px-[8px] pb-[2px] pt-[8px] text-[12px] font-medium leading-[16px] text-muted-foreground'
const MENU_NOTE = 'col-span-full select-none whitespace-normal px-[8px] pb-[4px] text-[12px] leading-[16px] text-muted-foreground'

// Two buttons need more fixed width than the single one they replaced. In narrow panels drop the
// chevrons and tighten the spacing, so that width comes out of decoration and not the model name.
const NARROW_PANEL_BUTTON = '@max-[580px]/panel:gap-0.5 @max-[580px]/panel:px-1.5'
const NARROW_PANEL_HIDDEN = '@max-[580px]/panel:hidden'

function formatFollowUpChipText(text: string, fallback: string, maxLength = 50): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return fallback

  return normalized.length > maxLength
    ? `${normalized.slice(0, maxLength - 1).trimEnd()}…`
    : normalized
}


/** Platform-specific modifier key for keyboard shortcuts */
const cmdKey = isMac ? '⌘' : 'Ctrl'

/** Default rotating placeholders are now generated inside FreeFormInput via useMemo + t() */

/** Fisher-Yates shuffle — returns a new array in random order */
function shuffleArray<T>(array: T[]): T[] {
  const shuffled = [...array]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }
  return shuffled
}

export interface FollowUpInputItem {
  id: string
  messageId: string
  annotationId: string
  index?: number
  noteLabel: string
  selectedText: string
  color?: string
}

export interface ComposerAttachmentDraft {
  hasAttachments: () => boolean
  discardPending: () => void
}

export interface FreeFormInputProps {
  /** Placeholder text(s) for the textarea - can be array for rotation */
  placeholder?: string | string[]
  nextMessageSuggestion?: NextMessageSuggestion
  /** Whether input is disabled */
  disabled?: boolean
  /** Whether the session is currently processing */
  isProcessing?: boolean
  /** Callback when message is submitted (skillSlugs from slash-selected skill tokens) */
  onSubmit: (message: string, attachments?: FileAttachment[], skillSlugs?: string[], receipt?: SendReceipt) => SessionSendResult | Promise<SessionSendResult>
  /** Callback to stop processing. Pass silent=true to skip "Response interrupted" message */
  onStop?: (silent?: boolean) => void | Promise<void>
  /** External ref for the input */
  inputRef?: React.RefObject<RichTextInputHandle>
  /** Current model ID */
  currentModel: string
  /** Callback when model changes (includes connection slug for proper persistence) */
  onModelChange: (model: string, connection?: string) => void | Promise<void>
  // Thinking level (session-level setting)
  /** Current thinking level ('off', 'think', 'max') */
  thinkingLevel?: ThinkingLevel
  /** Callback when thinking level changes */
  onThinkingLevelChange?: (level: ThinkingLevel) => void
  // Advanced options
  permissionMode?: PermissionMode
  onPermissionModeChange?: (mode: PermissionMode) => void
  /** Enabled permission modes for Shift+Tab cycling (min 2 modes) */
  enabledModes?: PermissionMode[]
  // Controlled input value (for persisting across mode switches and conversation changes)
  /** Current input value - if provided, component becomes controlled */
  inputValue?: string
  /** Callback when input value changes */
  onInputChange?: (value: string) => void
  /** Persisted attachment draft for this session (seeds local state on session switch) */
  attachmentsValue?: FileAttachment[]
  /** Callback when attachment list changes (add, remove, clear on send) */
  onAttachmentsChange?: (attachments: FileAttachment[]) => void
  /** Owns this draft across mounts. Without it the composer clears its own text (popovers). */
  sessionDrafts?: SessionDrafts
  attachmentDraftRef?: React.Ref<ComposerAttachmentDraft>
  /** When true, removes container styling (shadow, bg, rounded) - used when wrapped by InputContainer */
  unstyled?: boolean
  /** Callback when component height changes (for external animation sync) */
  onHeightChange?: (height: number) => void
  /** Callback when focus state changes */
  onFocusChange?: (focused: boolean) => void
  // Source selection
  /** Available sources (enabled only) */
  sources?: LoadedSource[]
  /** Currently enabled source slugs for this session */
  enabledSourceSlugs?: string[]
  /** Callback when source selection changes */
  onSourcesChange?: (slugs: string[]) => void
  // Skill selection (for slash commands)
  /** Available skills for slash command autocomplete */
  skills?: LoadedSkill[]
  /** Files that can be mentioned by display name while preserving their paths. */
  mentionFiles?: MentionFileReference[]
  // Label selection (for #labels)
  /** Available labels for #label autocomplete */
  labels?: LabelConfig[]
  /** Currently applied session labels */
  sessionLabels?: string[]
  /** Callback when a label is added via # menu */
  onLabelAdd?: (labelId: string) => void
  /** Workspace ID for loading skill icons */
  workspaceId?: string
  /** Current working directory path */
  workingDirectory?: string
  /** Callback when working directory changes */
  onWorkingDirectoryChange?: (path: string) => void
  /** Session folder path (for "Reset to Session Root" option) */
  sessionFolderPath?: string
  /** Session ID for scoping events like approve-plan */
  sessionId?: string
  /** Current session status of the session (for # menu state selection) */
  currentSessionStatus?: string
  /** Disable send action (for tutorial guidance) */
  disableSend?: boolean
  /** Whether the session is empty (no messages yet) - affects context badge prominence */
  isEmptySession?: boolean
  /** Context status for showing compaction indicator and token usage */
  contextStatus?: {
    /** True when SDK is actively compacting the conversation */
    isCompacting?: boolean
    /** Context tokens currently occupying the model context window */
    contextTokens?: number
    /** Model's context window size in tokens */
    contextWindow?: number
  }
  /** Follow-up annotations shown as context chips above the input */
  followUpItems?: FollowUpInputItem[]
  /** Callback when user clicks a follow-up chip body */
  onFollowUpClick?: (item: FollowUpInputItem, anchor?: { x: number; y: number }) => void
  /** Callback when user clicks the follow-up index badge */
  onFollowUpIndexClick?: (item: FollowUpInputItem) => void
  /** Enable compact mode - hides attach, sources, working directory for popover embedding */
  compactMode?: boolean
  // Connection selection (hierarchical connection → model selector)
  /** Current LLM connection slug (locked after first message) */
  currentConnection?: string
  /** Callback when connection changes (only works when session is empty) */
  onConnectionChange?: (connectionSlug: string) => void
  /** When true, the session's locked connection has been removed */
  connectionUnavailable?: boolean
  /** All available LLM connections for model and connection controls. */
  llmConnections?: LlmConnectionWithStatus[]
  /** Default LLM connection slug for the current workspace. */
  workspaceDefaultConnection?: string
  /** Refresh connections after editing model capabilities. */
  refreshLlmConnections?: () => Promise<void>
  /** Workflow states available in the # menu. */
  sessionStatuses?: SessionStatus[]
  /** Callback when a state is selected from the # menu. */
  onSessionStatusChange?: (stateId: string) => void
  /** Workspace root path for label-edit actions. */
  workspaceRootPath?: string | null
  /** Whether this input belongs to the focused panel. */
  isFocusedPanel?: boolean
}

/**
 * FreeFormInput - Self-contained textarea input with attachments and controls
 *
 * Features:
 * - Auto-growing textarea
 * - File attachments via button or drag-drop
 * - Slash commands menu
 * - Model selector
 * - Active option badges
 */
export function FreeFormInput({
  placeholder,
  nextMessageSuggestion,
  disabled = false,
  isProcessing = false,
  onSubmit,
  onStop,
  inputRef: externalInputRef,
  currentModel,
  onModelChange,
  thinkingLevel = 'medium',
  onThinkingLevelChange,
  permissionMode = 'ask',
  onPermissionModeChange,
  enabledModes = PERMISSION_MODE_ORDER,
  inputValue,
  onInputChange,
  attachmentsValue,
  onAttachmentsChange,
  sessionDrafts,
  attachmentDraftRef,
  unstyled = false,
  onHeightChange,
  onFocusChange,
  sources = [],
  enabledSourceSlugs = [],
  onSourcesChange,
  skills = [],
  mentionFiles = [],
  labels = [],
  sessionLabels = [],
  onLabelAdd,
  workspaceId,
  workingDirectory,
  onWorkingDirectoryChange,
  sessionFolderPath,
  sessionId,
  currentSessionStatus,
  disableSend = false,
  isEmptySession = false,
  contextStatus,
  followUpItems = [],
  onFollowUpClick,
  onFollowUpIndexClick,
  compactMode = false,
  currentConnection,
  onConnectionChange,
  connectionUnavailable = false,
  llmConnections = [],
  workspaceDefaultConnection,
  refreshLlmConnections,
  sessionStatuses = [],
  onSessionStatusChange,
  workspaceRootPath = null,
  isFocusedPanel = true,
}: FreeFormInputProps) {
  const { t, i18n } = useTranslation()

  // Default rotating placeholders for onboarding/empty state (i18n-aware)
  const defaultPlaceholders = React.useMemo(() => [
    t("chatInput.placeholder.workOn"),
    t("chatInput.placeholder.cycleModes", {
      modes: new Intl.ListFormat(i18n.language).format(enabledModes.map(mode => t(`mode.${mode}`))),
    }),
    t("chatInput.placeholder.mention"),
    t("chatInput.placeholder.labels"),
    t("chatInput.placeholder.newLine"),
    t("chatInput.placeholder.sidebar", { key: cmdKey }),
  ], [t, enabledModes, i18n.language])

  const effectivePlaceholderProp = placeholder ?? defaultPlaceholders

  // Derive connectionDefaultModel per-session from the effective connection.
  // Only non-null for user-configured compat providers with fixed models.
  // Managed families always keep the cross-series model picker available.
  const connectionDefaultModel = React.useMemo(() => {
    const effectiveSlug = resolveEffectiveConnectionSlug(currentConnection, workspaceDefaultConnection, llmConnections)
    const conn = llmConnections.find(c => c.slug === effectiveSlug)
    if (!conn) return null
    if (isManagedLlmConnectionSlug(conn.slug)) return null
    if (!isCompatProvider(conn.providerType)) return null
    // Allow model switching when connection has multiple models
    if (conn.models && conn.models.length > 1) return null
    return conn.defaultModel ?? null
  }, [currentConnection, workspaceDefaultConnection, llmConnections])

  // Compute available models from the effective connection.
  // All connections have models populated by backfillAllConnectionModels().
  const availableModels = React.useMemo(() => {
    // Connection removed — don't fall through to another connection's models
    if (connectionUnavailable) return []

    // Determine effective connection using the canonical fallback chain
    const effectiveSlug = resolveEffectiveConnectionSlug(currentConnection, workspaceDefaultConnection, llmConnections)
    const connection = llmConnections.find(c => c.slug === effectiveSlug)

    if (!connection) {
      return ANTHROPIC_MODELS // Safety net — shouldn't happen
    }

    return connection.models || ANTHROPIC_MODELS
  }, [llmConnections, currentConnection, workspaceDefaultConnection, connectionUnavailable])

  const availableModelSeries = React.useMemo(
    () => groupModelMenuOptions(availableModels.map(toModelMenuOption)),
    [availableModels],
  )

  const managedModelSeries = React.useMemo(() => {
    const seriesOrder = [...new Set(MANAGED_MODEL_CATALOG.map(model => model.shortName))]
    return llmConnections
      .filter(connection => isManagedLlmConnectionSlug(connection.slug))
      .flatMap(connection => groupModelMenuOptions(
        (connection.models || []).map(toModelMenuOption),
      ).map(series => ({ connection, series })))
      .sort((left, right) => (
        seriesOrder.indexOf(left.series.name) - seriesOrder.indexOf(right.series.name)
      ))
  }, [llmConnections])

  // Effective connection: canonical fallback chain (session → workspace default → global default → first)
  const effectiveConnection = resolveEffectiveConnectionSlug(currentConnection, workspaceDefaultConnection, llmConnections)
  const isManagedEffectiveConnection = !!effectiveConnection
    && isManagedLlmConnectionSlug(effectiveConnection)

  // Get display name for current model (full name, not short name)
  const currentModelDisplayName = React.useMemo(() => {
    const modelToDisplay = connectionDefaultModel ?? currentModel
    const model = availableModels.find(m =>
      typeof m === 'string' ? m === modelToDisplay : m.id === modelToDisplay
    )
    if (isManagedEffectiveConnection) {
      return getManagedModelDisplayName(modelToDisplay, typeof model === 'object' ? model.name : undefined)
    }
    if (!model) {
      // Fallback: use helper function to format unknown model IDs nicely
      return stripPiPrefixForDisplay(getModelDisplayName(modelToDisplay))
    }
    if (typeof model === 'string') return stripPiPrefixForDisplay(model)
    // Defensive: partial entries (custom-endpoint user-config or vision-toggle
    // promotions) may lack `name`. Fall back to the id so the trigger button
    // never goes blank.
    return model.name ?? stripPiPrefixForDisplay(model.id)
  }, [availableModels, currentModel, connectionDefaultModel, isManagedEffectiveConnection])

  const currentModelNameParts = React.useMemo(() => {
    const modelToDisplay = connectionDefaultModel ?? currentModel
    const model = availableModels.find(m =>
      typeof m === 'string' ? m === modelToDisplay : m.id === modelToDisplay
    )
    const series = model ? toModelMenuOption(model).series : ''
    return splitModelName(series, currentModelDisplayName)
  }, [availableModels, connectionDefaultModel, currentModel, currentModelDisplayName])

  const contextUsage = React.useMemo(() => resolveContextUsage({
    contextTokens: contextStatus?.contextTokens,
    contextWindow: contextStatus?.contextWindow || getModelContextWindow(currentModel),
  }), [contextStatus?.contextTokens, contextStatus?.contextWindow, currentModel])

  // Group connections by provider type for hierarchical dropdown
  // Each provider (Anthropic, Pi) can have multiple connections (API Key, OAuth, etc.)
  const customConnectionsByProvider = React.useMemo(() => {
    const groups: Record<string, typeof llmConnections> = {
      'Anthropic': [],
      'Local': [],
      'Storyflow Backend': [],
    }
    for (const conn of llmConnections) {
      if (isManagedLlmConnectionSlug(conn.slug)) continue
      const provider = conn.providerType || 'anthropic'
      // Group by connection/provider identity; all groups execute through Pi.
      if (provider === 'anthropic') {
        groups['Anthropic'].push(conn)
      } else if (provider === 'pi_compat' && isLocalConnection(conn)) {
        groups['Local'].push(conn)
      } else if (provider === 'pi' || provider === 'pi_compat') {
        groups['Storyflow Backend'].push(conn)
      }
    }
    // Return only non-empty groups
    return Object.entries(groups).filter(([, conns]) => conns.length > 0)
  }, [llmConnections])

  // Find current connection details for display
  const currentConnectionDetails = React.useMemo(() => {
    if (!currentConnection) return null
    return llmConnections.find(c => c.slug === currentConnection) ?? null
  }, [llmConnections, currentConnection])

  const lockedModelConnections = isEmptySession ? [] : llmConnections.filter(connection =>
    connection.slug !== effectiveConnection && (
      isManagedLlmConnectionSlug(connection.slug) ? !!connection.models?.length : connection.isAuthenticated
    ),
  )

  // Effective connection details (with fallbacks) for model list
  // Unlike currentConnectionDetails which is null when no explicit connection is set,
  // this resolves to the actual connection being used (including workspace default)
  const effectiveConnectionDetails = React.useMemo(() => {
    if (!effectiveConnection) return null
    return llmConnections.find(c => c.slug === effectiveConnection) ?? null
  }, [llmConnections, effectiveConnection])
  const currentModelSupportsThinking = React.useMemo(() => {
    if (effectiveConnectionDetails) {
      return modelSupportsThinking(effectiveConnectionDetails, currentModel)
    }

    const model = availableModels.find(entry =>
      typeof entry === 'string' ? entry === currentModel : entry.id === currentModel
    )
    return !!model && typeof model !== 'string' && model.supportsThinking !== false
  }, [availableModels, currentModel, effectiveConnectionDetails])
  const availableThinkingLevels = React.useMemo(
    () => THINKING_LEVELS.filter(({ id }) =>
      id !== 'off'
      && (
        effectiveConnectionDetails
          ? modelSupportsThinkingLevel(effectiveConnectionDetails, currentModel, id)
          : currentModelSupportsThinking
      )
    ),
    [currentModel, currentModelSupportsThinking, effectiveConnectionDetails],
  )
  const effectiveThinkingLevel = React.useMemo(
    () => thinkingLevel && effectiveConnectionDetails
      ? resolveModelThinkingLevel(effectiveConnectionDetails, currentModel, thinkingLevel)
      : thinkingLevel,
    [currentModel, effectiveConnectionDetails, thinkingLevel],
  )
  const selectedThinkingLevel = THINKING_LEVELS.find(({ id }) => id === effectiveThinkingLevel)
  const currentThinkingLabel = currentModelSupportsThinking && selectedThinkingLevel
    ? t(selectedThinkingLevel.nameKey)
    : t('thinking.off')
  const thinkingStatus = currentModelSupportsThinking ? currentThinkingLabel : t('thinking.notSupported')

  React.useEffect(() => {
    if (
      effectiveThinkingLevel
      && thinkingLevel
      && effectiveThinkingLevel !== thinkingLevel
    ) {
      onThinkingLevelChange?.(effectiveThinkingLevel)
    }
  }, [effectiveThinkingLevel, onThinkingLevelChange, thinkingLevel])

  // Hide placeholder entirely when panel is unfocused in multi-panel layout
  const shuffledPlaceholder = React.useMemo(
    () => Array.isArray(effectivePlaceholderProp) ? shuffleArray(effectivePlaceholderProp) : effectivePlaceholderProp,
    [] // eslint-disable-line react-hooks/exhaustive-deps -- intentionally shuffle only on mount
  )
  const effectivePlaceholder = isFocusedPanel ? shuffledPlaceholder : ''

  // Performance optimization: Always use internal state for typing to avoid parent re-renders
  // Sync FROM parent on mount/change (for restoring drafts)
  // Sync TO parent on blur/submit (debounced persistence)
  const [input, setInput] = React.useState(() => coerceInputText(inputValue))
  const [localAttachments, setLocalAttachments] = React.useState<FileAttachment[]>([])
  const attachments: DraftFile[] = attachmentsValue ?? localAttachments
  const unresolvedFiles = attachments.some(file => file.draftStatus)
  const submitInFlight = React.useRef(false)
  const [dismissedSuggestionReplyId, setDismissedSuggestionReplyId] = React.useState<string>()

  // Ref to track current attachments for use in event handlers (avoids stale closure issues)
  const attachmentsRef = React.useRef(attachments)
  attachmentsRef.current = attachments

  // Publish edits immediately so an asynchronous restore can merge against the latest list.
  const controlledAttachments = attachmentsValue !== undefined
  const setAttachments = React.useCallback((update: React.SetStateAction<FileAttachment[]>) => {
    const next = typeof update === 'function' ? update(attachmentsRef.current) : update
    attachmentsRef.current = next
    if (!controlledAttachments) setLocalAttachments(next)
    onAttachmentsChange?.(next)
  }, [controlledAttachments, onAttachmentsChange])

  // Optimistic state for source selection - updates UI immediately before IPC round-trip completes
  const [optimisticSourceSlugs, setOptimisticSourceSlugs] = React.useState(enabledSourceSlugs)

  const skillSlugs = React.useMemo(() => skills.map(s => s.slug), [skills])
  const sourceSlugs = React.useMemo(() => sources.map(s => s.config.slug), [sources])
  const selectedSourceSlugSet = React.useMemo(() => new Set(optimisticSourceSlugs), [optimisticSourceSlugs])
  const selectedSourcesForBadge = React.useMemo(
    () => sources.filter(s => selectedSourceSlugSet.has(s.config.slug)),
    [sources, selectedSourceSlugSet]
  )

  // Sync from prop when server state changes (reconciles after IPC or on external updates)
  // Use content comparison (not reference) to avoid infinite loops with empty arrays
  const prevEnabledSourceSlugsRef = React.useRef(enabledSourceSlugs)
  React.useEffect(() => {
    const prev = prevEnabledSourceSlugsRef.current
    const changed = enabledSourceSlugs.length !== prev.length ||
      enabledSourceSlugs.some((slug, i) => slug !== prev[i])

    if (changed) {
      setOptimisticSourceSlugs(enabledSourceSlugs)
      prevEnabledSourceSlugsRef.current = enabledSourceSlugs
    }
  }, [enabledSourceSlugs])

  // Commit external draft replacements in the same update as the parent.
  const prevInputValueRef = React.useRef(coerceInputText(inputValue))
  React.useLayoutEffect(() => {
    if (inputValue === undefined) return
    const nextInputValue = coerceInputText(inputValue)
    if (nextInputValue !== prevInputValueRef.current) {
      setInput(nextInputValue)
      prevInputValueRef.current = nextInputValue
    }
  }, [inputValue])

  const inputRef = React.useRef(input)
  inputRef.current = input
  const finishComposition = React.useRef<(() => void) | undefined>(undefined)
  const endComposition = React.useCallback(() => {
    // Wait for RichTextInput's bubble handler to publish the committed DOM value.
    const finish = finishComposition.current
    finishComposition.current = undefined
    if (finish) queueMicrotask(finish)
  }, [])
  React.useEffect(() => endComposition, [sessionId, endComposition])

  const beforeTextEdit = React.useCallback((element: HTMLDivElement, target?: StaticRange) => {
    if (sessionId && sessionDrafts?.isClaimed(sessionId)) {
      sessionDrafts.observeEditStart(sessionId, getCursorPosition(element, 0, target))
    }
  }, [sessionDrafts, sessionId])

  // Debounced sync to parent (saves draft without blocking typing)
  const syncTimeoutRef = React.useRef<NodeJS.Timeout | null>(null)
  const syncToParent = React.useCallback((value: string) => {
    if (!onInputChange) return
    inputRef.current = value
    if (sessionId) sessionDrafts?.observeText(sessionId, value)
    if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current)
    syncTimeoutRef.current = setTimeout(() => {
      syncTimeoutRef.current = null
      onInputChange(value)
      prevInputValueRef.current = value
    }, 300) // Debounce 300ms
  }, [onInputChange, sessionDrafts, sessionId])

  // Sync immediately on unmount to preserve input across mode switches
  // Also cleanup any pending debounced sync
  const onSubmitRef = React.useRef(onSubmit)
  onSubmitRef.current = onSubmit

  React.useEffect(() => {
    return () => {
      // Cancel pending debounced sync
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current)
      // Immediately sync current value to parent on unmount
      // This preserves input when switching to structured input (e.g., permission request)
      if (onInputChange && inputRef.current !== prevInputValueRef.current) {
        onInputChange(inputRef.current)
      }
    }
  }, [onInputChange])

  // Stop can restore the draft before the typing debounce has reached the parent.
  React.useEffect(() => {
    const flushDraft = (event: Event) => {
      if ((event as CustomEvent<{ sessionId: string }>).detail?.sessionId !== sessionId
        || !syncTimeoutRef.current) return
      clearTimeout(syncTimeoutRef.current)
      syncTimeoutRef.current = null
      prevInputValueRef.current = inputRef.current
      onInputChange?.(inputRef.current)
    }
    window.addEventListener('craft:flush-input-draft', flushDraft)
    return () => window.removeEventListener('craft:flush-input-draft', flushDraft)
  }, [onInputChange, sessionId])

  const [isDraggingOver, setIsDraggingOver] = React.useState(false)
  const [loadingCount, setLoadingCount] = React.useState(0)
  const pendingAttachmentWork = React.useRef(0)
  const [attachmentsBusy, setAttachmentsBusy] = React.useState(false)
  const beginAttachmentWork = () => {
    pendingAttachmentWork.current++
    setAttachmentsBusy(true)
  }
  const endAttachmentWork = () => {
    pendingAttachmentWork.current--
    setAttachmentsBusy(pendingAttachmentWork.current > 0)
  }
  const attachmentDraftVersion = React.useRef(0)
  React.useImperativeHandle(attachmentDraftRef, () => ({
    hasAttachments: () => attachments.length > 0 || loadingCount > 0 || pendingAttachmentWork.current > 0,
    discardPending: () => { attachmentDraftVersion.current++ },
  }), [attachments.length, loadingCount])
  const [sourceDropdownOpen, setSourceDropdownOpen] = React.useState(false)
  const [, setIsFocused] = React.useState(false)
  const [inputMaxHeight, setInputMaxHeight] = React.useState(540)
  const [modelDropdownOpen, setModelDropdownOpen] = React.useState(false)
  const [thinkingDropdownOpen, setThinkingDropdownOpen] = React.useState(false)
  const [modelDetails, setModelDetails] = React.useState<ModelDetailsTarget | null>(null)
  const modelDetailsId = React.useId()
  const modelDetailsAnchorRef = React.useRef<HTMLElement | null>(null)
  const selectedModelRowRef = React.useRef<HTMLDivElement | null>(null)

  // Long lists scroll, so bring the current model into view once the menu has its final height.
  React.useEffect(() => {
    if (!modelDropdownOpen) return
    const frame = requestAnimationFrame(() => {
      selectedModelRowRef.current?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [modelDropdownOpen])

  // Input settings (loaded from config)
  const [autoCapitalisation, setAutoCapitalisation] = React.useState(false)
  const [sendMessageKey, setSendMessageKey] = React.useState<'enter' | 'cmd-enter'>('enter')
  const [spellCheck, setSpellCheck] = React.useState(false)

  React.useEffect(() => subscribeSendMessageKey(setSendMessageKey), [])

  // Load other input settings on mount
  React.useEffect(() => {
    const loadInputSettings = async () => {
      if (!window.electronAPI) return
      try {
        const [autoCapEnabled, spellCheckEnabled] = await Promise.all([
          window.electronAPI.getAutoCapitalisation(),
          window.electronAPI.getSpellCheck(),
        ])
        setAutoCapitalisation(autoCapEnabled)
        setSpellCheck(spellCheckEnabled)
      } catch (error) {
        console.error('Failed to load input settings:', error)
      }
    }
    loadInputSettings()
  }, [])

  // Double-Esc interrupt: show warning overlay on first Esc, interrupt on second
  const { showEscapeOverlay } = useEscapeInterrupt()

  // Calculate max height: min(66% of window height, 540px)
  React.useEffect(() => {
    const updateMaxHeight = () => {
      const maxFromWindow = Math.floor(window.innerHeight * 0.66)
      setInputMaxHeight(Math.min(maxFromWindow, 540))
    }
    updateMaxHeight()
    window.addEventListener('resize', updateMaxHeight)
    return () => window.removeEventListener('resize', updateMaxHeight)
  }, [])

  const dragCounterRef = React.useRef(0)
  const containerRef = React.useRef<HTMLDivElement>(null)
  const sourceButtonRef = React.useRef<HTMLButtonElement>(null)
  const fileInputRef = React.useRef<HTMLInputElement>(null)

  // Always keep a local handle for slash/@ caret geometry. Parent may pass a
  // shared textareaRef across session remounts (AnimatePresence mode="sync");
  // writing that shared ref directly would let the exiting instance null the
  // survivor and open menus off-screen at (0, 0).
  const richInputRef = React.useRef<RichTextInputHandle | null>(null)
  // A quick return can revive an exiting editor without remounting it.
  // Republish its handle when it becomes present so keyboard focus follows it.
  const present = useIsPresent()
  const assignRichInputRef = React.useCallback((handle: RichTextInputHandle | null) => {
    assignSharedInputHandle(
      richInputRef,
      present ? externalInputRef : undefined,
      handle,
    )
  }, [externalInputRef, present])

  // The editor owns the position, including any prefix trimmed while blurred.
  const restoreCaretRef = React.useRef(false)

  // Listen for craft:insert-text events (generic mechanism for inserting text into input)
  // Used by components that want to pre-fill the input with text
  React.useEffect(() => {
    const handleInsertText = (e: CustomEvent<{ text: string; sessionId?: string }>) => {
      if (disabled) return
      const targetSessionId = e.detail?.sessionId
      if (!shouldHandleScopedInputEvent({ sessionId, isFocusedPanel, targetSessionId })) return

      const text = coerceInputText(e.detail?.text)
      setInput(text)
      syncToParent(text)
      // Focus the input after inserting
      setTimeout(() => {
        richInputRef.current?.focus()
        // Move cursor to end
        richInputRef.current?.setSelectionRange(text.length, text.length)
      }, 0)
    }

    window.addEventListener('craft:insert-text', handleInsertText as EventListener)
    return () => window.removeEventListener('craft:insert-text', handleInsertText as EventListener)
  }, [disabled, sessionId, isFocusedPanel, syncToParent, richInputRef])

  const clearInputDraft = React.useCallback(() => {
    setInput('')
    inputRef.current = ''
    if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current)
    syncTimeoutRef.current = null
    onInputChange?.('')
    prevInputValueRef.current = ''
  }, [onInputChange])

  const handleToggleModelVision = React.useCallback(async (
    connectionSlug: string,
    modelId: string,
    enabled: boolean,
  ) => {
    if (!window.electronAPI) return
    const conn = llmConnections.find(c => c.slug === connectionSlug)
    if (!conn) return
    try {
      // Strip the runtime-only status fields before passing to setModelSupportsImages,
      // so the persisted payload matches the LlmConnection schema.
      const { isAuthenticated: _a, authError: _b, isDefault: _c, ...bare } = conn
      const updated = setModelSupportsImages(bare as LlmConnection, modelId, enabled)
      const result = await window.electronAPI.saveLlmConnection(updated)
      if (!result.success) {
        console.error('Failed to toggle model vision:', result.error)
        toast.error(t('chat.modelPicker.toggleVisionFailed'))
        return
      }
      await refreshLlmConnections?.()
    } catch (error) {
      console.error('Failed to toggle model vision:', error)
      toast.error(t('chat.modelPicker.toggleVisionFailed'))
    }
  }, [llmConnections, refreshLlmConnections, t])

  const clearInputDraftRef = React.useRef(clearInputDraft)
  clearInputDraftRef.current = clearInputDraft
  // A saved draft is cleared by its store, which also reaches composers mounted later.
  const clearLocalText = React.useCallback((sent: string) => {
    if (!sessionDrafts && mounted.current && inputRef.current === sent) clearInputDraftRef.current()
  }, [sessionDrafts])
  const mounted = React.useRef(false)
  React.useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  type PlanApprovalEventDetail = {
    sessionId?: string
    planPath?: string
    includeDraftInput?: boolean
    source?: string
  }

  const enablePlanExecution = React.useCallback(async () => {
    if (sessionId && permissionMode === 'safe') {
      try {
        await window.electronAPI.sessionCommand(sessionId, {
          type: 'setPermissionMode',
          mode: 'allow-all',
          remember: false,
        })
      } catch (error) {
        toast.error(t('errors.somethingWentWrong'), {
          description: error instanceof Error ? error.message : String(error),
        })
        return false
      }
    }
    return true
  }, [sessionId, permissionMode, t])

  // The note typed beside a plan leaves with the approval, so Enter or a second approval must
  // not send it again meanwhile. Returns null when something from this draft is already on its way.
  const claimPlanNote = React.useCallback((include: boolean) => {
    if (sessionId && sessionDrafts?.isClaimed(sessionId)) {
      toast.info(t('toast.cannotSendRightNow'))
      return null
    }
    return {
      note: include ? inputRef.current : '',
      claim: include && sessionId ? sessionDrafts?.claim(sessionId, 'text') : undefined,
    }
  }, [sessionDrafts, sessionId, t])

  // Listen for craft:approve-plan events (used by ResponseCard's Accept Plan button)
  // This disables safe mode AND submits the message in one action
  // Only process events for this session (sessionId must match)
  React.useEffect(() => {
    const handleApprovePlan = async (event: Event) => {
      const detail = (event as CustomEvent<PlanApprovalEventDetail>).detail
      // Only handle if this event is for our session
      if (detail?.sessionId && detail.sessionId !== sessionId) {
        return
      }
      // The user may switch conversations meanwhile; the approval still belongs to this one.
      const submit = onSubmitRef.current
      const plan = claimPlanNote(detail?.includeDraftInput !== false)
      if (!plan) return
      const { note, claim } = plan
      try {
        if (!await enablePlanExecution()) return
        const text = buildPlanApprovalMessage({ planPath: detail?.planPath, draftInput: note.trim() })
        const outcome = await submit(text, undefined, undefined, { draft: claim })
        if (outcome === 'accepted' && note) clearLocalText(note)
      } finally {
        if (claim) sessionDrafts?.release(claim)
      }
    }

    window.addEventListener('craft:approve-plan', handleApprovePlan)
    return () => window.removeEventListener('craft:approve-plan', handleApprovePlan)
  }, [sessionId, enablePlanExecution, claimPlanNote, clearLocalText, sessionDrafts])

  // Listen for craft:approve-plan-with-compact events (Accept & Compact option)
  // This compacts the conversation first, then executes the plan.
  // The pending state is persisted to survive page reloads (CMD+R).
  React.useEffect(() => {
    const handleApprovePlanWithCompact = async (event: Event) => {
      const detail = (event as CustomEvent<PlanApprovalEventDetail>).detail
      // Only handle if this event is for our session
      if (detail?.sessionId && detail.sessionId !== sessionId) {
        return
      }
      const submit = onSubmitRef.current
      const plan = claimPlanNote(detail?.includeDraftInput !== false)
      if (!plan) return
      const { note, claim } = plan
      let compacting = false
      try {
        if (!await enablePlanExecution()) return

        // Persist the pending plan execution state BEFORE sending /compact.
        // This allows reload recovery if CMD+R happens during compaction.
        if (sessionId) {
          await window.electronAPI.sessionCommand(sessionId, {
            type: 'setPendingPlanExecution',
            planPath: detail?.planPath ?? '',
            draftInputSnapshot: note.trim(),
          })
        }

        // Send /compact to trigger compaction. The note is not in this message, so it stays put.
        compacting = await submit('/compact', undefined) === 'accepted'
        if (sessionId && !compacting) {
          await window.electronAPI.sessionCommand(sessionId, { type: 'clearPendingPlanExecution' })
        }
      } finally {
        if (claim && compacting) sessionDrafts?.holdForCompaction(claim)
        else if (claim) sessionDrafts?.release(claim)
      }
    }

    window.addEventListener('craft:approve-plan-with-compact', handleApprovePlanWithCompact)
    return () => window.removeEventListener('craft:approve-plan-with-compact', handleApprovePlanWithCompact)
  }, [sessionId, enablePlanExecution, claimPlanNote, sessionDrafts])

  // Reload recovery: Check for pending plan execution on mount.
  // If the page reloaded after compaction completed (awaitingCompaction = false),
  // we need to send the plan execution message that was interrupted by the reload.
  // Also listen for compaction-complete in case CMD+R happened during compaction.
  React.useEffect(() => {
    if (!sessionId) return

    const isExpectedReconnectError = (error: unknown): boolean => {
      const message = error instanceof Error ? error.message : String(error)
      return message.includes('Connection closed')
        || message.includes('Client disconnected')
        || message.includes('transport')
        || message.includes('socket')
    }

    const executePendingPlan = async (held?: DraftClaim) => {
      let claim = held
      try {
        const pending = await window.electronAPI.getPendingPlanExecution(sessionId)
        if (!pending || pending.awaitingCompaction || pending.executionDispatched) return

        // Mark dispatched before sending so reload recovery does not double-submit
        // the same plan if onSubmit succeeds but cleanup fails during a reconnect.
        await window.electronAPI.sessionCommand(sessionId, {
          type: 'markPendingPlanExecutionDispatched',
        })

        const executionMessage = buildPlanApprovalMessage({
          planPath: pending.planPath,
          draftInput: pending.draftInputSnapshot,
        })
        // After a reload or a switch away, recognise the saved note by its text. Ask the store:
        // on a conversation switch this composer first renders before it is given its own draft.
        const note = sessionDrafts?.snapshot(sessionId).text ?? inputRef.current
        const isSavedNote = Boolean(pending.draftInputSnapshot) && note.trim() === pending.draftInputSnapshot
        if (isSavedNote) claim ??= sessionDrafts?.claim(sessionId, 'text')
        const outcome = await onSubmitRef.current(executionMessage, undefined, undefined, { draft: claim })
        if (outcome === 'accepted' && isSavedNote) clearLocalText(note)

        // Acceptance consumes the plan on the Host. A lost reply must leave the
        // dispatch claim intact, even if this composer remounts.
        if (outcome === 'rejected') {
          await window.electronAPI.sessionCommand(sessionId, {
            type: 'releasePendingPlanExecution',
            planPath: pending.planPath,
            draftInputSnapshot: pending.draftInputSnapshot,
          })
        }
      } catch (error) {
        if (!isExpectedReconnectError(error)) {
          console.error('[FreeFormInput] Failed to resume pending plan execution:', error)
        }
      } finally {
        if (claim) sessionDrafts?.release(claim)
      }
    }

    // Check immediately on mount (handles case where compaction already completed)
    executePendingPlan()

    // Also listen for compaction-complete in case CMD+R happened during compaction.
    // When compaction finishes after reload, this listener will trigger execution.
    const handleCompactionComplete = async (e: CustomEvent<{ sessionId: string }>) => {
      if (e.detail?.sessionId !== sessionId) return
      await executePendingPlan(sessionDrafts?.endCompaction(sessionId))
    }

    window.addEventListener('craft:compaction-complete', handleCompactionComplete as unknown as EventListener)
    return () => {
      window.removeEventListener('craft:compaction-complete', handleCompactionComplete as unknown as EventListener)
    }
  }, [sessionId, sessionDrafts, clearLocalText])

  // Consume queued focus in the same commit that makes the editor interactive.
  React.useLayoutEffect(() => {
    // An inert editor can still be mounted when the request to return arrives.
    // Leave the request queued until its layer is interactive again.
    if (!present) return

    const focusEditor = () => {
      const editor = richInputRef.current
      if (!editor) return
      const caret = editor.selectionStart
      editor.focus()
      if (restoreCaretRef.current) {
        editor.setSelectionRange(caret, caret)
        restoreCaretRef.current = false
      }
    }
    if (consumePendingFocusForSession(sessionId)) focusEditor()

    const handleFocusInput = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId?: string }>).detail
      const targetSessionId = detail?.sessionId
      if (!shouldHandleScopedInputEvent({ sessionId, isFocusedPanel, targetSessionId })) return

      if (targetSessionId) {
        clearPendingFocusForSession(targetSessionId)
      }

      focusEditor()
    }

    window.addEventListener('craft:focus-input', handleFocusInput)
    return () => window.removeEventListener('craft:focus-input', handleFocusInput)
  }, [sessionId, isFocusedPanel, present])

  // Get the next available number for a pasted file prefix (e.g., pasted-image-1, pasted-image-2)
  const getNextPastedNumber = (
    prefix: 'image' | 'text' | 'file',
    existingAttachments: FileAttachment[]
  ): number => {
    const pattern = new RegExp(`^pasted-${prefix}-(\\d+)\\.`)
    let maxNum = 0
    for (const att of existingAttachments) {
      const match = att.name.match(pattern)
      if (match) {
        maxNum = Math.max(maxNum, parseInt(match[1], 10))
      }
    }
    return maxNum + 1
  }

  // Listen for craft:paste-files events (for global paste when input not focused)
  React.useEffect(() => {
    const handlePasteFiles = async (e: CustomEvent<{ files: File[]; sessionId?: string }>) => {
      if (disabled) return

      const targetSessionId = e.detail?.sessionId
      if (!shouldHandleScopedInputEvent({ sessionId, isFocusedPanel, targetSessionId })) return

      const { files } = e.detail
      if (!files || files.length === 0) return

      // Pre-assign sequential names using ref to avoid race conditions
      let nextImageNum = getNextPastedNumber('image', attachmentsRef.current)
      const fileNames: string[] = files.map(file => {
        if (!file.name || file.name === 'image.png' || file.name === 'image.jpg' || file.name === 'blob') {
          const ext = file.type.split('/')[1] || 'png'
          return `pasted-image-${nextImageNum++}.${ext}`
        }
        return file.name
      })

      await processFileAttachments(files, fileNames)

      // Focus the input after adding attachments
      richInputRef.current?.focus()
    }

    window.addEventListener('craft:paste-files', handlePasteFiles as unknown as EventListener)
    return () => window.removeEventListener('craft:paste-files', handlePasteFiles as unknown as EventListener)
  }, [disabled, sessionId, isFocusedPanel, richInputRef])

  // Build active commands list for slash command menu
  const activeCommands = React.useMemo(() => {
    const active: SlashCommandId[] = []
    // Add the currently active permission mode
    if (permissionMode === 'safe') active.push('safe')
    else if (permissionMode === 'ask') active.push('ask')
    else if (permissionMode === 'allow-all') active.push('allow-all')
    return active
  }, [permissionMode])

  // Handle slash command selection (mode/feature commands)
  const handleSlashCommand = React.useCallback((commandId: SlashCommandId) => {
    if (commandId === 'safe') onPermissionModeChange?.('safe')
    else if (commandId === 'ask') onPermissionModeChange?.('ask')
    else if (commandId === 'allow-all') onPermissionModeChange?.('allow-all')
    else if (commandId === 'compact' && !isProcessing) onSubmit('/compact', undefined)
  }, [onPermissionModeChange, isProcessing, onSubmit])

  // Handle folder selection from slash command menu
  const handleSlashFolderSelect = React.useCallback((path: string) => {
    if (onWorkingDirectoryChange) {
      setRecentFolders(addRecentWorkingDir(path, workspaceId))
      onWorkingDirectoryChange(path)
    }
  }, [onWorkingDirectoryChange, workspaceId])

  // Get recent folders and home directory for slash menu and mention menu
  const [recentFolders, setRecentFolders] = React.useState<string[]>([])
  const [homeDir, setHomeDir] = React.useState<string>('')

  React.useEffect(() => {
    setRecentFolders(getRecentWorkingDirs(workspaceId))
    window.electronAPI?.getHomeDir?.().then((dir: string) => {
      if (dir) setHomeDir(dir)
    })
  }, [workspaceId])

  // Inline slash command hook (modes, skills, features, and folders)
  const inlineSlash = useInlineSlashCommand({
    inputRef: richInputRef,
    onSelectCommand: handleSlashCommand,
    onSelectFolder: handleSlashFolderSelect,
    activeCommands,
    skills,
    recentFolders,
    homeDir,
  })
  const slashListboxId = React.useId()
  const [activeSlashOptionId, setActiveSlashOptionId] = React.useState<string>()

  // Handle mention selection (sources, skills, files)
  const handleMentionSelect = React.useCallback((item: MentionItem) => {
    // For sources: enable the source immediately
    if (item.type === 'source' && item.source && onSourcesChange) {
      const slug = item.source.config.slug
      if (!optimisticSourceSlugs.includes(slug)) {
        const newSlugs = [...optimisticSourceSlugs, slug]
        setOptimisticSourceSlugs(newSlugs)
        onSourcesChange(newSlugs)
      }
    }

    // Files via @ mention in text are sufficient context for the agent.
  }, [optimisticSourceSlugs, onSourcesChange])

  // Inline mention hook (for sources and files; skills are selected via /)
  const inlineMention = useInlineMention({
    inputRef: richInputRef,
    skills,
    sources,
    files: mentionFiles,
    basePath: workingDirectory,
    onSelect: handleMentionSelect,
  })

  // Inline label menu hook (for #labels)
  const handleLabelSelect = React.useCallback((labelId: string) => {
    onLabelAdd?.(labelId)
  }, [onLabelAdd])

  const inlineLabel = useInlineLabelMenu({
    inputRef: richInputRef,
    labels,
    sessionLabels,
    onSelect: handleLabelSelect,
    sessionStatuses,
    activeStateId: currentSessionStatus,
  })

  // "Add New Label" handler: cleans up the #trigger text and opens a controlled
  // EditPopover so the user can describe the label before the agent creates it.
  const [addLabelPopoverOpen, setAddLabelPopoverOpen] = React.useState(false)
  const [addLabelPrefill, setAddLabelPrefill] = React.useState('')
  const handleAddLabel = React.useCallback((prefill: string) => {
    if (!workspaceRootPath) return

    // Remove the #trigger text from input
    const cleaned = inlineLabel.handleSelect('')
    setInput(cleaned)
    syncToParent(cleaned)
    inlineLabel.close()

    // Store the prefill text (e.g., "Test" from "#Test") to pre-fill the popover
    // Format: "Add new label {prefill}" so user can just press enter or modify
    setAddLabelPrefill(prefill ? t('labels.addNewLabel', { prefill }) : '')

    // Open the EditPopover for label creation
    setAddLabelPopoverOpen(true)
  }, [workspaceRootPath, inlineLabel, syncToParent, t])

  // Memoize the add-label config so the EditPopover doesn't recreate on every render
  const addLabelEditConfig = React.useMemo(() => {
    if (!workspaceRootPath) return null
    return getEditConfig('add-label', workspaceRootPath)
  }, [workspaceRootPath])

  // Report height changes to parent (for external animation sync). Compact mode
  // collapses to the bottom bar while processing, so the observer keeps the
  // measured height and the reported height is resolved from it. The element
  // height does not change when a turn ends, so the observer alone would leave
  // the collapsed height in place (#720).
  const contentHeightRef = React.useRef(0)
  // Only the toolbar stays visible while collapsed. Its buttons are larger in narrow
  // windows, so a fixed height would clip the Stop button there.
  const toolbarRef = React.useRef<HTMLDivElement>(null)
  const reportHeight = React.useCallback(() => {
    if (!onHeightChange) return
    onHeightChange(resolveReportedHeight({
      compactMode,
      isProcessing,
      contentHeight: contentHeightRef.current,
      collapsedHeight: toolbarRef.current?.offsetHeight ?? 0,
    }))
  }, [compactMode, isProcessing, onHeightChange])

  React.useLayoutEffect(() => {
    const element = containerRef.current
    if (!onHeightChange || !element) return

    // The observer tracks the measured content height; what the parent shows is
    // resolved from it, so a resize while collapsed must not expand the container.
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        contentHeightRef.current = entry.contentRect.height
        reportHeight()
      }
    })

    observer.observe(element)
    return () => observer.disconnect()
  }, [onHeightChange, reportHeight])

  // Collapse or expand as soon as the turn starts or ends.
  React.useLayoutEffect(() => {
    reportHeight()
  }, [reportHeight])

  // Check if running in Electron environment (has electronAPI)
  const hasElectronAPI = typeof window !== 'undefined' && !!window.electronAPI

  // Helper to read a File using FileReader API
  const readFileAsAttachment = async (file: File, overrideName?: string): Promise<FileAttachment | null> => {
    // Capture the absolute OS path at attach time. Works for <input type="file"> and
    // OS drag-drop; returns null for clipboard paste and web-drag (no disk origin).
    // When null, the draft layer falls back to persisting content inline (Track C).
    const realPath = hasElectronAPI ? window.electronAPI.getFilePath?.(file) ?? null : null

    if (realPath) {
      const attachment = await window.electronAPI.readUserAttachment(realPath)
      return attachment && overrideName ? { ...attachment, name: overrideName } : attachment
    }

    return new Promise((resolve) => {
      const reader = new FileReader()
      reader.onload = async () => {
        const result = reader.result as ArrayBuffer
        // Chunked base64 encoding — btoa + reduce fails on large files (>1MB)
        // due to O(n²) string concatenation and browser string-length limits
        const bytes = new Uint8Array(result)
        let binary = ''
        const chunkSize = 8192
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.length)))
        }
        const base64 = btoa(binary)

        let type: FileAttachment['type'] = 'unknown'
        const fileName = overrideName || file.name
        if (file.type.startsWith('image/')) type = 'image'
        else if (file.type === 'application/pdf') type = 'pdf'
        else if (file.type.includes('text') || fileName.match(/\.(txt|md|json|js|ts|tsx|py|css|html)$/i)) type = 'text'
        else if (file.type.includes('officedocument') || fileName.match(/\.(docx?|xlsx?|pptx?)$/i)) type = 'office'

        const mimeType = file.type || 'application/octet-stream'

        // For text files, decode the ArrayBuffer as UTF-8 text
        let text: string | undefined
        if (type === 'text') {
          text = new TextDecoder('utf-8').decode(new Uint8Array(result))
        }

        let thumbnailBase64: string | undefined
        if (hasElectronAPI) {
          try {
            const thumb = await window.electronAPI.generateThumbnail(base64, mimeType)
            if (thumb) thumbnailBase64 = thumb
          } catch {
            // Thumbnail generation is optional, continue without it
          }
        }

        resolve({
          type,
          path: realPath ?? fileName,
          name: fileName,
          mimeType,
          base64,
          text,
          size: file.size,
          thumbnailBase64,
        })
      }
      reader.onerror = () => resolve(null)
      reader.readAsArrayBuffer(file)
    })
  }

  const processFileAttachments = async (files: File[], overrideNames?: string[]) => {
    if (files.length === 0) return
    const oversized = oversizedAttachmentNames(files, overrideNames)
    if (oversized.length) {
      toast.error(t('chatInput.attachmentTooLarge', { names: oversized.join(', '), limit: MAX_ATTACHMENT_MIB }))
      if (oversized.length === files.length) return
    }
    const limitError = getAttachmentBatchLimitError(files)
    if (limitError) {
      toast.error(limitError === 'too_many_files'
        ? `You can attach up to ${MAX_DROPPED_ATTACHMENT_FILES} files at once.`
        : 'Attachments can total up to 200 MB at once.')
      return
    }

    const draftVersion = attachmentDraftVersion.current
    beginAttachmentWork()
    setLoadingCount(prev => prev + files.length)
    try {
      const loadedAttachments = await readAttachmentBatch(files, async (file, index) => {
        if (file.size > MAX_ATTACHMENT_BYTES) return null
        try {
          return await readFileAsAttachment(file, overrideNames?.[index])
        } catch (error) {
          console.error('[FreeFormInput] Failed to read file:', error)
          return null
        }
      })
      if (mounted.current && loadedAttachments.length > 0) {
        setAttachments(prev => draftVersion === attachmentDraftVersion.current ? [...prev, ...loadedAttachments] : prev)
      }
    } finally {
      endAttachmentWork()
      setLoadingCount(prev => prev - files.length)
    }
  }

  // File attachment handlers
  const handleAttachClick = () => {
    if (disabled) return
    fileInputRef.current?.click()
  }

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (disabled || !files || files.length === 0) return

    await processFileAttachments(Array.from(files))

    // Reset input so re-selecting the same file triggers onChange again
    e.target.value = ''
  }

  const handleRemoveAttachment = (index: number) => {
    setAttachments(prev => prev.filter((_, i) => i !== index))
  }

  // Drag and drop handlers
  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounterRef.current++
    if (e.dataTransfer.types.includes('Files')) {
      setIsDraggingOver(true)
    }
  }

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounterRef.current--
    if (dragCounterRef.current === 0) {
      setIsDraggingOver(false)
    }
  }

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
  }

  // Clipboard paste handler for files/images
  const handlePaste = async (e: React.ClipboardEvent) => {
    if (disabled) return

    const clipboardItems = e.clipboardData?.files
    if (!clipboardItems || clipboardItems.length === 0) return

    // We have files to process - prevent default text paste behavior
    e.preventDefault()

    const files = Array.from(clipboardItems)
    // Pre-assign sequential names using ref to avoid race conditions
    let nextImageNum = getNextPastedNumber('image', attachmentsRef.current)
    const fileNames: string[] = files.map(file => {
      if (!file.name || file.name === 'image.png' || file.name === 'image.jpg' || file.name === 'blob') {
        const ext = file.type.split('/')[1] || 'png'
        return `pasted-image-${nextImageNum++}.${ext}`
      }
      return file.name
    })

    await processFileAttachments(files, fileNames)
  }

  // Handle long text paste - convert to file attachment
  const handleLongTextPaste = React.useCallback((text: string) => {
    const nextNum = getNextPastedNumber('text', attachmentsRef.current)
    const fileName = `pasted-text-${nextNum}.txt`
    const attachment: FileAttachment = {
      type: 'text',
      path: fileName,
      name: fileName,
      mimeType: 'text/plain',
      text: text,
      size: new Blob([text]).size,
    }
    setAttachments(prev => [...prev, attachment])
    // Focus input after adding attachment
    richInputRef.current?.focus()
  }, [setAttachments])

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    // Let drop reach React DnD on window so it can unregister the native file source.
    dragCounterRef.current = 0
    setIsDraggingOver(false)
    if (!e.currentTarget.contains(e.target as Node)) return
    if (disabled) return

    const draftVersion = attachmentDraftVersion.current
    beginAttachmentWork()
    try {
      const droppedFiles = await collectDroppedFiles(e.dataTransfer)
      if (draftVersion !== attachmentDraftVersion.current) return
      if (droppedFiles.skippedSensitiveFiles > 0) {
        toast.warning(`Skipped ${droppedFiles.skippedSensitiveFiles} sensitive file${droppedFiles.skippedSensitiveFiles === 1 ? '' : 's'}.`)
      }
      const { emptyDirectories, failedPaths, skippedPaths } = droppedFiles
      const summary = [
        emptyDirectories.length && t('chatInput.emptyDirectories', { paths: emptyDirectories.join(', ') }),
        failedPaths.length && t('chatInput.failedPaths', { paths: failedPaths.join(', ') }),
        skippedPaths.length && t('chatInput.skippedPaths', { paths: skippedPaths.join(', ') }),
      ].filter(Boolean)
      if (summary.length) toast.warning(summary.join(' · '))
      const files = droppedFiles.files.map(({ file }) => file)
      const relativePaths = droppedFiles.files.map(({ relativePath }) => relativePath)
      await processFileAttachments(files, relativePaths)
    } catch (error) {
      const limitError = error instanceof Error ? error.message : ''
      toast.error(limitError === 'too_many_files'
        ? `You can attach up to ${MAX_DROPPED_ATTACHMENT_FILES} files at once.`
        : 'Attachments can total up to 200 MB at once.')
    } finally {
      endAttachmentWork()
    }
  }

  // Submit message - backend handles queueing and interruption
  const submitMessage = React.useCallback(async () => {
    const hasContent = input.trim() || attachments.length > 0 || followUpItems.length > 0
    if (!hasContent || disabled || unresolvedFiles || attachmentsBusy || pendingAttachmentWork.current > 0 || submitInFlight.current) return

    // Tutorial may disable sending to guide user through specific steps
    if (disableSend) return

    // An earlier mount of this composer, or a plan approval, may already be sending this draft.
    const inFlight = sessionId ? sessionDrafts?.inFlight(sessionId) : undefined
    if (inFlight) {
      if (inFlight.scope === 'text') toast.info(t('toast.cannotSendRightNow'))
      return
    }

    // Parse all bracket mentions (skills from /, sources and files from @)
    const mentions = parseMentions(input, skillSlugs, sourceSlugs)

    // Enable any mentioned sources that aren't already enabled
    if (mentions.sources.length > 0 && onSourcesChange) {
      const newSlugs = [...new Set([...optimisticSourceSlugs, ...mentions.sources])]
      if (newSlugs.length > optimisticSourceSlugs.length) {
        setOptimisticSourceSlugs(newSlugs)
        onSourcesChange(newSlugs)
      }
    }

    const attachmentSnapshot = attachments
    const draft = sessionId ? sessionDrafts?.claim(sessionId, 'composer') : undefined
    // A submission result must not clear text or attachments edited while it was pending.
    const clearLocalDraft = () => {
      if (!mounted.current || inputRef.current !== input || attachmentsRef.current !== attachmentSnapshot) return
      clearInputDraft()
      setAttachments([])
    }

    submitInFlight.current = true
    try {
      const outcome = await onSubmit(
        input.trim(),
        attachmentSnapshot.length > 0 ? attachmentSnapshot : undefined,
        mentions.skills.length > 0 ? mentions.skills : undefined,
        draft ? { draft } : { onAccepted: clearLocalDraft },
      )
      if (outcome !== 'accepted') return
    } catch (error) {
      console.error('[FreeFormInput] Could not submit message:', error)
      return
    } finally {
      submitInFlight.current = false
      if (draft) sessionDrafts?.release(draft)
    }
    if (!draft) clearLocalDraft()

    // Restore focus after state updates
    requestAnimationFrame(() => {
      if (mounted.current && !inputRef.current) richInputRef.current?.focus()
    })
  }, [input, attachments, followUpItems, disabled, disableSend, attachmentsBusy, unresolvedFiles, clearInputDraft, setAttachments, onSubmit, skillSlugs, sourceSlugs, optimisticSourceSlugs, onSourcesChange, sessionId, sessionDrafts, t])

  // Listen for craft:submit-input events (simulate pressing the Send button)
  React.useEffect(() => {
    const handleSubmitInput = (e: CustomEvent<{ sessionId?: string }>) => {
      const targetSessionId = e.detail?.sessionId
      if (!shouldHandleScopedInputEvent({ sessionId, isFocusedPanel, targetSessionId })) return
      submitMessage()
    }

    window.addEventListener('craft:submit-input', handleSubmitInput as EventListener)
    return () => window.removeEventListener('craft:submit-input', handleSubmitInput as EventListener)
  }, [sessionId, isFocusedPanel, submitMessage])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    submitMessage()
  }

  const stop = usePendingAction(() => onStop?.(false), isProcessing)
  const modelChange = usePendingAction(onModelChange)
  const failedModel = modelChange.failure?.args

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // During IME composition, ESC should cancel composition, not trigger app/menu ESC behavior.
    if (e.key === 'Escape' && e.nativeEvent.isComposing) {
      return
    }

    // Don't submit when mention menu is open AND has visible content
    if (inlineMention.isOpen) {
      // Only intercept navigation/selection keys if menu actually shows items or is loading
      const hasVisibleContent = inlineMention.sections.some(s => s.items.length > 0) || inlineMention.isSearching
      if (hasVisibleContent && (e.key === 'Enter' || e.key === 'Tab' || e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        // These keys are handled by the InlineMentionMenu component
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        inlineMention.close()
        return
      }
    }

    // Don't submit when slash command menu is open - let it handle the Enter key
    if (inlineSlash.isOpen) {
      if (e.key === 'Enter' || e.key === 'Tab' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        // These keys are handled by the InlineSlashCommand component
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        inlineSlash.close()
        return
      }
    }

    // Don't submit when label menu is open - let it handle navigation keys
    if (inlineLabel.isOpen) {
      if (e.key === 'Enter' || e.key === 'Tab' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        inlineLabel.close()
        return
      }
    }

    // Skip submission during IME composition - user is confirming composed characters, not sending
    // Handle send key based on user preference:
    // - 'enter': Enter sends (Shift+Enter for newline)
    // - 'cmd-enter': ⌘/Ctrl+Enter sends (Enter for newline)
    if (sendMessageKey === 'enter') {
      // Enter sends, Shift+Enter adds newline
      if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
        e.preventDefault()
        submitMessage()
      }
      // Also allow Cmd/Ctrl+Enter to send (power user shortcut)
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
        e.preventDefault()
        submitMessage()
      }
    } else {
      // cmd-enter mode: ⌘/Ctrl+Enter sends, plain Enter adds newline
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
        e.preventDefault()
        submitMessage()
      }
      // Plain Enter is allowed to pass through (adds newline)
    }
    if (e.key === 'Escape') {
      // Skip blur if a popover/overlay is open — let the overlay handle ESC instead.
      // This prevents the input from consuming ESC when focus gets pulled back here
      // while a popover is still visible (portal DOM isolation means the event won't
      // reach the popover's DismissableLayer otherwise).
      if (!hasOpenOverlay()) {
        richInputRef.current?.blur()
      }
    }
  }

  // Handle input changes from RichTextInput
  const handleInputChange = React.useCallback((value: string) => {
    const nextValue = coerceInputText(value)
    if (nextValue && nextMessageSuggestion) setDismissedSuggestionReplyId(nextMessageSuggestion.replyId)
    // Get previous input value before updating state
    const prevValue = inputRef.current

    setInput(nextValue)
    syncToParent(nextValue) // Debounced sync to parent for draft persistence

    // Sync source selection when mentions are removed from input
    const mayHaveSourceMentions = prevValue.includes('[source:') || nextValue.includes('[source:')
    if (onSourcesChange && mayHaveSourceMentions) {
      // Parse mentions from previous and current input
      const prevMentions = parseMentions(prevValue, [], sourceSlugs)
      const currMentions = parseMentions(nextValue, [], sourceSlugs)
      const currentSourceSet = new Set(currMentions.sources)

      // Remove sources that were mentioned before but not anymore
      const removedSources = prevMentions.sources.filter(slug => !currentSourceSet.has(slug))
      if (removedSources.length > 0) {
        const newSlugs = optimisticSourceSlugs.filter(slug => !removedSources.includes(slug))
        setOptimisticSourceSlugs(newSlugs)
        onSourcesChange(newSlugs)
      }
    }
  }, [syncToParent, sourceSlugs, optimisticSourceSlugs, onSourcesChange, nextMessageSuggestion])

  const inlineSuggestion = nextMessageSuggestion && nextMessageSuggestion.replyId !== dismissedSuggestionReplyId
    && !input && !attachments.length && !disabled && !isProcessing && isFocusedPanel
    && !inlineSlash.isOpen && !inlineMention.isOpen && !inlineLabel.isOpen
    ? nextMessageSuggestion.text
    : undefined

  // Handle input with cursor position (for menu detection)
  const handleRichInput = React.useCallback((value: string, cursorPosition: number, meta?: RichTextInputChangeMeta) => {
    const nextValue = coerceInputText(value)
    const compositionInput = isCompositionInput(meta)
    const textBeforeCursor = nextValue.slice(0, cursorPosition)

    // Update inline slash command state
    if (inlineSlash.isOpen || textBeforeCursor.includes('/')) {
      inlineSlash.handleInputChange(nextValue, cursorPosition)
    }

    // Update inline mention state (for @mentions - sources, files, folders)
    if (inlineMention.isOpen || textBeforeCursor.includes('@')) {
      inlineMention.handleInputChange(nextValue, cursorPosition)
    }

    // Update inline label state (for #labels)
    if (inlineLabel.isOpen || textBeforeCursor.includes('#')) {
      inlineLabel.handleInputChange(nextValue, cursorPosition)
    }

    // Auto-capitalize first letter (but not for slash commands, @mentions, #labels, or IME text)
    let newValue = nextValue
    const capitalised = resolveAutoCapitalisedInput(nextValue, cursorPosition, {
      enabled: autoCapitalisation,
      isCompositionInput: compositionInput,
    })
    if (capitalised) {
      newValue = capitalised.text
      // Set cursor position BEFORE state update so it's used when useEffect syncs the value
      richInputRef.current?.setSelectionRange(capitalised.cursor, capitalised.cursor)
      setInput(newValue)
      syncToParent(newValue)
      return
    }

    if (compositionInput) return

    // Apply smart typography (-> to →, etc.)
    const typography = applySmartTypography(nextValue, cursorPosition)
    if (typography.replaced) {
      newValue = typography.text
      // Set cursor position BEFORE state update so it's used when useEffect syncs the value
      richInputRef.current?.setSelectionRange(typography.cursor, typography.cursor)
      setInput(newValue)
      syncToParent(newValue)
    }
  }, [inlineSlash, inlineMention, inlineLabel, syncToParent, autoCapitalisation])

  // Handle inline slash command selection (removes the /command text)
  const handleInlineSlashCommandSelect = React.useCallback((commandId: SlashCommandId) => {
    const newValue = inlineSlash.handleSelectCommand(commandId)
    setInput(newValue)
    syncToParent(newValue)
    richInputRef.current?.focus()
  }, [inlineSlash, syncToParent])

  // Handle inline slash skill selection (inserts a skill badge token)
  const handleInlineSlashSkillSelect = React.useCallback((skill: LoadedSkill) => {
    const { value: newValue, cursorPosition } = inlineSlash.handleSelectSkill(skill)
    setInput(newValue)
    syncToParent(newValue)
    richInputRef.current?.setSelectionRange(cursorPosition, cursorPosition)
    richInputRef.current?.focus()
  }, [inlineSlash, syncToParent])

  // Handle inline slash folder selection (inserts a directory badge)
  const handleInlineSlashFolderSelect = React.useCallback((path: string) => {
    const newValue = inlineSlash.handleSelectFolder(path)
    setInput(newValue)
    syncToParent(newValue)
    richInputRef.current?.focus()
  }, [inlineSlash, syncToParent])

  // Handle inline mention selection (inserts appropriate mention text)
  const handleInlineMentionSelect = React.useCallback((item: MentionItem) => {
    const { value: newValue, cursorPosition } = inlineMention.handleSelect(item)
    setInput(newValue)
    syncToParent(newValue)
    // Focus input and restore cursor position after badge renders
    setTimeout(() => {
      richInputRef.current?.focus()
      richInputRef.current?.setSelectionRange(cursorPosition, cursorPosition)
    }, 0)
  }, [inlineMention, syncToParent])

  // Handle inline label selection (removes the #label text from input)
  const handleInlineLabelSelect = React.useCallback((labelId: string) => {
    const newValue = inlineLabel.handleSelect(labelId)
    setInput(newValue)
    syncToParent(newValue)
    richInputRef.current?.focus()
  }, [inlineLabel, syncToParent])

  // Handle inline state selection from # menu (removes #text, changes session state)
  const handleInlineStateSelect = React.useCallback((stateId: string) => {
    const newValue = inlineLabel.handleSelect('')
    setInput(newValue)
    syncToParent(newValue)
    onSessionStatusChange?.(stateId)
    richInputRef.current?.focus()
  }, [inlineLabel, syncToParent, onSessionStatusChange])

  const followUpLayoutKey = React.useMemo(
    () => followUpItems.map(item => [
      item.id,
      item.index ?? '',
      item.noteLabel,
      item.selectedText,
      item.color ?? '',
    ].join('::')).join('|'),
    [followUpItems]
  )
  const previousFollowUpLayoutKeyRef = React.useRef<string | null>(null)
  const [animateFollowUpLayout, setAnimateFollowUpLayout] = React.useState(false)

  React.useEffect(() => {
    const previous = previousFollowUpLayoutKeyRef.current
    previousFollowUpLayoutKeyRef.current = followUpLayoutKey

    if (previous == null || previous === followUpLayoutKey) return

    setAnimateFollowUpLayout(true)
    const timer = window.setTimeout(() => {
      setAnimateFollowUpLayout(false)
    }, 220)

    return () => window.clearTimeout(timer)
  }, [followUpLayoutKey])

  const hasContent = input.trim() || attachments.length > 0 || followUpItems.length > 0
  const primaryInputAction = getPrimaryInputAction({
    isProcessing,
    hasContent: Boolean(hasContent),
    disabled,
    disableSend,
  })
  const showTextInput = shouldShowTextInput({ compactMode, isProcessing })

  // Pre-flight image-support check: warn when staged images would be silently
  // stripped by Pi SDK because the active custom-endpoint model is text-only.
  // Gate on pi_compat — built-in catalogs (anthropic/pi) are owned by the SDK
  // and we can't repair them from the UI here.
  const hasStagedImages = attachments.some(a => a.type === 'image' || a.mimeType?.startsWith('image/'))
  const showVisionWarning =
    hasStagedImages
    && !!effectiveConnectionDetails
    && isCompatProvider(effectiveConnectionDetails.providerType)
    && !modelSupportsImages(effectiveConnectionDetails, currentModel)

  const renderModelDetails = ({ option, connection }: ModelDetailsTarget) => {
    const description = option.descriptionKey ? t(option.descriptionKey) : option.description
    const priceLines = connection && isManagedLlmConnectionSlug(connection.slug)
      ? formatManagedModelPrice({ modelId: option.id, pricing: option.pricing, t, locale: i18n.language }).tooltipLines
      : undefined
    const rows: Array<{ label: string; value: React.ReactNode }> = []
    if (connection) {
      const levels = THINKING_LEVELS.filter(({ id }) =>
        id !== 'off' && modelSupportsThinkingLevel(connection, option.id, id)
      )
      rows.push({
        label: t('chat.modelPicker.detailThinking'),
        value: levels.length > 0
          ? <span className="break-keep">{levels.map(({ nameKey }) => t(nameKey)).join(' / ')}</span>
          : t('thinking.notSupported'),
      })
    }
    if (option.contextWindow) {
      rows.push({ label: t('chat.modelPicker.detailContextWindow'), value: formatTokenCount(option.contextWindow) })
    }
    if (option.maxOutputTokens) {
      rows.push({ label: t('chat.modelPicker.detailMaxOutput'), value: formatTokenCount(option.maxOutputTokens) })
    }
    if (priceLines?.length) {
      const [rate, ...notes] = priceLines
      rows.push({
        label: t('chat.modelPicker.detailPrice'),
        value: (
          <>
            <div>{rate}</div>
            {notes.map(note => <div key={note} className="text-muted-foreground">{note}</div>)}
          </>
        ),
      })
    }
    const modelId = stripPiPrefixForDisplay(option.id)
    if (modelId !== option.name) {
      rows.push({
        label: t('chat.modelPicker.detailModelId'),
        value: <span className="break-all">{modelId}</span>,
      })
    }

    return (
      <>
        <div className="text-[13px] font-medium leading-[20px] [overflow-wrap:anywhere]">{option.name}</div>
        {description && <p className="text-[12px] leading-[16px] text-muted-foreground">{description}</p>}
        <dl className="mt-[8px] grid grid-cols-[auto_minmax(0,1fr)] gap-x-[12px] gap-y-[4px] text-[12px] leading-[16px]">
          {rows.map(row => (
            <React.Fragment key={row.label}>
              <dt className="whitespace-nowrap text-muted-foreground">{row.label}</dt>
              <dd className="min-w-0 tabular-nums">{row.value}</dd>
            </React.Fragment>
          ))}
        </dl>
      </>
    )
  }

  const renderModelRow = ({
    option,
    connection,
    selected = false,
    disabled = false,
    disabledReason,
    showFamily = true,
    selectModel,
  }: {
    option: ModelMenuOption
    connection?: LlmConnection
    selected?: boolean
    disabled?: boolean
    disabledReason?: string
    /** Family is already shown by the series header, so only the version is needed. */
    showFamily?: boolean
    selectModel?: () => void
  }) => {
    const detailKey = `${connection?.slug ?? 'default'}:${option.id}`
    const detailsOpen = modelDetails?.key === detailKey
    const openDetails = (row: HTMLElement | null) => {
      modelDetailsAnchorRef.current = row
      setModelDetails({ key: detailKey, option, connection })
    }
    const toggleDetails = (row: HTMLElement | null) => {
      if (detailsOpen) setModelDetails(null)
      else openDetails(row)
    }
    const showVisionToggle = !disabled && !!connection && isCompatProvider(connection.providerType)
    const visionOn = !!connection && showVisionToggle && modelSupportsImages(connection, option.id)
    const priceDisplay = connection && isManagedLlmConnectionSlug(connection.slug)
      ? formatManagedModelPrice({ modelId: option.id, pricing: option.pricing, t, locale: i18n.language })
      : undefined
    const priceLabel = priceDisplay ? (
      <span
        aria-label={priceDisplay.ariaLabel}
        className={cn(
          "whitespace-nowrap text-[12px] font-normal leading-[16px] tabular-nums",
          !disabled && "text-foreground/70",
        )}
      >
        {priceDisplay.badge}
      </span>
    ) : null

    return (
      <StyledDropdownMenuItem
        key={detailKey}
        ref={selected ? selectedModelRowRef : undefined}
        role="menuitemradio"
        aria-checked={selected}
        aria-disabled={disabled || undefined}
        aria-expanded={detailsOpen}
        aria-describedby={detailsOpen ? modelDetailsId : undefined}
        onSelect={(event) => {
          if (disabled || !selectModel) {
            event.preventDefault()
            return
          }
          selectModel()
        }}
        onFocus={(event) => {
          // An open card follows the highlighted row, so models can be compared by moving.
          if (modelDetails && !detailsOpen) openDetails(event.currentTarget)
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight') {
            event.preventDefault()
            toggleDetails(event.currentTarget)
          } else if (event.key === 'ArrowLeft' && detailsOpen) {
            event.preventDefault()
            setModelDetails(null)
          }
        }}
        className={cn(
          MODEL_MENU_ROW,
          MENU_ROW_HIGHLIGHT,
          "group scroll-my-[32px]",
          disabled ? "cursor-default text-muted-foreground" : "cursor-pointer",
          selected && "font-medium",
        )}
      >
        {/* Long custom names take over the price column when there is no price to show. */}
        <div className={cn("min-w-0 text-left", !priceLabel && "col-span-2")}>
          <div className="truncate">
            {showFamily ? option.name : splitModelName(option.series, option.name).version}
          </div>
          {disabledReason && (
            <div className="truncate text-[12px] font-normal leading-[16px] text-muted-foreground">{disabledReason}</div>
          )}
        </div>
        {priceLabel && (
          <div className="flex justify-end pl-[16px]">
            {!disabled && priceDisplay?.tooltipLines?.length ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex">{priceLabel}</span>
                </TooltipTrigger>
                <TooltipContent
                  side="top"
                  align="center"
                  className="max-w-xs space-y-0.5 text-left"
                  style={{ zIndex: 'calc(var(--z-floating-menu, 400) + 10)' }}
                >
                  {priceDisplay.tooltipLines.map((line, index) => (
                    <div key={index}>{line}</div>
                  ))}
                </TooltipContent>
              </Tooltip>
            ) : priceLabel}
          </div>
        )}
        <div className="flex pl-[4px]">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                tabIndex={-1}
                aria-label={t('chat.modelPicker.detailsFor', { model: option.name })}
                aria-expanded={detailsOpen}
                className={cn(
                  "inline-flex h-5 w-5 items-center justify-center rounded-[4px] hover:bg-foreground/5 hover:text-foreground",
                  detailsOpen
                    ? "bg-foreground/5 text-foreground"
                    : "text-muted-foreground opacity-0 group-data-[highlighted]:opacity-100",
                )}
                // Keep focus on the row, otherwise the highlight drops and Enter hits this button.
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  toggleDetails(event.currentTarget.closest<HTMLElement>('[role="menuitemradio"]'))
                }}
              >
                <Info className="h-3.5 w-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">{t('chat.modelPicker.details')}</TooltipContent>
          </Tooltip>
        </div>
        <div className="flex pl-[4px] empty:pl-0">
          {showVisionToggle && connection && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  role="button"
                  tabIndex={0}
                  aria-label={visionOn
                    ? t('chat.modelPicker.supportsImagesOn')
                    : t('chat.modelPicker.supportsImagesOff')}
                  className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[4px] hover:bg-foreground/5"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    handleToggleModelVision(connection.slug, option.id, !visionOn)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      event.stopPropagation()
                      handleToggleModelVision(connection.slug, option.id, !visionOn)
                    }
                  }}
                >
                  <ImageIcon className={cn(
                    "h-3.5 w-3.5",
                    visionOn ? "text-foreground/70" : "text-foreground/30"
                  )} />
                </span>
              </TooltipTrigger>
              <TooltipContent>
                {visionOn
                  ? t('chat.modelPicker.supportsImagesOn')
                  : t('chat.modelPicker.supportsImagesOff')}
              </TooltipContent>
            </Tooltip>
          )}
        </div>
        {/* Reserved on every row so the mark never shifts the other columns. */}
        <div className="ml-[8px] flex h-3.5 w-3.5 items-center">
          {selected && <Check className="h-3.5 w-3.5 text-foreground" />}
        </div>
      </StyledDropdownMenuItem>
    )
  }

  const renderModelSeriesGroup = ({
    series,
    connection,
    selectedModelId,
    selectModel,
  }: {
    series: ModelMenuSeries
    connection?: LlmConnection
    selectedModelId?: string
    /** Omit to list the series without letting it be selected. */
    selectModel?: (modelId: string) => void
  }) => (
    <div key={`${connection?.slug ?? 'models'}:${series.name}`} role="group" aria-label={series.name} className="contents">
      <div className={MENU_LABEL}>{series.name}</div>
      {series.models.map(model => renderModelRow({
        option: model,
        connection,
        selected: model.id === selectedModelId,
        disabled: !selectModel,
        showFamily: false,
        selectModel: selectModel && (() => selectModel(model.id)),
      }))}
    </div>
  )

  const renderConnectionHeader = (connection: LlmConnection) => (
    <div className={cn(MENU_LABEL, "flex items-center gap-[6px] pt-[4px]")}>
      <ConnectionIcon connection={connection} size={13} />
      <span className="min-w-0 truncate">{connection.name}</span>
    </div>
  )

  const renderThinkingMenu = () => (
    <DropdownMenu
      open={thinkingDropdownOpen}
      onOpenChange={(open) => {
        if (open && !currentModelSupportsThinking) return
        setThinkingDropdownOpen(open)
        if (open) setModelDropdownOpen(false)
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              // Not `disabled`: the reason has to stay reachable by hover, focus and screen readers.
              aria-disabled={!currentModelSupportsThinking || undefined}
              aria-label={`${t('settings.ai.thinking')} · ${thinkingStatus}`}
              className={cn(
                "input-toolbar-btn inline-flex !h-7 shrink-0 select-none items-center gap-1 rounded-full px-2 text-[12px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                currentModelSupportsThinking
                  ? "hover:bg-foreground/[0.07]"
                  : "cursor-default text-muted-foreground",
                NARROW_PANEL_BUTTON,
                thinkingDropdownOpen && "bg-foreground/[0.07]",
              )}
            >
              <Brain className={cn("h-3.5 w-3.5 shrink-0", currentModelSupportsThinking && "text-foreground/70")} />
              <span className="shrink-0">{currentThinkingLabel}</span>
              {currentModelSupportsThinking && <ChevronDown className={cn("h-3 w-3 shrink-0 text-muted-foreground", NARROW_PANEL_HIDDEN)} />}
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">{`${t('settings.ai.thinking')} · ${thinkingStatus}`}</TooltipContent>
      </Tooltip>
      <StyledDropdownMenuContent side="top" align="end" sideOffset={6}>
        <div className={MENU_LABEL}>{t('settings.ai.thinking')}</div>
        {availableThinkingLevels.map(({ id, nameKey }) => {
          const selected = effectiveThinkingLevel === id
          return (
            <StyledDropdownMenuItem
              key={id}
              role="menuitemradio"
              aria-checked={selected}
              onSelect={() => onThinkingLevelChange?.(id)}
              className={cn(MENU_ROW_HIGHLIGHT, "cursor-pointer pr-[8px]", selected && "font-medium")}
            >
              <span className="flex-1 text-left">{t(nameKey)}</span>
              <div className="flex h-3.5 w-3.5 shrink-0 items-center">
                {selected && <Check className="h-3.5 w-3.5 text-foreground" />}
              </div>
            </StyledDropdownMenuItem>
          )
        })}
      </StyledDropdownMenuContent>
    </DropdownMenu>
  )

  const renderAttachmentPicker = (isExpanded: boolean) => (
    <FreeFormInputContextBadge
      icon={<Paperclip className="h-4 w-4" />}
      label={attachments.length > 0
        ? t('chat.filesCount', { count: attachments.length })
        : t('chat.attachFiles')
      }
      isExpanded={isExpanded}
      hasSelection={attachments.length > 0}
      onClick={handleAttachClick}
      tooltip={!isExpanded ? t('chat.attachFiles') : undefined}
      disabled={disabled}
    />
  )

  return (
    <form onSubmit={handleSubmit}>
      <div
        ref={containerRef}
        className={cn(
          'overflow-hidden transition-all',
          // Container styling - only when not wrapped by InputContainer
          !unstyled && 'rounded-[16px] shadow-middle',
          !unstyled && 'bg-background',
          isDraggingOver && 'ring-2 ring-foreground ring-offset-2 ring-offset-background bg-foreground/5'
        )}
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
      >
        {isProcessing && stop.failure && (
          <div role="alert" className="flex items-center gap-2 px-3 pt-2 text-xs text-destructive">
            {t('chat.stopFailed')}
            <button type="button" className="underline" onClick={() => stop.run()}>{t('common.retry')}</button>
          </div>
        )}
        {failedModel && (
          <div role="alert" className="flex items-center gap-2 px-3 pt-2 text-xs text-destructive">
            <span className="break-all">{t('chat.modelSwitchFailed', { model: currentModelDisplayName })}</span>
            <button type="button" className="shrink-0 underline" onClick={() => modelChange.run(...failedModel)}>
              {t('common.retry')}
            </button>
          </div>
        )}
        {/* Inline Slash Command Autocomplete */}
        <InlineSlashCommand
          open={inlineSlash.isOpen}
          onOpenChange={(open) => !open && inlineSlash.close()}
          sections={inlineSlash.sections}
          activeCommands={activeCommands}
          onSelectCommand={handleInlineSlashCommandSelect}
          onSelectSkill={handleInlineSlashSkillSelect}
          onSelectFolder={handleInlineSlashFolderSelect}
          filter={inlineSlash.filter}
          position={inlineSlash.position}
          anchorRef={containerRef}
          listboxId={slashListboxId}
          onActiveDescendantChange={setActiveSlashOptionId}
        />

        {/* Inline Mention Autocomplete (sources, files, folders) */}
        <InlineMentionMenu
          open={inlineMention.isOpen}
          onOpenChange={(open) => !open && inlineMention.close()}
          sections={inlineMention.sections}
          onSelect={handleInlineMentionSelect}
          filter={inlineMention.filter}
          position={inlineMention.position}
          workspaceId={workspaceId}
          maxWidth={280}
          isSearching={inlineMention.isSearching}
        />

        {/* Inline Label & State Autocomplete (#labels / #states) */}
        <InlineLabelMenu
          open={inlineLabel.isOpen}
          onOpenChange={(open) => !open && inlineLabel.close()}
          items={inlineLabel.items}
          onSelect={handleInlineLabelSelect}
          onAddLabel={handleAddLabel}
          filter={inlineLabel.filter}
          position={inlineLabel.position}
          states={inlineLabel.states}
          activeStateId={inlineLabel.activeStateId}
          onSelectState={handleInlineStateSelect}
        />

        {/* Controlled EditPopover for "Add New Label" — opens when user selects
            the option from the # menu with no matches.
            Spread the full config so optional fields like `inlineExecution`,
            `displayLabel`, and `displayLabelKey` reach the popover. The previous
            cherry-pick dropped `inlineExecution: true`, which made the popover
            fall back to the same-window deep-link path; that worked inside
            Electron but launched the desktop app from the WebUI via `craftagents://`.
            Match the AppShell pattern (which already uses spread). */}
        {addLabelEditConfig && (
          <EditPopover
            trigger={<span className="absolute top-0 left-0 w-0 h-0 overflow-hidden" />}
            open={addLabelPopoverOpen}
            onOpenChange={setAddLabelPopoverOpen}
            {...addLabelEditConfig}
            defaultValue={addLabelPrefill}
            secondaryAction={workspaceRootPath ? {
              label: 'Edit File',
              filePath: `${workspaceRootPath}/.craft-agent/labels/config.json`,
            } : undefined}
            side="top"
            align="start"
          />
        )}

        {/* Pre-flight image-support warning — only for pi_compat connections
            where the renderer can both detect text-only models and offer to
            flip the per-model supportsImages override on the spot. */}
        {showVisionWarning && effectiveConnectionDetails && (
          <ImageSupportWarningBanner
            modelName={currentModelDisplayName}
            onEnable={() => handleToggleModelVision(effectiveConnectionDetails.slug, currentModel, true)}
          />
        )}

        {/* Attachment Preview */}
        <AttachmentPreview
          attachments={attachments}
          onRemove={handleRemoveAttachment}
          disabled={disabled}
          loadingCount={loadingCount}
        />

        {/* Follow-up context chips */}
        <AnimatePresence initial={false}>
          {followUpItems.length > 0 && (
            <motion.div
              key="follow-up-chips"
              layout={animateFollowUpLayout}
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.18, ease: [0.2, 0, 0.2, 1] }}
              className="overflow-hidden"
            >
              <motion.div layout={animateFollowUpLayout} className="px-3 pt-3.5 pb-0">
                <motion.div layout={animateFollowUpLayout} className="flex flex-wrap gap-1">
                  <AnimatePresence initial={false}>
                    {followUpItems.map((item, idx) => {
                      const chipIndex = item.index ?? idx + 1
                      const tooltipText = item.selectedText.trim() || t('chat.selectedText')
                      const selectedExcerpt = formatFollowUpChipText(item.selectedText, t('chat.selectedText'), 50)
                      const noteExcerpt = formatFollowUpChipText(item.noteLabel, t('chat.followUp'), 50)

                      return (
                        <motion.button
                          key={item.id}
                          type="button"
                          layout={animateFollowUpLayout}
                          initial={{ opacity: 0, y: 6, scale: 0.98 }}
                          animate={{ opacity: 1, y: 0, scale: 1 }}
                          exit={{ opacity: 0, y: -4, scale: 0.98 }}
                          transition={{ duration: 0.16, ease: [0.2, 0, 0.2, 1] }}
                          className="inline-flex max-w-full items-center gap-1.5 overflow-hidden rounded-[6px] bg-foreground/2 pl-1.5 pr-2 py-1 text-[13px] text-foreground/80 select-none transition-colors hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          onClick={(event) => {
                            const rect = event.currentTarget.getBoundingClientRect()
                            onFollowUpClick?.(item, {
                              x: rect.left + rect.width / 2,
                              y: rect.top - 8,
                            })
                          }}
                        >
                          <Tooltip delayDuration={250}>
                            <TooltipTrigger asChild>
                              <span
                                role="button"
                                tabIndex={0}
                                className="inline-flex h-4 min-w-4 cursor-pointer items-center justify-center rounded-[4px] bg-background px-0.5 text-[10px] font-medium text-foreground shadow-minimal focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                                onMouseDown={(event) => {
                                  event.preventDefault()
                                  event.stopPropagation()
                                }}
                                onClick={(event) => {
                                  event.preventDefault()
                                  event.stopPropagation()
                                  onFollowUpIndexClick?.(item)
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault()
                                    event.stopPropagation()
                                    onFollowUpIndexClick?.(item)
                                  }
                                }}
                              >
                                {chipIndex}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="top" className="max-w-[420px] break-words text-xs">
                              {tooltipText}
                            </TooltipContent>
                          </Tooltip>
                          <span className="min-w-0 max-w-full overflow-hidden text-ellipsis whitespace-nowrap pr-0.5 text-left">
                            <span className="italic text-foreground/60">{selectedExcerpt}</span>
                            <span className="mx-1 text-foreground/40">·</span>
                            <span>{noteExcerpt}</span>
                          </span>
                        </motion.button>
                      )
                    })}
                  </AnimatePresence>
                </motion.div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Rich Text Input with inline mention badges */}
        {showTextInput && (
        <RichTextInput
          ref={assignRichInputRef}
          value={input}
          onChange={handleInputChange}
          onInput={handleRichInput}
          onBeforeTextEdit={beforeTextEdit}
          onCompositionStartCapture={() => {
            if (sessionId) finishComposition.current = sessionDrafts?.beginComposition(sessionId)
          }}
          onCompositionEndCapture={endComposition}
          onKeyDown={handleKeyDown}
          inlineSuggestion={inlineSuggestion}
          onPaste={handlePaste}
          onLongTextPaste={handleLongTextPaste}
          onFocus={() => { setIsFocused(true); onFocusChange?.(true) }}
          onBlur={() => {
            restoreCaretRef.current = true
            setIsFocused(false)
            onFocusChange?.(false)
          }}
          aria-label={t('chatInput.label')}
          aria-description={Array.isArray(effectivePlaceholder) ? effectivePlaceholder[0] : effectivePlaceholder}
          placeholder={effectivePlaceholder}
          disabled={disabled}
          skills={skills}
          sources={sources}
          mentionFiles={mentionFiles}
          workspaceId={workspaceId}
          // Long text fades out above the toolbar; the bottom and scroll padding keep the caret line out of the fade.
          className="pl-5 pr-4 pt-4 pb-3 scroll-pb-3 overflow-y-auto min-h-[88px] [mask-image:linear-gradient(to_bottom,black_calc(100%-12px),transparent)]"
          style={{ maxHeight: inputMaxHeight }}
          data-tutorial="chat-input"
          aria-haspopup="listbox"
          aria-expanded={inlineSlash.isOpen}
          aria-controls={inlineSlash.isOpen ? slashListboxId : undefined}
          aria-activedescendant={activeSlashOptionId}
          spellCheck={spellCheck}
          autoCapitalize="off"
        />
        )}

        {/* Bottom Row: Controls - wrapped in relative container for status slot overlay */}
        <div className="relative">
          {/* Status slot - escape interrupt overlay (highest priority), or a browser window status row */}
          <ToolbarStatusSlot
            showEscapeOverlay={isProcessing && showEscapeOverlay}
            sessionId={sessionId}
          />

          <div ref={toolbarRef} className="flex min-w-0 items-center gap-1 px-2 py-2">
          {/* Hidden file input for attach button (shared by compact and desktop) */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            disabled={disabled}
            className="hidden"
            onChange={handleFileInputChange}
          />
          {/* Compact mode: permission mode drawer + standard icon badges for attach/sources/working dir */}
          {compactMode && (
          <>
          {onPermissionModeChange && (
            <CompactPermissionModeSelector
              permissionMode={permissionMode}
              onPermissionModeChange={onPermissionModeChange}
            />
          )}
          {renderAttachmentPicker(false)}
          {onSourcesChange && (
            <div className="relative shrink min-w-0">
              <FreeFormInputContextBadge
                buttonRef={sourceButtonRef}
                icon={
                  optimisticSourceSlugs.length === 0 ? (
                    <DatabaseZap className="h-4 w-4" />
                  ) : (
                    <div className="flex items-center -ml-0.5">
                      {(() => {
                        const displaySources = selectedSourcesForBadge.slice(0, 3)
                        const remainingCount = selectedSourcesForBadge.length - 3
                        return (
                          <>
                            {displaySources.map((source, index) => (
                              <div
                                key={source.config.slug}
                                className={cn("relative h-5 w-5 rounded-[4px] bg-background shadow-minimal flex items-center justify-center", index > 0 && "-ml-1")}
                                style={{ zIndex: index + 1 }}
                              >
                                <SourceAvatar source={source} size="xs" />
                              </div>
                            ))}
                            {remainingCount > 0 && (
                              <div
                                className="-ml-1 h-5 w-5 rounded-[4px] bg-background shadow-minimal flex items-center justify-center text-[8px] font-medium text-muted-foreground"
                                style={{ zIndex: displaySources.length + 1 }}
                              >
                                +{remainingCount}
                              </div>
                            )}
                          </>
                        )
                      })()}
                    </div>
                  )
                }
                label={
                  optimisticSourceSlugs.length === 0
                    ? t("chat.sourcesTooltip")
                    : (() => {
                        if (selectedSourcesForBadge.length === 1) return selectedSourcesForBadge[0].config.name
                        return t("chat.sourcesCount", { count: selectedSourcesForBadge.length })
                      })()
                }
                isExpanded={false}
                hasSelection={optimisticSourceSlugs.length > 0}
                showChevron={false}
                isOpen={sourceDropdownOpen}
                disabled={disabled}
                onClick={() => setSourceDropdownOpen(prev => !prev)}
                tooltip={t("chat.sourcesTooltip")}
              />
              <SourceSelectorPopover
                open={sourceDropdownOpen}
                onOpenChange={setSourceDropdownOpen}
                anchorRef={sourceButtonRef}
                sources={sources}
                selectedSlugs={optimisticSourceSlugs}
                onToggleSlug={(slug) => {
                  const isEnabled = optimisticSourceSlugs.includes(slug)
                  const newSlugs = isEnabled
                    ? optimisticSourceSlugs.filter(currentSlug => currentSlug !== slug)
                    : [...optimisticSourceSlugs, slug]
                  setOptimisticSourceSlugs(newSlugs)
                  onSourcesChange?.(newSlugs)
                }}
              />
            </div>
          )}
          {onWorkingDirectoryChange && (
            <WorkingDirectoryBadge
              workingDirectory={workingDirectory}
              onWorkingDirectoryChange={onWorkingDirectoryChange}
              sessionFolderPath={sessionFolderPath}
              workspaceId={workspaceId}
            />
          )}
          </>
          )}

          {/* Desktop: attachments and hover skill/source submenus, then permission */}
          {!compactMode && (
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          <InputAddMenu
            disabled={disabled}
            skills={skills}
            sources={sources}
            selectedSourceSlugs={optimisticSourceSlugs}
            onAttach={handleAttachClick}
            onSelectSkill={skill => {
              const { value, cursorPosition } = replaceSlashSkillSelection(inputRef.current, 0, 0, skill)
              setInput(value)
              syncToParent(value)
              richInputRef.current?.setSelectionRange(cursorPosition, cursorPosition)
              richInputRef.current?.focus()
            }}
            onToggleSource={onSourcesChange ? slug => {
              const next = optimisticSourceSlugs.includes(slug)
                ? optimisticSourceSlugs.filter(current => current !== slug)
                : [...optimisticSourceSlugs, slug]
              setOptimisticSourceSlugs(next)
              onSourcesChange(next)
            } : undefined}
          />

          {onPermissionModeChange && (
            <DesktopPermissionModeSelector
              permissionMode={permissionMode}
              onPermissionModeChange={onPermissionModeChange}
              sessionId={sessionId}
            />
          )}

          </div>
          )}

          {/* Right side: keep primary actions visible while truncating long model names. */}
          <div className="ml-auto flex min-w-0 max-w-[52%] items-center justify-end shrink-0">
          {/* 5. Model Selector - Hidden in compact mode (EditPopover embedding) */}
          {!compactMode && (
          <DropdownMenu
            open={modelDropdownOpen}
            onOpenChange={(open) => {
              setModelDropdownOpen(open)
              if (open) setThinkingDropdownOpen(false)
              if (!open) setModelDetails(null)
            }}
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    disabled={modelChange.pending}
                    aria-busy={modelChange.pending}
                    aria-label={connectionUnavailable
                      ? t('chat.modelPicker.chooseModel')
                      : `${t('chat.modelPicker.chooseModel')} · ${currentModelDisplayName}`}
                    className={cn(
                      "input-toolbar-btn inline-flex !h-7 min-w-0 max-w-[240px] select-none items-center gap-1 rounded-full px-2 text-[12px] transition-colors hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      NARROW_PANEL_BUTTON,
                      // The tooltip trigger owns `data-state` on this element, so mirror the open state here.
                      modelDropdownOpen && "bg-foreground/[0.07]",
                      connectionUnavailable && "text-destructive",
                    )}
                  >
                    {modelChange.pending ? (
                      <span role="status" className="min-w-0 truncate">{t('chat.switchingModel')}</span>
                    ) : connectionUnavailable ? (
                      <>
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                        <span className="min-w-0 truncate">{t('common.unavailable')}</span>
                      </>
                    ) : (
                      <>
                        {effectiveConnectionDetails && llmConnections.length > 1 && storage.get(storage.KEYS.showConnectionIcons, true) && <ConnectionIcon connection={effectiveConnectionDetails} size={13} showTooltip />}
                        <span className="min-w-0 truncate">
                          <span className="font-medium">{currentModelNameParts.family}</span>
                          {currentModelNameParts.version !== currentModelNameParts.family && (
                            <span className="ml-1">{currentModelNameParts.version}</span>
                          )}
                        </span>
                        {!connectionDefaultModel && <ChevronDown className={cn("h-3 w-3 shrink-0 text-muted-foreground", NARROW_PANEL_HIDDEN)} />}
                      </>
                    )}
                  </button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent side="top">
                {currentModelDisplayName}
              </TooltipContent>
            </Tooltip>
            <StyledDropdownMenuContent
              side="top"
              align="end"
              sideOffset={6}
              className="max-h-[min(var(--radix-dropdown-menu-content-available-height),480px)] w-max min-w-[260px] max-w-[440px]"
            >
              {/* Connection unavailable message */}
              {connectionUnavailable ? (
                <div className="flex flex-col items-center justify-center whitespace-normal py-6 px-4 text-center">
                  <AlertCircle className="h-8 w-8 text-destructive mb-2" />
                  <div className="font-medium text-sm mb-1">{t('chat.connectionUnavailable')}</div>
                  <div className="text-xs text-muted-foreground">
                    {t('chat.connectionUnavailableDescription')}
                  </div>
                </div>
              ) : (
              <div className={MODEL_MENU_GRID}>
              {connectionDefaultModel ? (
                renderModelRow({
                  option: availableModels
                    .filter(m => (typeof m === 'string' ? m : m.id) === connectionDefaultModel)
                    .map(toModelMenuOption)[0]
                    ?? { id: connectionDefaultModel, name: stripPiPrefixForDisplay(connectionDefaultModel), series: '' },
                  connection: effectiveConnectionDetails ?? undefined,
                  selected: true,
                  disabled: true,
                  disabledReason: t('chat.connectionDefault'),
                })
              ) : isEmptySession && llmConnections.length > 1 ? (
                <>
                  {managedModelSeries.map(({ connection, series }) => renderModelSeriesGroup({
                    series,
                    connection,
                    selectedModelId: effectiveConnection === connection.slug ? currentModel : undefined,
                    selectModel: modelId => modelChange.run(modelId, connection.slug),
                  }))}
                  {managedModelSeries.length > 0 && customConnectionsByProvider.length > 0 && (
                    <StyledDropdownMenuSeparator className="col-span-full" />
                  )}
                  {/* Flat view for user-configured connections. */}
                  {customConnectionsByProvider.map(([providerName, connections], index) => (
                    <React.Fragment key={providerName}>
                      <div className={MENU_LABEL}>{providerName}</div>
                      {connections.map((conn) => {
                        const isCurrentConnection = effectiveConnection === conn.slug
                        return (
                          <div key={conn.slug} role="group" aria-label={conn.name} className="contents">
                            {renderConnectionHeader(conn)}
                            {conn.isAuthenticated ? (
                              (conn.models || ANTHROPIC_MODELS).map(toModelMenuOption).map((model) => (
                                renderModelRow({
                                  option: model,
                                  connection: conn,
                                  selected: isCurrentConnection && model.id === currentModel,
                                  selectModel: () => {
                                    // If selecting a different connection, update both connection and model
                                    if (!isCurrentConnection && onConnectionChange) {
                                      onConnectionChange(conn.slug)
                                    }
                                    // Always pass connection with model for proper persistence
                                    modelChange.run(model.id, conn.slug)
                                  },
                                })
                              ))
                            ) : (
                              <div className={MENU_NOTE}>{t('settings.ai.notAuthenticated')}</div>
                            )}
                          </div>
                        )
                      })}
                      {index < customConnectionsByProvider.length - 1 && (
                        <StyledDropdownMenuSeparator className="col-span-full" />
                      )}
                    </React.Fragment>
                  ))}
                </>
              ) : isEmptySession && isManagedEffectiveConnection ? (
                managedModelSeries.map(({ connection, series }) => renderModelSeriesGroup({
                  series,
                  connection,
                  selectedModelId: effectiveConnection === connection.slug ? currentModel : undefined,
                  selectModel: modelId => modelChange.run(modelId, connection.slug),
                }))
              ) : (
                /* Flat model list (single connection or session started) */
                <>
                  {/* Indicator showing which connection is being used */}
                  {!isEmptySession && currentConnectionDetails && llmConnections.length > 1 && !isManagedLlmConnectionSlug(currentConnectionDetails.slug) && (
                    <>
                      <div className={cn(MENU_NOTE, "pt-[4px]")}>
                        {t('chat.usingConnection', { name: currentConnectionDetails.name })}
                      </div>
                      <StyledDropdownMenuSeparator className="col-span-full" />
                    </>
                  )}
                  {/* Model options based on effective connection's provider type */}
                  {availableModelSeries.map(series => renderModelSeriesGroup({
                    series,
                    connection: effectiveConnectionDetails ?? undefined,
                    selectedModelId: currentModel,
                    selectModel: modelId => modelChange.run(modelId, effectiveConnection),
                  }))}
                </>
              )}

              {lockedModelConnections.length > 0 && (
                <>
                  <StyledDropdownMenuSeparator className="col-span-full" />
                  <div className={cn(MENU_NOTE, "pb-0 pt-[4px]")}>{t('chat.modelPicker.switchLocked')}</div>
                </>
              )}
              {managedModelSeries
                .filter(({ connection }) => lockedModelConnections.includes(connection))
                .map(({ connection, series }) => renderModelSeriesGroup({ series, connection }))}
              {lockedModelConnections
                .filter(connection => !isManagedLlmConnectionSlug(connection.slug))
                .map(connection => (
                  <div key={connection.slug} role="group" aria-label={connection.name} className="contents">
                    {renderConnectionHeader(connection)}
                    {(connection.models || ANTHROPIC_MODELS).map(toModelMenuOption).map(model => renderModelRow({
                      option: model,
                      connection,
                      disabled: true,
                    }))}
                  </div>
                ))}
              </div>
              )}

              {/* Beside the menu rather than inside it, so opening details never moves the list. */}
              <Popover open={!!modelDetails} onOpenChange={(open) => { if (!open) setModelDetails(null) }}>
                <PopoverAnchor virtualRef={modelDetailsAnchorRef as React.RefObject<HTMLElement>} />
                {modelDetails && (
                  <PopoverContent
                    id={modelDetailsId}
                    side="left"
                    align="start"
                    sideOffset={10}
                    aria-label={modelDetails.option.name}
                    className="w-[min(280px,var(--radix-popover-content-available-width))] p-[12px]"
                    onOpenAutoFocus={(event) => event.preventDefault()}
                    onInteractOutside={(event) => event.preventDefault()}
                    onCloseAutoFocus={(event) => {
                      // Focus stays on the row unless the card itself was clicked.
                      event.preventDefault()
                      if (document.activeElement === document.body) modelDetailsAnchorRef.current?.focus()
                    }}
                  >
                    {renderModelDetails(modelDetails)}
                  </PopoverContent>
                )}
              </Popover>
            </StyledDropdownMenuContent>
          </DropdownMenu>
          )}

          {/* 5.2 Thinking Level Selector */}
          {!compactMode && onThinkingLevelChange && !connectionUnavailable && renderThinkingMenu()}

          {/* 5.5 Context Usage */}
          {contextUsage && !compactMode && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className={cn(
                    "ml-1 inline-flex h-6 w-6 items-center justify-center rounded-full transition-colors select-none",
                    contextUsage.percent >= 80
                      ? "text-info hover:bg-info/10"
                      : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
                  )}
                  aria-label={`${t('chat.contextUsage', 'Context usage')}: ${contextUsage.label} (${contextUsage.tokenLabel})`}
                >
                  {contextStatus?.isCompacting ? (
                    <Spinner className="h-3.5 w-3.5" />
                  ) : (
                    <svg aria-hidden="true" className="h-4 w-4 -rotate-90" viewBox="0 0 16 16">
                      <circle
                        className="stroke-current opacity-20"
                        cx="8"
                        cy="8"
                        r="6.5"
                        fill="none"
                        strokeWidth="2"
                      />
                      <circle
                        className="stroke-current"
                        cx="8"
                        cy="8"
                        r="6.5"
                        fill="none"
                        pathLength="100"
                        strokeDasharray="100"
                        strokeDashoffset={100 - contextUsage.percent}
                        strokeLinecap="round"
                        strokeWidth="2"
                      />
                    </svg>
                  )}
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <span className="flex flex-col gap-0.5">
                  <span>{t('chat.contextUsage', 'Context usage')}: {contextUsage.label}</span>
                  <span className="text-xs opacity-70">{contextUsage.tokenLabel}</span>
                </span>
              </TooltipContent>
            </Tooltip>
          )}

          {/* 6. Send/Stop Button - Queue new drafts while processing, otherwise stop */}
          {primaryInputAction === 'stop' ? (
            <Button
              type="button"
              size="icon"
              variant="secondary"
              aria-label={stop.pending ? t('chat.stopping') : t('chat.stopResponse')}
              aria-busy={stop.pending}
              disabled={disabled || stop.pending}
              className="send-btn h-7 w-7 rounded-full shrink-0 hover:bg-foreground/15 active:bg-foreground/20 ml-2"
              onClick={() => stop.run()}
            >
              {stop.pending ? <Spinner /> : <Square className="h-3 w-3 fill-current" />}
            </Button>
          ) : (
            <Button
              type="submit"
              size="icon"
              aria-label={t('shortcuts.sendMessage')}
              className="send-btn h-7 w-7 rounded-full shrink-0 ml-2"
              disabled={!hasContent || disabled || disableSend || attachmentsBusy || unresolvedFiles}
              data-tutorial="send-button"
            >
              <ArrowUp className="h-4 w-4" />
            </Button>
          )}
          </div>
          </div>
        </div>
      </div>
    </form>
  )
}
