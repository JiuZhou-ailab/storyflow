// input: Workspace sessions and creation sources, Pi product projections, persistence stores, Project lifecycle coordinator, and Host services
// output: Generation-owned atomic sends, projected Pi events, composer suggestions, commands, remembered permission choices, and drained Host teardown
// pos: Storyflow Product Host session boundary; Pi owns Agent turn execution

import type { EventSink } from '@craft-agent/server-core/transport'
import type { ISessionManager, IBrowserPaneManager, ExecutePromptAutomationInput, HumanTakeoverChangeOptions } from '@craft-agent/server-core/handlers'
import { validateFilePath, getWorkspaceAllowedDirs } from '@craft-agent/server-core/handlers'
import { join } from 'path'
import { readFile, mkdir, rm } from 'fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { type AgentEvent, setPermissionMode, hydratePreviousPermissionMode, type PermissionMode, unregisterSessionScopedToolCallbacks, AbortReason, type AuthRequest, type AuthResult } from '@craft-agent/shared/agent'
import { resolveContainedFile } from '@craft-agent/session-tools-core/path-security'
import type { UserQuestionRequest, UserQuestionResponse } from '@craft-agent/session-tools-core'
import {
  resolveSessionConnection,
  resolveBackendContext,
  cleanupSourceRuntimeArtifacts,
} from '@craft-agent/shared/agent/backend'
import type {
  ConversationRewindRequest,
  ConversationRewindResult,
  ManagedModelAccess,
} from '@craft-agent/shared/agent/backend/types'
import { getDefaultThinkingLevel } from '@craft-agent/shared/config'
import type { SessionCreationOrigin } from '../handlers/session-manager-interface'
import { PrivilegedExecutionBroker } from '@craft-agent/server-core/services'
import {
  CHATGPT_PLAN_CONNECTION_SLUG,
  getWorkspaces,
  getWorkspaceByNameOrId,
  loadConfigDefaults,
  loadStoredConfig,
  MODEL_REGISTRY,
  removeWorkspace as removeStoredWorkspace,
  saveConfig,
  setActiveWorkspace,
  updateWorkspaceRemoteServer,
  type Workspace,
  type WorkspaceInfo,
} from '@craft-agent/shared/config'
import { toWorkspaceInfo, type ActiveSessionInfo, type RemoteServerConnectionInput } from '@craft-agent/core/types'
import {
  resolveProjectOwnedPath,
  isFreeConversationWorkspaceId,
  commitWorkspaceRootRelink,
  discoverLegacyWorkingDirectoryRoots,
  isWorkspaceRootAvailable,
  listSessionWorkspaces,
  loadWorkspaceConfig,
  migrateLegacyLocalProjectDirectoryIdentity,
  rebaseWorkspaceDefaultWorkingDirectory,
  rebasePathWithinProjectRoot,
  registerLocalProject as registerStoredLocalProject,
  resolveRuntimeWorkspaceById,
  resolveWorkspaceWorkingDirectory,
} from '@craft-agent/shared/workspaces'
import {
  // Session persistence functions
  loadSession as loadStoredSession,
  saveSession as saveStoredSession,
  createSession as createStoredSession,
  deleteSession as deleteStoredSession,
  updateSessionMetadata,
  getSessionPath as getSessionStoragePath,
  sessionPersistenceQueue,
  getHeaderMetadataSignature,
  getSessionFilePath,
  getSessionPlansPath,
  readSessionHeader,
  type SessionBundle,
  type DispatchMode,
  type StoredSession,
  type StoredMessage,

  type SessionStatus,
  type SessionHeader,
} from '@craft-agent/shared/sessions'
import { createSourceGrantRefs, loadWorkspaceSources, loadAllSources, getSourcesBySlugs, isSourceHostGranted, isSourceUsable, resolveHostGrantedSourceSlugs, type LoadedSource, TokenRefreshManager } from '@craft-agent/shared/sources'
import { ConfigWatcher, type ConfigWatcherCallbacks } from '@craft-agent/shared/config'
import { getLastApiError } from '@craft-agent/shared/provider-diagnostics'
import { isParentTaskTool } from '@craft-agent/shared/utils/toolNames'
import { classifyFsError, retryTransientFs, isLowSignal } from '@craft-agent/shared/utils'
import { generateMessageId } from '@craft-agent/shared/protocol'
import type {
  CreateSessionOptions, FileAttachment, NovelSelectionRewriteRequest, NovelSelectionRewriteResult,
  OneShotLlmRequest, OneShotLlmResult, RemoteSessionTransferPayload, SendMessageOptions, Session, SessionEvent, UnreadSummary,
} from '@craft-agent/shared/protocol'
import { type Message, type StoredAttachment, type ToolDisplayMeta, type TurnMetrics, type TurnUsage, type TypedError } from '@craft-agent/core/types'
import { formatPathsToRelative, formatToolInputPaths, perf, selectSpreadMessages, normalizePath } from '@craft-agent/shared/utils'
import { getCurrentLanguageName, setupI18n } from '@craft-agent/shared/i18n'
import { buildNovelSelectionRewritePrompt, sanitizeNovelSelectionReplacement } from '@craft-agent/shared/writing'
import { loadPiSkillCatalog } from '@craft-agent/shared/skills'
import { getMiniModel } from '@craft-agent/shared/config'
import { type ThinkingLevel, normalizeThinkingLevel } from '@craft-agent/shared/agent/thinking-levels'
import { evaluateAutoLabels } from '@craft-agent/shared/labels/auto'
import { listLabels } from '@craft-agent/shared/labels/storage'
import { ensureLabelsExist } from '@craft-agent/shared/labels/crud'
import { ValidationAutomations } from './validation-automations'
import { type PendingPrompt, AutomationSystem, canonicalizeSkillReferences, createPromptHistoryEntry, appendAutomationHistoryEntry } from '@craft-agent/shared/automations'
import { filterAttachmentsForModelInput } from './runtime-config'
import { captureWriteOriginalContent } from './write-original-content'
import {
  canAutoEnableSource,
  capPermissionMode,
  createManagedSession,
  hasPersistedAssistantBranchability,
  managedToSession,
  resolveLiveAssistantBranchability,
  resolveManagedConnectionSlug,
  resolveSupportsBranching,
  resolveWorkspaceDefaultPermissionMode,
  type AgentInstance,
  type ManagedSession,
} from './managed-session'
import { isPermissionMode, PermissionModePreferences } from './permission-mode-preferences'
import { getPiTurnAnchor, loadPiTurnAnchors, requireSdkForkBranchAnchor, savePiTurnAnchor } from './pi-turn-anchors'
import { resolveToolDisplayMeta } from './tool-display'
export { consumePendingSdkFork } from './managed-session'
import { SESSION_TURN_HARD_TIMEOUT_MS, TurnWatchdog, type TurnWatchdogTimeout } from './turn-watchdog'
import { wireBrowserPaneTools } from './browser-pane-bridge'
import { WorkspaceFreshness } from './workspace-freshness'
import { isManagedAccessRefreshError } from '@craft-agent/shared/auth/managed-access'
import {
  isManagedDefaultGatewayConnection,
  normalizeManagedDefaultGatewayAuthError,
  readGatewayWalletErrorCode,
  presentManagedAccessRecovery,
  type ManagedAccessRenewal,
} from './managed-gateway-auth-error'

// Import from server-core domain utilities
import { CHATGPT_PLAN_INTERACTIVE_ONLY, sanitizeForTitle, shouldActivateBrowserOverlay, rollbackFailedBranchCreation } from '@craft-agent/server-core/domain'
export { sanitizeForTitle }

// Host-injected singletons (logger/platform/runtime hooks) live in
// session-runtime.ts; re-exported here for host compatibility.
export { setSessionPlatform, setSessionRuntimeHooks } from './session-runtime'
import {
  getSessionLog,
  getSessionRuntimeHooks,
  getResourceProjectRoot,
  hasPersistedPiTranscript,
  getLastFinalOutputMessageId,
} from './session-runtime'
import { SessionBroadcaster } from './session-broadcaster'
import { promptInputFrom, TurnActivityTracker } from './turn-activity'
import { suggestNextMessage } from './next-message-suggestion'
import { revokeShare } from './share-service'
import { MessageEdits } from './message-edits'
import {
  setPendingPlanExecution,
  markCompactionComplete,
  markPendingPlanExecutionDispatched,
  clearPendingPlanExecution,
  getPendingPlanExecution,
  type PendingPlanExecutionState,
} from './plan-tracking'
import { SessionCrudMetadata } from './session-crud-metadata'
import { AuthFlow } from './auth-flow'
import { ExportImport } from './export-import'
import { buildServersFromSources } from './source-bridge'
import { SessionPersistence } from './persistence'
import { AgentRuntimeLease } from './agent-runtime-lease'
import { AgentRuntime } from './agent-runtime'
import { ProjectLifecycleCoordinator, ProjectLifecycleTransitionError, type ProjectTransitionClaim, type ProjectInvalidationClaim, type WorkspaceRelinkClaim } from './project-lifecycle-coordinator'

export { AGENT_FLAGS } from './agent-runtime'

const MAX_ADMIN_REMEMBER_MINUTES = 60

// Window during which fs.watch metadata-revert events from our own atomic write
// are ignored, so the watcher does not roll back the in-memory mutation we
// just persisted. See onSessionMetadataChange.
const METADATA_WRITE_GUARD_MS = 5000

/**
 * Text sent to the session when a plan is approved from outside the desktop
 * UI (e.g. Telegram button). Mirrors the English `plan.approved` i18n key
 * used by the desktop flow at `plan-approval-message.ts`. Not localized —
 * the agent reads this, not the end user.
 */
const PLAN_APPROVAL_MESSAGE = 'Plan approved, please execute.'

// validateSpawnAttachmentPath removed — use shared validateFilePath from @craft-agent/server-core/handlers

/**
 * Result of expired-credential refresh.
 */
interface RefreshExpiredCredentialsResult {
  /** Number of sources whose tokens were successfully refreshed */
  refreshedCount: number
  /** Sources that failed to refresh (for warning display) */
  failedSources: Array<{ slug: string; reason: string }>
}

interface SessionDeletionClaim {
  managed: ManagedSession
  projectId: string
  workspaceRootPath: string
  runtimeEpoch: number
}

/**
 * Refresh expired OAuth / renew-endpoint tokens for the given sources.
 *
 * Side effects (carried by `TokenRefreshManager.ensureFreshToken`):
 * - Success: source.config.isAuthenticated = true (in-memory + on disk).
 * - Failure: source.config.isAuthenticated = false + connectionStatus = 'needs_auth'
 *   (in-memory + on disk), so isSourceUsable() returns false and the source is
 *   excluded from intendedSlugs by callers.
 *
 * The caller is responsible for building servers AFTER this returns — that way
 * a single fresh build sees the correct credentials and the correct usable set.
 * Issue #710.
 */
async function refreshExpiredCredentials(
  sources: LoadedSource[],
  tokenRefreshManager: TokenRefreshManager
): Promise<RefreshExpiredCredentialsResult> {
  getSessionLog().debug('[OAuth] Checking if any tokens need refresh')

  const needRefresh = await tokenRefreshManager.getSourcesNeedingRefresh(sources)
  if (needRefresh.length === 0) {
    return { refreshedCount: 0, failedSources: [] }
  }

  getSessionLog().debug(`[OAuth] Refreshing ${needRefresh.length} source(s): ${needRefresh.map(s => s.config.slug).join(', ')}`)

  const { refreshed, failed } = await tokenRefreshManager.refreshSources(needRefresh)

  const failedSources = failed.map(({ source, reason }) => ({
    slug: source.config.slug,
    reason,
  }))

  return { refreshedCount: refreshed.length, failedSources }
}

// Managed-session factory moved to managed-session.ts; re-exported for host/test compatibility.
export { createManagedSession } from './managed-session'

function localDateKey(timestamp: number): string {
  const date = new Date(timestamp)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

class QueuedReplaySupersededError extends Error {}

export class SessionManager implements ISessionManager {
  constructor(
    private readonly resolveSessionRuntimeWorkspace: (
      workspaceId: string,
      managed: ManagedSession,
    ) => Workspace | null = workspaceId => resolveRuntimeWorkspaceById(workspaceId),
    private readonly permissionModePreferences = new PermissionModePreferences(),
  ) {}

  private sessions: Map<string, ManagedSession> = new Map()
  private stopTimers = new Map<ManagedSession, ReturnType<typeof setTimeout>>()
  private readonly workspaceFreshness = new WorkspaceFreshness()
  private stoppingGenerations = new WeakMap<ManagedSession, number>()
  /** Resolves only after a requested stop has completed its final transcript cleanup. */
  private stopDrainWaiters = new Map<ManagedSession, {
    generation: number
    promise: Promise<void>
    resolve: () => void
  }>()
  private queuedReplays = new WeakMap<ManagedSession, object>()
  private queuedMessagePublications = new WeakMap<ManagedSession, Promise<void>>()
  // A later transcript write can succeed while a failed Stop still needs to be retried.
  private failedQueueStops = new WeakMap<ManagedSession, { silent: boolean }>()
  private unsavedSessionSnapshots = new WeakSet<ManagedSession>()
  private turnDrains = new WeakMap<ManagedSession, Promise<void>>()

  private clearStopTimer(managed: ManagedSession): void {
    const timer = this.stopTimers.get(managed)
    if (timer) clearTimeout(timer)
    this.stopTimers.delete(managed)
  }

  private ensureStopDrainWaiter(managed: ManagedSession, generation: number): void {
    const existing = this.stopDrainWaiters.get(managed)
    if (existing?.generation === generation) return
    const deferred = Promise.withResolvers<void>()
    this.stopDrainWaiters.set(managed, {
      generation,
      promise: deferred.promise,
      resolve: deferred.resolve,
    })
  }

  private async waitForStopDrain(managed: ManagedSession): Promise<void> {
    const waiter = this.stopDrainWaiters.get(managed)
    if (waiter) await waiter.promise
  }

  private resolveStopDrainWaiter(managed: ManagedSession, generation: number): void {
    const waiter = this.stopDrainWaiters.get(managed)
    if (waiter?.generation !== generation) return
    this.stopDrainWaiters.delete(managed)
    waiter.resolve()
  }
  /** Refresh the Host-owned Project snapshot before a Session operation or Pi lease. */
  private refreshSessionWorkspace(managed: ManagedSession): boolean {
    if (isFreeConversationWorkspaceId(managed.workspace.id)) return false
    const previous = managed.workspace
    const current = this.resolveSessionRuntimeWorkspace(previous.id, managed)
    if (!current) {
      throw new Error(`Project directory is unavailable; relink Project ${previous.id} before using this Session`)
    }
    const previousGrants = previous.grantedWorkingDirectoryRoots ?? []
    const currentGrants = current.grantedWorkingDirectoryRoots ?? []
    const runtimeChanged = previous.rootPath !== current.rootPath
      || previous.directoryConfigId !== current.directoryConfigId
      || previousGrants.length !== currentGrants.length
      || previousGrants.some((root, index) => root !== currentGrants[index])
    managed.workspace = current
    return runtimeChanged
  }
  private getMutableSession(sessionId: string): ManagedSession | undefined {
    const managed = this.sessions.get(sessionId)
    return managed?.runtimeState ? undefined : managed
  }
  /** Outbound event delivery — sole owner of the EventSink and delta batching state. */
  private broadcaster = new SessionBroadcaster()
  private turnActivity = new TurnActivityTracker((managed, activity) => {
    if (this.sessions.get(managed.id) !== managed) return
    this.sendEvent({ type: 'turn_activity', sessionId: managed.id, activity }, managed.workspace.id)
  })
  private messageEdits = new MessageEdits({
    getSession: id => this.getMutableSession(id),
    persistSession: managed => this.persistSession(managed),
    broadcaster: this.broadcaster,
  })
  private crudMetadata = new SessionCrudMetadata({
    getSession: id => this.getMutableSession(id),
    allSessions: () => [...this.sessions.values()].filter(managed => !managed.runtimeState),
    persistSession: managed => this.persistSession(managed),
    flushSession: sessionId => this.flushSession(sessionId),
    sendEvent: (event, workspaceId) => this.sendEvent(event, workspaceId),
    emitUnreadSummaryChanged: () => this.emitUnreadSummaryChanged(),
    setMetadataWriteGuard: managed => this.setMetadataWriteGuard(managed),
    notifyFileChange: (workspaceRootPath, relativePath) =>
      this.configWatchers.get(workspaceRootPath)?.notifyFileChange(relativePath),
  })
  private authFlow = new AuthFlow({
    withSessionOperation: (sessionId, work) =>
      this.withSessionOperation(sessionId, undefined, work),
    sendEvent: (event, workspaceId) => this.sendEvent(event, workspaceId),
    persistSession: managed => this.persistSession(managed),
    withAgentRuntimeLock: (managed, work, allowClosing) => this.withAgentRuntimeLock(managed, work, allowClosing),
    sendMessage: (sessionId, message, attachments, storedAttachments, options) =>
      this.sendMessage(sessionId, message, attachments, storedAttachments, options),
  })
  private exportImport = new ExportImport({
    getSession: id => this.sessions.get(id),
    hasSession: id => this.sessions.has(id),
    setSession: (id, managed) => this.sessions.set(id, managed),
    createSessionLocked: workspaceId => this.createSessionLocked(workspaceId),
    ensureMessagesLoaded: managed => this.ensureMessagesLoaded(managed),
    resolveManagedModelAccess: managed => this.resolveManagedModelAccess(managed),
    persistSession: managed => this.persistSession(managed),
    sendEvent: (event, workspaceId) => this.sendEvent(event, workspaceId),
    setInitialAutomationMetadata: (workspaceRootPath, sessionId, metadata) =>
      this.automationSystems.get(workspaceRootPath)?.setInitialSessionMetadata(sessionId, metadata),
  })
  private persistence = new SessionPersistence({
    getSession: id => this.sessions.get(id),
    setSession: (id, managed) => this.sessions.set(id, managed),
    deleteSession: id => { this.sessions.delete(id) },
    hasActiveOperations: id => this.agentLease.hasActiveOperations(id),
    hasExecuteGrant: (workspace, session) => this.permissionModePreferences.hasExecuteGrant(workspace, session),
    onQueuedRecovery: sessionId => this.processNextQueuedMessage(sessionId),
    prepareBootServices: async (skipFree) => {
      try {
        await this.reinitializeAuth()
      } catch (error) {
        // Credential decryption failures (e.g. Windows MachineGuid unavailable) must not
        // prevent reading local conversation history; auth health is surfaced separately.
        getSessionLog().error('Failed to initialize auth during startup (continuing session discovery):', error)
      }
      // Eagerly activate ConfigWatcher + AutomationSystem for every workspace so
      // the scheduler and event handlers start at boot — not lazily on first
      // client connect. This is critical for headless servers where no UI may
      // ever connect, yet scheduled/event-driven automations must still fire.
      const workspaces = listSessionWorkspaces()
      for (const workspace of workspaces) {
        if (skipFree && isFreeConversationWorkspaceId(workspace.id)) continue
        try {
          await this.projectLifecycle.withProjectLifecycleLock(workspace.id, async () => {
            const current = resolveRuntimeWorkspaceById(workspace.id)
            if (current) this.setupConfigWatcher(current.rootPath, current.id)
          })
        } catch (error) {
          if (error instanceof ProjectLifecycleTransitionError) continue
          getSessionLog().error(`Failed to initialize runtime services for Project ${workspace.id} (continuing):`, error)
        }
      }
      getSessionLog().info('Initialized workspace runtime services', { workspaceCount: workspaces.length })
    },
    setInitialAutomationMetadata: (workspaceRootPath, sessionId, metadata) =>
      this.automationSystems.get(workspaceRootPath)?.setInitialSessionMetadata(sessionId, metadata),
    onWorkspaceSessionsReady: workspaceId => this.broadcaster.broadcastSessionsIndexReady(workspaceId),
    onInitReady: () => {
      this.broadcaster.broadcastSessionsIndexReady()
      this.emitUnreadSummaryChanged()
    },
  })
  // Config watchers for live updates (sources, etc.) - one per workspace
  private configWatchers: Map<string, ConfigWatcher> = new Map()
  // Automation systems for workspace event automations - one per workspace (includes scheduler, diffing, and handlers)
  private automationSystems: Map<string, AutomationSystem> = new Map()
  private projectLifecycle = new ProjectLifecycleCoordinator({
    getStoredWorkspace: id => loadStoredConfig()?.workspaces.find(workspace => workspace.id === id),
    resolveWorkspace: id => resolveRuntimeWorkspaceById(id),
    sessions: () => this.sessions,
    isShuttingDown: () => this.shuttingDown,
    drainSession: (managed, reason) => this.withAgentRuntimeLock(managed, async () => {
      if (reason) await this.disposeManagedAgentRuntime(managed, reason)
    }, true),
    getActiveSessionCount: id => this.getActiveSessionCount(id),
    setupConfigWatcher: (root, id) => this.setupConfigWatcher(root, id),
    removeWorkspaceLocked: claim => this.removeWorkspaceLocked(claim),
    rebindWorkspaceRootLocked: claim => this.rebindWorkspaceRootLocked(claim),
    enqueueInvalidationSnapshot: managed => this.persistence.enqueueInvalidationSnapshot(managed, true),
    recoverQueuedMessages: managed => this.persistence.recoverOrphanedQueuedMessages(managed),
  })
  // Pending credential request resolvers (keyed by requestId)
  private pendingCredentialResolvers: Map<string, (response: import('@craft-agent/shared/protocol').CredentialResponse) => void> = new Map()
  // Permission request metadata tracking (keyed by requestId)
  private pendingPermissionRequests: Map<string, {
    sessionId: string
    type?: 'bash' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval'
    commandHash?: string
  }> = new Map()
  private pendingUserQuestions = new Map<string, {
    sessionId: string
    request: UserQuestionRequest
    resolve: (response: UserQuestionResponse) => void
  }>()

  private userQuestionRevision = { epoch: randomUUID(), sequence: 0 }

  private advanceUserQuestionRevision() {
    this.userQuestionRevision = { ...this.userQuestionRevision, sequence: this.userQuestionRevision.sequence + 1 }
    return this.userQuestionRevision
  }

  private cancelPendingUserQuestionsForSession(sessionId: string): void {
    for (const [requestId, pending] of this.pendingUserQuestions) {
      if (pending.sessionId !== sessionId) continue
      this.respondToUserQuestion(sessionId, requestId, { answers: {}, cancelled: true })
    }
  }
  // Privileged approval binding + audit logger
  private privilegedExecutionBroker = new PrivilegedExecutionBroker(getSessionLog())
  // Session-local admin remember windows (exact command hash binding)
  private adminRememberApprovals: Map<string, {
    createdAt: number
    expiresAt: number
    sourceRequestId: string
  }> = new Map()
  // Message lazy-load dedup + startup init gate live in SessionPersistence (persistence).
  // O(1) index: taskId → sessionId for background task output lookup (avoids O(n) session scan)
  private taskOutputIndex: Map<string, string> = new Map()
  /** Serializes runtime acquisition and exclusive control-plane mutations per session. */
  // Per-session runtime mutex + shared-subprocess lease state live in AgentRuntimeLease.
  private agentLease = new AgentRuntimeLease({
    isSessionTracked: managed => !this.shuttingDown && this.sessions.get(managed.id) === managed,
    refreshSessionWorkspace: managed => this.refreshSessionWorkspace(managed),
    revalidateAgentWorkingDirectory: managed => {
      if (isFreeConversationWorkspaceId(managed.workspace.id)) return false
      const previous = managed.workingDirectory
      managed.workingDirectory = resolveWorkspaceWorkingDirectory(
        managed.workspace,
        managed.workingDirectory,
      )
      return managed.workingDirectory !== previous
    },
    disposeAgentRuntime: (managed, reason) => this.disposeManagedAgentRuntime(managed, reason),
    getOrCreateAgent: managed => this.getOrCreateAgentLocked(managed),
    onOperationsDrained: () => this.agentRuntime.scheduleIdleReclaim(),
  })
  // Pi subprocess lifecycle (create/refresh/rotate/dispose) lives in AgentRuntime.
  private agentRuntime = new AgentRuntime({
    isSessionTracked: managed => !this.shuttingDown && this.sessions.get(managed.id) === managed,
    allSessions: () => this.sessions.values(),
    hasActiveOperations: id => this.agentLease.hasActiveOperations(id),
    hasPendingInteraction: id => [...this.pendingPermissionRequests.values()].some(request => request.sessionId === id)
      || [...this.pendingUserQuestions.values()].some(request => request.sessionId === id),
    tryWithIdleRuntimeLock: (managed, work) => this.agentLease.tryWithIdleRuntimeLock(managed, work),
    flushSession: id => this.flushSession(id),
    getAutomationSystem: workspaceRootPath => this.automationSystems.get(workspaceRootPath),
    withAgentRuntimeLock: (managed, work, allowClosing) => this.withAgentRuntimeLock(managed, work, allowClosing),
    tryRefreshAgentRuntimeLocked: (managed, reason) => this.tryRefreshAgentRuntimeLocked(managed, reason),
    sendEvent: (event, workspaceId) => this.sendEvent(event, workspaceId),
    persistSession: managed => this.persistSession(managed),
    handleConversationRewind: (managed, request) => this.handleConversationRewind(managed, request),
    monotonic: () => this.monotonic(),
    getBrowserPaneManager: () => this.browserPaneManager,
    hasActiveAdminRememberApproval: (sessionId, commandHash) =>
      this.hasActiveAdminRememberApproval(sessionId, commandHash),
    privilegedExecutionBroker: this.privilegedExecutionBroker,
    pendingPermissionRequests: this.pendingPermissionRequests,
    pendingUserQuestions: this.pendingUserQuestions,
    advanceUserQuestionRevision: () => this.advanceUserQuestionRevision(),
    getAuthRequestDescription: request => this.getAuthRequestDescription(request),
    handlePlanSubmitted: (managed, planPath) => this.handlePlanSubmitted(managed, planPath),
    createSession: (workspaceId, options) => this.createSession(workspaceId, options, 'background'),
    sendMessage: (sessionId, message, attachments) =>
      this.sendMessage(sessionId, message, attachments, undefined, { externalTrigger: 'delegated' }),
    getSession: id => this.sessions.get(id),
    getSessions: workspaceId => this.getSessions(workspaceId),
    setSessionLabels: (sessionId, labels) => this.setSessionLabels(sessionId, labels),
    setSessionStatus: (sessionId, status) => this.setSessionStatus(sessionId, status),
  })
  /** Monotonic clock to ensure strictly increasing message timestamps */
  private lastTimestamp = 0

  /**
   * Optional binder installed by the messaging-gateway bootstrap. When set,
   * `executePromptAutomation` calls it after creating a session whose matcher
   * declared `telegramTopic`, so the new session is bound to a Telegram forum
   * topic in the workspace's paired supergroup. Best-effort — failures must
   * not block the session.
   */
  private automationBinder?: (input: {
    workspaceId: string
    sessionId: string
    topicName: string
  }) => Promise<void>

  /**
   * Centralized setter for session processing state.
   * Automatically notifies the power manager on transitions (true→false, false→true)
   * so callers don't need to remember to call onSessionStarted/onSessionStopped.
   */
  private setProcessing(managed: ManagedSession, processing: boolean): void {
    const was = managed.isProcessing
    managed.isProcessing = processing
    this.clearStopTimer(managed)
    if (processing) this.turnActivity.begin(managed)
    else this.turnActivity.end(managed)
    if (!was && processing) {
      getSessionRuntimeHooks().onSessionStarted()
    } else if (was && !processing) {
      getSessionRuntimeHooks().onSessionStopped()
      this.schedulePendingSourceReload(managed)
    }
  }

  /**
   * Apply a Source refresh only after the active Pi lease drains. This must not
   * be awaited from the processing-stop callback because that callback runs
   * inside the lease that reloadSessionSources() needs to acquire exclusively.
   */
  private schedulePendingSourceReload(managed: ManagedSession): void {
    if (!managed.pendingSourceReload || managed.isProcessing || managed.runtimeState) return

    managed.pendingSourceReload = false
    void this.reloadSessionSources(managed).catch(error => {
      if (this.sessions.get(managed.id) === managed && !managed.runtimeState) {
        managed.pendingSourceReload = true
      }
      getSessionLog().error(`Deferred source reload failed for session ${managed.id}:`, error)
    })
  }

  async withProjectLifecycle<T>(
    projectId: string,
    work: (workspace: Workspace) => Promise<T>,
  ): Promise<T> {
    return this.projectLifecycle.withProjectLifecycle(projectId, work)
  }

  async withProjectOperation<T>(
    projectId: string,
    work: (workspace: Workspace) => Promise<T>,
  ): Promise<T> {
    return this.projectLifecycle.withProjectOperation(projectId, work)
  }

  async withProjectExclusiveOperation<T>(
    projectId: string,
    work: (workspace: Workspace) => Promise<T>,
  ): Promise<T> {
    return this.projectLifecycle.withProjectExclusiveOperation(projectId, work)
  }

  async reconcileProjectSourceGrants(projectId: string): Promise<void> {
    let shouldReconcile = false
    try {
      await this.projectLifecycle.withProjectLifecycleLock(projectId, async () => {
        const hostWorkspace = loadStoredConfig()?.workspaces.find(candidate => candidate.id === projectId)
        if (!hostWorkspace || hostWorkspace.remoteServer) return
        for (const managed of this.sessions.values()) {
          if (managed.workspace.id === projectId) {
            managed.workspace.defaultEnabledSourceRefs = [...(hostWorkspace.defaultEnabledSourceRefs ?? [])]
          }
        }
        shouldReconcile = true
      })
    } catch (error) {
      // The owning transition is already disposing or rebuilding every runtime.
      if (error instanceof ProjectLifecycleTransitionError) return
      throw error
    }
    if (shouldReconcile) await this.reconcileProjectSourceRuntimes(projectId)
  }

  private handleTurnWatchdogTimeout(sessionId: string, generation: number, timeout: TurnWatchdogTimeout): void {
    const managed = this.sessions.get(sessionId)
    if (!managed || !managed.isProcessing || managed.processingGeneration !== generation) return

    const minutes = Math.max(1, Math.round(timeout.elapsedMs / 60000))
    const timeoutMessage: Message = {
      id: generateMessageId(),
      role: 'error',
      content: `本轮任务已超过 ${minutes} 分钟，正在停止。请稍后再试。`,
      timestamp: this.monotonic(),
      errorCode: 'turn_timeout',
      errorTitle: '任务超时',
      errorCanRetry: true,
      interruptReason: AbortReason.Timeout,
    }

    getSessionLog().warn('Turn watchdog timed out; forcing processing cleanup', {
      sessionId,
      reason: timeout.reason,
      elapsedMs: timeout.elapsedMs,
      generation,
    })

    managed.messages.push(timeoutMessage)
    managed.turnInterruptReason = AbortReason.Timeout
    this.turnActivity.apply(managed, { type: 'stop_requested' })
    managed.agent?.forceAbort(AbortReason.Timeout)
    this.stopBrowserSteps(managed)
    managed.drainingStop = true
    this.ensureStopDrainWaiter(managed, generation)
    this.sendEvent({
      type: 'error',
      sessionId,
      error: timeoutMessage.content,
      timestamp: timeoutMessage.timestamp,
    }, managed.workspace.id)
    void this.onProcessingStopped(sessionId, 'timeout', generation).catch(error => {
      getSessionLog().error('Failed to stop processing after turn timeout:', error)
    })
  }

  /** Wait until initialize() has completed (sessions loaded from disk).
   *  Resolves immediately if already initialized. */
  waitForInit(scopeWorkspaceId?: string | null): Promise<void> {
    // ADR 0013: a scoped waiter only needs its own workspace's sessions indexed.
    return this.persistence.waitForInit(scopeWorkspaceId)
  }

  /**
   * Install the automation→topic binder. Wired by the messaging-gateway
   * bootstrap so SessionManager doesn't need to import the messaging
   * package (avoids a package-level circular dependency).
   */
  setAutomationBinder(
    fn: (input: { workspaceId: string; sessionId: string; topicName: string }) => Promise<void>,
  ): void {
    this.automationBinder = fn
  }

  private browserPaneManager: IBrowserPaneManager | null = null
  /** Each take over or return stores a new object, so a waiting return can tell it was superseded. */
  private browserTakeoverTurns = new Map<string, {
    generation: number
    interrupted: boolean
    cancelled: boolean
    /** Control was returned, but the continuation has not started yet. */
    returning: boolean
  }>()

  setEventSink(sink: EventSink): void {
    this.broadcaster.setEventSink(sink)
  }

  setBrowserPaneManager(bpm: IBrowserPaneManager): void {
    this.browserPaneManager = bpm
    bpm.setHumanTakeoverHandler((sessionId, active, options) => this.handleBrowserHumanTakeover(sessionId, active, options))
    bpm.setUploadDirsResolver((sessionId) => {
      const managed = this.sessions.get(sessionId)
      if (!managed || managed.permissionMode === 'safe') return []
      return getWorkspaceAllowedDirs(managed.workspace.id)
    })
    bpm.setSessionPathResolver((sessionId) => this.getSessionPath(sessionId))
  }

  private async handleBrowserHumanTakeover(sessionId: string, active: boolean, options?: HumanTakeoverChangeOptions): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) return
    const i18n = setupI18n()
    const notify = (key: string, level: 'info' | 'warning'): void => {
      this.sendEvent({ type: 'info', sessionId, message: i18n.t(key), level }, managed.workspace.id)
    }
    const takeover = this.browserTakeoverTurns.get(sessionId)

    if (active) {
      const sameTurn = takeover?.generation === managed.processingGeneration
      // A record left by an earlier turn does not cover this one: separate windows cannot give control back.
      if (sameTurn && !takeover.returning) return
      if (sameTurn) {
        // Taken back before the return took effect: the same turn is still owed one continuation.
        this.browserTakeoverTurns.set(sessionId, { ...takeover, returning: false })
      } else {
        // A turn the user already stopped is not interrupted by the takeover and must stay stopped.
        const interrupted = managed.isProcessing && !managed.stopRequested && !managed.drainingStop
        this.browserTakeoverTurns.set(sessionId, {
          generation: managed.processingGeneration,
          interrupted,
          cancelled: false,
          returning: false,
        })
        if (interrupted) {
          managed.agent?.interruptForHandoff(AbortReason.AuthRequest)
        }
      }
      notify(options?.awaitingUser ? 'browser.awaitingUser' : 'browser.humanTakeoverActive', 'info')
      return
    }

    if (!takeover) return
    if (options?.resume === false) {
      this.browserTakeoverTurns.delete(sessionId)
      if (takeover.interrupted && !takeover.cancelled) notify('browser.returnPageClosed', 'warning')
      return
    }
    if (takeover.returning) return
    if (!takeover.interrupted || takeover.cancelled) {
      this.browserTakeoverTurns.delete(sessionId)
      return
    }

    // Keep the record until the continuation starts: a new message, Stop, another
    // takeover or a closed page must still be able to withdraw this return.
    const pending = { ...takeover, returning: true }
    this.browserTakeoverTurns.set(sessionId, pending)
    const isPending = () => this.sessions.get(sessionId) === managed
      && this.browserTakeoverTurns.get(sessionId) === pending
      && !pending.cancelled
    let started = false
    // Stays on until the continuation starts, so closing the page is reported the whole time.
    this.browserPaneManager?.setTakeoverReturnPending(sessionId, true)
    try {
      if (managed.isProcessing && managed.processingGeneration === pending.generation) {
        // Pi may need 10+ seconds to stop a running command, and the turn only ends once
        // Host cleanup finishes after that. waitForNativeTurn() alone resolves too early.
        this.ensureStopDrainWaiter(managed, pending.generation)
        notify('browser.returnPending', 'info')
        await this.waitForStopDrain(managed)
      }
      // A queued message, a stop or a newer turn already decides what this conversation does next.
      const newerTurnRunning = managed.isProcessing && managed.processingGeneration !== pending.generation
      if (!isPending() || managed.stopRequested || managed.messageQueue.length > 0 || newerTurnRunning
        || this.shuttingDown || managed.runtimeState === 'deleting') return
      if (managed.isProcessing || managed.processingGeneration !== pending.generation) {
        throw new Error('The interrupted turn is no longer the latest one')
      }
      await this.sendMessage(
        sessionId,
        i18n.t('browser.continueAfterTakeover'),
        [],
        [],
        {
          hideUserMessage: true,
          oneTimeContext: i18n.t('browser.takeoverSafetyContext'),
        },
        undefined,
        () => {
          // Runs in the same tick that starts the turn, so nothing can withdraw the return after this
          // check. It cannot be queued behind another turn: a user send admitted first has already
          // withdrawn it above, and nothing else sends hidden messages.
          if (!isPending()) throw new Error('Browser return was withdrawn')
          started = true
          this.browserTakeoverTurns.delete(sessionId)
          this.browserPaneManager?.setTakeoverReturnPending(sessionId, false)
        },
      )
    } catch (error) {
      if (started) throw error
      if (!isPending()) return
      getSessionLog().error(`Could not continue session ${sessionId} after browser takeover:`, error)
      notify('browser.returnFailed', 'warning')
    } finally {
      // A newer takeover or return owns the state once it has replaced this record.
      if (this.browserTakeoverTurns.get(sessionId) === pending) {
        this.browserTakeoverTurns.delete(sessionId)
        this.browserPaneManager?.setTakeoverReturnPending(sessionId, false)
      }
    }
  }

  /** The user chose another next step, so returning browser control must not continue the old turn. */
  private cancelBrowserContinuation(sessionId: string): void {
    const takeover = this.browserTakeoverTurns.get(sessionId)
    if (!takeover) return
    takeover.cancelled = true
    if (takeover.returning) this.browserPaneManager?.setTakeoverReturnPending(sessionId, false)
  }

  /** Returns a strictly increasing timestamp (ms). When Date.now() collides with
   *  the previous value, increments by 1 to preserve event ordering. */
  private monotonic(): number {
    const now = Date.now()
    this.lastTimestamp = now > this.lastTimestamp ? now : this.lastTimestamp + 1
    return this.lastTimestamp
  }

  private getAdminRememberKey(sessionId: string, commandHash: string): string {
    return `${sessionId}:${commandHash}`
  }

  private hasActiveAdminRememberApproval(sessionId: string, commandHash: string): boolean {
    const key = this.getAdminRememberKey(sessionId, commandHash)
    const entry = this.adminRememberApprovals.get(key)
    if (!entry) {
      return false
    }

    if (Date.now() > entry.expiresAt) {
      this.adminRememberApprovals.delete(key)
      this.privilegedExecutionBroker.auditEvent('privileged_remember_window_expired', {
        sessionId,
        commandHash,
        sourceRequestId: entry.sourceRequestId,
        expiresAt: entry.expiresAt,
      })
      return false
    }

    return true
  }

  private storeAdminRememberApproval(sessionId: string, commandHash: string, sourceRequestId: string, rememberForMinutes: number): void {
    const boundedMinutes = Math.min(Math.max(Math.floor(rememberForMinutes), 1), MAX_ADMIN_REMEMBER_MINUTES)
    const now = Date.now()
    const expiresAt = now + boundedMinutes * 60 * 1000

    this.adminRememberApprovals.set(this.getAdminRememberKey(sessionId, commandHash), {
      createdAt: now,
      expiresAt,
      sourceRequestId,
    })

    this.privilegedExecutionBroker.auditEvent('privileged_remember_window_stored', {
      sessionId,
      commandHash,
      sourceRequestId,
      rememberForMinutes: boundedMinutes,
      createdAt: now,
      expiresAt,
    })
  }

  private clearAdminRememberApprovalsForSession(sessionId: string): void {
    const prefix = `${sessionId}:`
    for (const key of this.adminRememberApprovals.keys()) {
      if (key.startsWith(prefix)) {
        this.adminRememberApprovals.delete(key)
      }
    }
  }

  private clearPendingPermissionRequestsForSession(sessionId: string): void {
    for (const [requestId, metadata] of this.pendingPermissionRequests.entries()) {
      if (metadata.sessionId === sessionId) {
        this.pendingPermissionRequests.delete(requestId)
      }
    }
  }

  /**
   * Apply external session header metadata to in-memory state and emit UI events.
   * Returns true if any in-memory metadata field changed.
   */
  private applyExternalSessionMetadata(managed: ManagedSession, header: SessionHeader): boolean {
    const sessionId = managed.id
    let changed = false

    // Labels
    const oldLabels = JSON.stringify(managed.labels ?? [])
    const newLabels = JSON.stringify(header.labels ?? [])
    if (oldLabels !== newLabels) {
      managed.labels = header.labels
      this.sendEvent({ type: 'labels_changed', sessionId, labels: header.labels ?? [] }, managed.workspace.id)
      changed = true
    }

    // Flagged
    if ((managed.isFlagged ?? false) !== (header.isFlagged ?? false)) {
      managed.isFlagged = header.isFlagged ?? false
      this.sendEvent(
        { type: header.isFlagged ? 'session_flagged' : 'session_unflagged', sessionId },
        managed.workspace.id
      )
      changed = true
    }

    // Pinned navigation state is independent from automation-facing flags.
    if ((managed.isPinned ?? false) !== (header.isPinned ?? false)) {
      managed.isPinned = header.isPinned ?? false
      this.sendEvent(
        { type: header.isPinned ? 'session_pinned' : 'session_unpinned', sessionId },
        managed.workspace.id
      )
      changed = true
    }

    // Session status
    if (managed.sessionStatus !== header.sessionStatus) {
      managed.sessionStatus = header.sessionStatus
      this.sendEvent({ type: 'session_status_changed', sessionId, sessionStatus: header.sessionStatus ?? '' }, managed.workspace.id)
      changed = true
    }

    // Name
    if (managed.name !== header.name) {
      managed.name = header.name
      this.sendEvent({ type: 'name_changed', sessionId, name: header.name }, managed.workspace.id)
      changed = true
    }

    if (changed) {
      getSessionLog().info(`External metadata change detected for session ${sessionId}`)

      // Prevent stale pending writes from reverting externally-updated metadata.
      sessionPersistenceQueue.cancel(sessionId)
      this.persistSession(managed)
    }

    return changed
  }

  /**
   * Set up ConfigWatcher for a workspace to broadcast live updates
   * (sources added/removed, guide.md changes, etc.)
   * Called eagerly at boot for all workspaces (automations/scheduler) and
   * on client connect (GET_WORKSPACE / SWITCH_WORKSPACE).
   * Idempotent — returns immediately if already watching.
   * workspaceId must be the global config ID (what the renderer knows).
   */
  setupConfigWatcher(workspaceRootPath: string, workspaceId: string): void {
    if (this.shuttingDown) return
    // Project roots are user-owned locators. Runtime observers must never recreate
    // a missing or invalid Project before the user explicitly relinks it.
    const registeredWorkspace = resolveRuntimeWorkspaceById(workspaceId)
      ?? getWorkspaces().find(candidate => candidate.id === workspaceId)
    if (
      !isFreeConversationWorkspaceId(workspaceId)
      && (
        !registeredWorkspace
        || registeredWorkspace.remoteServer
        || !isWorkspaceRootAvailable(registeredWorkspace)
      )
    ) {
      getSessionLog().warn(`Skipping runtime services for unavailable workspace: ${workspaceId} (${workspaceRootPath})`)
      return
    }

    // Check if already watching this workspace
    if (this.configWatchers.has(workspaceRootPath)) {
      return // Already watching this workspace
    }

    getSessionLog().debug(`Setting up ConfigWatcher for workspace: ${workspaceId} (${workspaceRootPath})`)
    const resourceProjectRoot = isFreeConversationWorkspaceId(workspaceId)
      ? undefined
      : workspaceRootPath

    const callbacks: ConfigWatcherCallbacks = {
      onSourcesListChange: async () => {
        const sources = loadWorkspaceSources(resourceProjectRoot, workspaceId)
        getSessionLog().info(`Sources list changed in ${workspaceRootPath} (${sources.length} sources)`)
        this.broadcastSourcesChanged(workspaceId, sources)
        await this.reloadSourcesForWorkspace(workspaceRootPath)
      },
      onSourceChange: async (slug: string, source: LoadedSource | null) => {
        getSessionLog().info(`Source '${slug}' changed:`, source ? 'updated' : 'deleted')
        const sources = loadWorkspaceSources(resourceProjectRoot, workspaceId)
        this.broadcastSourcesChanged(workspaceId, sources)
        await this.reloadSourcesForWorkspace(workspaceRootPath)
      },
      onSourceGuideChange: (sourceSlug: string) => {
        getSessionLog().info(`Source guide changed: ${sourceSlug}`)
        // Broadcast the updated sources list so sidebar picks up guide changes
        // Note: Guide changes don't require session source reload (no server changes)
        const sources = loadWorkspaceSources(resourceProjectRoot, workspaceId)
        this.broadcastSourcesChanged(workspaceId, sources)
      },
      onStatusConfigChange: () => {
        getSessionLog().info(`Status config changed in ${workspaceId}`)
        this.broadcastStatusesChanged(workspaceId)
      },
      onStatusIconChange: (_workspaceId: string, iconFilename: string) => {
        getSessionLog().info(`Status icon changed: ${iconFilename} in ${workspaceId}`)
        this.broadcastStatusesChanged(workspaceId)
      },
      onLabelConfigChange: () => {
        getSessionLog().info(`Label config changed in ${workspaceId}`)
        this.broadcastLabelsChanged(workspaceId)
        // Emit LabelConfigChange event via AutomationSystem
        const automationSystem = this.automationSystems.get(workspaceRootPath)
        if (automationSystem) {
          automationSystem.emitLabelConfigChange().catch((error) => {
            getSessionLog().error(`[Automations] Failed to emit LabelConfigChange:`, error)
          })
        }
      },
      onAutomationsConfigChange: () => {
        getSessionLog().info(`Automations config changed in ${workspaceId}`)
        // Reload automations config via AutomationSystem
        const automationSystem = this.automationSystems.get(workspaceRootPath)
        if (automationSystem) {
          const result = automationSystem.reloadConfig()
          if (result.errors.length === 0) {
            getSessionLog().info(`Reloaded ${result.automationCount} automations for workspace ${workspaceId}`)
          } else {
            getSessionLog().error(`Failed to reload automations for workspace ${workspaceId}:`, result.errors)
          }
        }
        // Notify renderer to re-read automations.json
        this.broadcastAutomationsChanged(workspaceId)
      },
      onLlmConnectionsChange: () => {
        getSessionLog().info(`LLM connections changed in ${workspaceId}`)
        this.broadcastLlmConnectionsChanged()
      },
      onAppThemeChange: (theme) => {
        getSessionLog().info(`App theme changed`)
        this.broadcastAppThemeChanged(theme)
      },
      onDefaultPermissionsChange: () => {
        getSessionLog().info('Default permissions changed')
        this.broadcastDefaultPermissionsChanged()
      },
      onSkillsChange: () => {
        getSessionLog().info(`Skills changed in ${workspaceRootPath}`)
        this.broadcastSkillsChanged(workspaceId)
      },

      // Session metadata changes (edits to session.jsonl headers).
      // Detects changes from both internal writes (self) and external sources
      // (other instances, scripts, manual edits).
      onSessionMetadataChange: (sessionId, header) => {
        void this.withSessionOperation(sessionId, undefined, async managed => {
          // Check if this is our own write echoing back via fs.watch().
          // Self-writes don't need in-memory sync (already up to date), but
          // still need to notify the automation system for event matching.
          const incomingSignature = getHeaderMetadataSignature(header)
          const lastWrittenSignature = sessionPersistenceQueue.getLastWrittenSignature(sessionId)
          const isSelfWrite = !!(lastWrittenSignature && incomingSignature === lastWrittenSignature)

          // For external writes: sync in-memory state + emit UI events.
          // Skip for self-writes to avoid feedback loops (especially on Windows
          // where fs.watch fires aggressively: unlink + rename = 2+ events).
          if (!isSelfWrite) {
            // Defer external metadata application when:
            // 1. Session is actively processing (agent running), OR
            // 2. Session was just written programmatically (set_session_status/labels tool)
            //    — fs.watch fires during atomic write (unlink+rename) and can read stale data
            const hasWriteGuard = managed._metadataWriteGuardUntil && Date.now() < managed._metadataWriteGuardUntil
            if (managed.isProcessing || hasWriteGuard) {
              managed.pendingExternalMetadata = header
              if (hasWriteGuard) {
                getSessionLog().info(`Deferred external metadata update for session ${sessionId} (recent programmatic write)`)
              } else {
                getSessionLog().info(`Deferred external metadata update for session ${sessionId} (processing active)`)
              }
            } else {
              this.applyExternalSessionMetadata(managed, header)
            }
          }

          // Always notify automation system — it does its own diffing and needs
          // to see both self-writes and external changes for event matching.
          const automationSystem = this.automationSystems.get(managed.workspace.rootPath)
          if (automationSystem) {
            automationSystem.updateSessionMetadata(sessionId, {
              permissionMode: header.permissionMode,
              labels: header.labels,
              isFlagged: header.isFlagged,
              sessionStatus: header.sessionStatus,
              sessionName: header.name,
            }).catch((error) => {
              getSessionLog().error(`[Automations] Failed to update session metadata:`, error)
            })
          }
        }).catch(error => {
          getSessionLog().warn(`Stopping stale ConfigWatcher for ${workspaceId}: ${error instanceof Error ? error.message : error}`)
          this.configWatchers.get(workspaceRootPath)?.stop()
          this.configWatchers.delete(workspaceRootPath)
        })
      },
    }

    const watcher = new ConfigWatcher(workspaceRootPath, callbacks)
    watcher.start()
    this.configWatchers.set(workspaceRootPath, watcher)

    if (registeredWorkspace?.automationsEnabled) {
      this.setupAutomationSystem(workspaceRootPath, workspaceId)
    }
  }

  private readonly validationAutomations = new Map<string, ValidationAutomations>()

  beginValidationAutomations(workspaceId: string) {
    if (this.validationAutomations.has(workspaceId)) throw new Error('Workspace validation already in progress')
    const run = new ValidationAutomations(id => this.deleteSession(id))
    this.validationAutomations.set(workspaceId, run)
    return run
  }

  endValidationAutomations(workspaceId: string) {
    this.validationAutomations.delete(workspaceId)
  }

  private setupAutomationSystem(workspaceRootPath: string, workspaceId: string): void {
    if (this.shuttingDown) return
    if (this.automationSystems.has(workspaceRootPath)) return

    const executeBatch = async (prompts: PendingPrompt[], validation?: ValidationAutomations) => {
      const settled = await Promise.allSettled(
        prompts.map((pending) =>
          this.executePromptAutomation({
            workspaceId,
            workspaceRootPath,
            prompt: pending.prompt,
            sessionId: pending.sessionId,
            labels: pending.labels,
            permissionMode: pending.permissionMode,
            mentions: pending.mentions,
            llmConnection: pending.llmConnection,
            model: pending.model,
            thinkingLevel: pending.thinkingLevel,
            automationName: pending.automationName,
            telegramTopic: pending.telegramTopic,
          }, validation?.onCreated(pending.matcherId))
        )
      )

      for (const [idx, result] of settled.entries()) {
        const pending = prompts[idx]
        if (!pending.matcherId) continue

        const entry = createPromptHistoryEntry({
          matcherId: pending.matcherId,
          ok: result.status === 'fulfilled',
          sessionId: result.status === 'fulfilled' ? result.value.sessionId : undefined,
          prompt: pending.prompt,
          error: result.status === 'rejected' ? String(result.reason) : undefined,
        })

        try {
          await appendAutomationHistoryEntry(workspaceRootPath, entry)
        } catch (error) {
          getSessionLog().warn('[Automations] Failed to write history:', error)
        }

        if (result.status === 'rejected') {
          getSessionLog().error(`[Automations] Failed to execute prompt action ${idx + 1}:`, result.reason)
        } else {
          getSessionLog().info(`[Automations] Executed prompt action in session ${result.value.sessionId}`)
        }
      }
    }

    const automationSystem = new AutomationSystem({
      workspaceRootPath,
      workspaceId,
      enableScheduler: true,
      onPromptsReady: async (prompts) => {
        const run = this.validationAutomations.get(workspaceId)
        if (!run) return executeBatch(prompts)

        // Do not wait for or cancel unrelated prompts matched by the same event.
        const owned = prompts.filter(prompt => run.owns(prompt.matcherId))
        const other = prompts.filter(prompt => !run.owns(prompt.matcherId))
        await Promise.all([
          owned.length && run.track(() => executeBatch(owned, run)),
          other.length && executeBatch(other),
        ])
      },
      onError: (event, error) => {
        getSessionLog().error(`Automation failed for ${event}:`, error.message)
      },
    })
    this.automationSystems.set(workspaceRootPath, automationSystem)
    getSessionLog().debug(`Initialized AutomationSystem for workspace ${workspaceId}`)
  }

  /**
   * Manually notify the ConfigWatcher of a file change.
   * Workaround for Bun's fs.watch not detecting atomic renames (Linux; macOS on Bun 1.3.14).
   */
  notifyConfigFileChange(workspaceRootPath: string, relativePath: string): void {
    const watcher = this.configWatchers.get(workspaceRootPath)
    watcher?.notifyFileChange(relativePath)
  }

  /** Reload sources for all sessions, deferring active Pi turns until they settle. */
  private async reloadSourcesForWorkspace(workspaceRootPath: string): Promise<void> {
    for (const [_, managed] of this.sessions) {
      if (managed.workspace.rootPath === workspaceRootPath) {
        if (managed.isProcessing) {
          managed.pendingSourceReload = true
          getSessionLog().info(`Deferring source reload for session ${managed.id} until processing stops`)
          continue
        }
        managed.pendingSourceReload = false
        await this.reloadSessionSources(managed)
      }
    }
  }

  private broadcastSourcesChanged(workspaceId: string, sources: LoadedSource[]): void {
    this.broadcaster.broadcastSourcesChanged(workspaceId, sources)
  }

  private broadcastStatusesChanged(workspaceId: string): void {
    this.broadcaster.broadcastStatusesChanged(workspaceId)
  }

  private broadcastLabelsChanged(workspaceId: string): void {
    this.broadcaster.broadcastLabelsChanged(workspaceId)
  }

  private broadcastAutomationsChanged(workspaceId: string): void {
    this.broadcaster.broadcastAutomationsChanged(workspaceId)
  }

  private broadcastAppThemeChanged(theme: import('@craft-agent/shared/config').ThemeOverrides | null): void {
    this.broadcaster.broadcastAppThemeChanged(theme)
  }

  private broadcastLlmConnectionsChanged(): void {
    this.broadcaster.broadcastLlmConnectionsChanged()
  }

  private broadcastSkillsChanged(workspaceId: string): void {
    this.broadcaster.broadcastSkillsChanged(workspaceId)
  }

  private broadcastDefaultPermissionsChanged(): void {
    this.broadcaster.broadcastDefaultPermissionsChanged()
  }

  /**
   * Reload sources for a session with an active agent.
   * Called by ConfigWatcher when source files change on disk.
   * If agent is null (session hasn't sent any messages), skip - fresh build happens on next message.
   */
  private async reloadSessionSources(managed: ManagedSession): Promise<void> {
    await this.withAgentRuntimeLock(managed, async () => {
      const agent = managed.agent
      if (!agent) return  // No agent = nothing to update (fresh build on next message)

      const workspaceRootPath = managed.workspace.rootPath
      const projectRoot = getResourceProjectRoot(managed.workspace)
      getSessionLog().info(`Reloading sources for session ${managed.id}`)

      // Reload all sources from disk (craft-agents-docs is always available as MCP server)
      const allSources = loadAllSources(projectRoot, managed.workspace.id)
      agent.setAllSources(allSources)

      // Rebuild MCP and API servers for session's enabled sources
      const enabledSlugs = managed.enabledSourceSlugs || []
      const enabledSources = allSources.filter(s =>
        enabledSlugs.includes(s.config.slug) && isSourceUsable(s)
      )
      // Pass session path so large API responses can be saved to session folder
      const sessionPath = getSessionStoragePath(workspaceRootPath, managed.id)
      const { mcpServers, apiServers, resolvedSources } = await buildServersFromSources(
        enabledSources,
        sessionPath,
        managed.tokenRefreshManager,
        agent.getSummarizeCallback(),
        managed.workspace,
      )
      const intendedSlugs = resolvedSources.map(s => s.config.slug)

      // Update source runtime config/credentials for backends that need it
      await agent.applyBridgeUpdates({ sessionPath, enabledSources: resolvedSources, mcpServers, sessionId: managed.id, workspaceRootPath, context: 'source reload' })
      await agent.setSourceServers(mcpServers, apiServers, intendedSlugs)

      getSessionLog().info(`Sources reloaded for session ${managed.id}: ${Object.keys(mcpServers).length} MCP, ${Object.keys(apiServers).length} API`)
    })
  }

  /**
   * Reinitialize authentication environment variables.
   * Call this after onboarding or settings changes to pick up new credentials.
   *
   * SECURITY NOTE: These env vars are propagated to the SDK subprocess via options.ts.
   * Bun's automatic .env loading is disabled in the subprocess (--env-file=/dev/null)
   * to prevent a user's project .env from injecting ANTHROPIC_API_KEY and overriding
   * OAuth auth — Claude Code prioritizes API key over OAuth token when both are set.
   * See: https://github.com/lukilabs/craft-agents-oss/issues/39
   */
  /**
   * Reinitialize authentication environment variables.
   * (Delegates to AuthFlow.)
   *
   * @param connectionSlug - Optional connection slug to use (overrides default)
   */
  async reinitializeAuth(connectionSlug?: string): Promise<void> {
    await this.authFlow.reinitializeAuth(connectionSlug)
  }

  /** Boot the session subsystem: migrations, auth env, watchers, disk load, gate. (Delegates to SessionPersistence.) */
  async initialize(): Promise<void> {
    await this.persistence.initialize()
  }

  // Suppress fs.watch metadata-revert events for the window in which our own
  // atomic write completes. See onSessionMetadataChange.
  private setMetadataWriteGuard(managed: ManagedSession): void {
    const guardUntil = Date.now() + METADATA_WRITE_GUARD_MS
    const workspaceRootPath = managed.workspace.rootPath
    managed._metadataWriteGuardUntil = guardUntil

    const timer = setTimeout(() => {
      void this.withSessionOperation(managed.id, undefined, async current => {
        if (
          current !== managed
          || current.workspace.rootPath !== workspaceRootPath
          || current._metadataWriteGuardUntil !== guardUntil
        ) return

        current._metadataWriteGuardUntil = undefined
        if (!current.pendingExternalMetadata) return

        // The deferred watcher payload may be an atomic-write echo. Re-read the
        // final file instead of applying that possibly stale snapshot.
        const header = readSessionHeader(getSessionFilePath(current.workspace.rootPath, current.id))
        current.pendingExternalMetadata = undefined
        if (!header) {
          getSessionLog().warn(`Could not reconcile deferred metadata for session ${current.id}`)
          return
        }

        if (current.isProcessing) {
          current.pendingExternalMetadata = header
          return
        }

        getSessionLog().info(`Reconciling deferred metadata for idle session ${current.id}`)
        this.applyExternalSessionMetadata(current, header)
      }).catch(error => {
        getSessionLog().warn(`Stopping stale ConfigWatcher for ${managed.workspace.id}: ${error instanceof Error ? error.message : error}`)
        this.configWatchers.get(workspaceRootPath)?.stop()
        this.configWatchers.delete(workspaceRootPath)
      })
    }, METADATA_WRITE_GUARD_MS)
    timer.unref()
  }

  /**
   * Persist a session to disk (async, with debouncing in the persistence queue).
   * (Delegates to SessionPersistence.)
   */
  private persistSession(managed: ManagedSession): void {
    this.persistence.persistSession(managed)
  }

  // Flush a specific session immediately (call on session close/switch). (Delegates to SessionPersistence.)
  async flushSession(sessionId: string): Promise<void> {
    await this.persistence.flushSession(sessionId)
  }

  // Flush all pending sessions (call on app quit). (Delegates to SessionPersistence.)
  async flushAllSessions(): Promise<void> {
    await this.persistence.flushAllSessions()
  }

  private accumulateTurnUsage(managed: ManagedSession, usage?: TurnUsage, timestamp = Date.now()): void {
    if (!usage) return
    managed.tokenUsage ??= {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      contextTokens: 0,
      costUsd: 0,
    }
    managed.tokenUsage.inputTokens += usage.inputTokens
    managed.tokenUsage.outputTokens += usage.outputTokens
    managed.tokenUsage.totalTokens = managed.tokenUsage.inputTokens + managed.tokenUsage.outputTokens
    managed.tokenUsage.costUsd += usage.costUsd ?? 0
    managed.tokenUsage.cacheReadTokens = (managed.tokenUsage.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0)
    managed.tokenUsage.cacheCreationTokens = (managed.tokenUsage.cacheCreationTokens ?? 0) + (usage.cacheCreationTokens ?? 0)
    const date = localDateKey(timestamp)
    const dailyUsage = managed.tokenUsage.byDay?.[date] ?? {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    }
    dailyUsage.inputTokens += usage.inputTokens
    dailyUsage.outputTokens += usage.outputTokens
    dailyUsage.totalTokens = dailyUsage.inputTokens + dailyUsage.outputTokens
    managed.tokenUsage.byDay ??= {}
    managed.tokenUsage.byDay[date] = dailyUsage
    if (usage.contextTokens !== undefined) managed.tokenUsage.contextTokens = usage.contextTokens
    if (usage.contextWindow) managed.tokenUsage.contextWindow = usage.contextWindow
  }

  private attachTurnMetrics(managed: ManagedSession, message: Message, usage?: TurnUsage): TurnMetrics {
    const modelCalls = managed.turnAgent?.getCurrentTurnModelCalls?.()
    const metrics: TurnMetrics = {
      durationMs: Math.max(0, Date.now() - (managed.turnStartedAt ?? message.timestamp)),
      ...(usage && { usage }),
      ...(modelCalls?.length ? { modelCalls } : {}),
    }
    message.turnMetrics = metrics
    managed.pendingTurnMetrics ??= new Map()
    managed.pendingTurnMetrics.set(message.id, metrics)
    return metrics
  }

  /** Keep the measurements and stop reason of a turn that settled without a final reply. */
  private recordUnfinishedTurn(managed: ManagedSession): void {
    const startedAt = managed.turnStartedAt
    if (startedAt === undefined) return
    const messages = managed.messages.filter(message =>
      message.timestamp >= startedAt && message.role !== 'user' && message.role !== 'status')
    const last = messages.at(-1)
    if (!last) return
    // Sending a queued message now stops the turn without a notice of its own.
    if (managed.turnInterruptReason && !messages.some(message => message.interruptReason)) {
      last.interruptReason = managed.turnInterruptReason
    }
    if (messages.some(message => message.turnMetrics)) return
    const target = messages.findLast(message => message.role === 'error' || message.interruptReason) ?? last
    this.attachTurnMetrics(managed, target, managed.turnAgent?.getCurrentTurnUsage?.())
  }

  private async handlePlanSubmitted(managed: ManagedSession, planPath: string): Promise<void> {
    const generation = managed.processingGeneration
    getSessionLog().info(`Plan submitted for session ${managed.id}:`, planPath)
    try {
      planPath = resolveContainedFile(planPath, getSessionPlansPath(managed.workspace.rootPath, managed.id))
      const planContent = await readFile(planPath, 'utf-8')
      if (managed.processingGeneration !== generation) return

      const submitPlanMsg = managed.messages.find(
        m => m.toolName?.includes('SubmitPlan') && m.toolStatus === 'executing'
      )
      if (submitPlanMsg) {
        submitPlanMsg.toolStatus = 'completed'
        submitPlanMsg.content = 'Plan submitted for review'
        submitPlanMsg.toolResult = 'Plan submitted for review'
      }

      const planMessage: Message = {
        id: `plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        role: 'plan' as const,
        content: planContent,
        timestamp: this.monotonic(),
        planPath,
      }

      managed.messages.push(planMessage)
      managed.lastMessageRole = 'plan'
      const turnUsage = managed.agent?.getCurrentTurnUsage()
      this.accumulateTurnUsage(managed, turnUsage, planMessage.timestamp)
      this.attachTurnMetrics(managed, planMessage, turnUsage)

      this.persistSession(managed)
      await this.flushSession(managed.id)
      if (managed.processingGeneration !== generation) return

      managed.awaitingPlanDecision = true
      this.sendEvent({
        type: 'plan_submitted',
        sessionId: managed.id,
        message: planMessage,
      }, managed.workspace.id)

      if (managed.isProcessing && managed.agent) {
        getSessionLog().info(`Interrupting for plan submission in session ${managed.id}`)
        managed.agent.interruptForHandoff(AbortReason.PlanSubmitted)
        // Return the tool result so Pi can settle. The chat loop owns completion.
      }
    } catch (error) {
      getSessionLog().error(`Failed to read plan file:`, error)
    }
  }

  // ============================================
  // Unified Auth Request Helpers
  // ============================================

  /**
   * Get human-readable description for auth request (delegates to AuthFlow).
   */
  private getAuthRequestDescription(request: AuthRequest): string {
    return this.authFlow.getAuthRequestDescription(request)
  }

  /**
   * Complete an auth request and send result back to agent
   * This updates the auth message status and sends a faked user message.
   * (Delegates to AuthFlow.)
   */
  async completeAuthRequest(sessionId: string, result: AuthResult): Promise<void> {
    await this.authFlow.completeAuthRequest(sessionId, result)
  }

  /**
   * Handle credential input from the UI (for non-OAuth auth)
   * Called when user submits credentials via the inline form.
   * (Delegates to AuthFlow.)
   */
  async handleCredentialInput(
    sessionId: string,
    requestId: string,
    response: import('@craft-agent/shared/protocol').CredentialResponse
  ): Promise<void> {
    await this.authFlow.handleCredentialInput(sessionId, requestId, response)
  }

  getWorkspaces(): Workspace[] {
    return getWorkspaces()
  }

  getWorkspacesInfo(): WorkspaceInfo[] {
    return getWorkspaces().map(toWorkspaceInfo)
  }

  async registerProject(
    name: string,
    rootPath: string,
    remoteServer?: RemoteServerConnectionInput,
    validation?: { onNewProject: (projectId: string) => void },
  ): Promise<Workspace> {
    const rootKey = this.projectLifecycle.projectRootLifecycleKey(rootPath)
    this.projectLifecycle.assertProjectLifecycleAvailable(undefined, [rootKey])
    return this.projectLifecycle.withLifecycleLockKey(rootKey, async () => {
      this.projectLifecycle.assertProjectLifecycleAvailable(undefined, [rootKey])
      const projects = loadStoredConfig()?.workspaces ?? []
      const existing = projects.find(candidate => (
        this.projectLifecycle.projectRootLifecycleKey(candidate.rootPath) === rootKey
      ))
      if (remoteServer && existing) {
        if (existing.remoteServer) {
          throw new Error('Use remote Project reconnect instead of creating it again.')
        }
        throw new Error('An existing local Project cannot be converted into a remote Project.')
      }
      // Capture ownership before asynchronous initialization can fail. Validation
      // must never take over the Host selection or remove a pre-existing Project.
      let workspace = registerStoredLocalProject(name, rootPath)
      if (validation && !projects.some(project => project.id === workspace.id)) {
        validation.onNewProject(workspace.id)
      }
      return this.projectLifecycle.withLifecycleLockKey(`project:${workspace.id}`, async () => {
        this.projectLifecycle.assertProjectLifecycleAvailable(workspace.id, [rootKey])
        if (!workspace.remoteServer && workspace.grantedWorkingDirectoryRoots === undefined) {
          await migrateLegacyLocalProjectDirectoryIdentity(workspace.id)
          workspace = getWorkspaces().find(candidate => candidate.id === workspace.id) ?? workspace
        }
        if (remoteServer) {
          workspace.remoteServer = await updateWorkspaceRemoteServer(workspace.id, remoteServer)
        }
        await this.persistence.loadSessionsFromDisk(workspace.id)
        this.setupConfigWatcher(workspace.rootPath, workspace.id)
        if (!validation) setActiveWorkspace(workspace.id)
        return workspace
      })
    })
  }

  async activateProject(projectId: string): Promise<Workspace> {
    return this.projectLifecycle.withProjectLifecycleLock(projectId, async () => {
      const workspace = resolveRuntimeWorkspaceById(projectId)
      if (!workspace) throw new Error(`Project not found: ${projectId}`)
      this.setupConfigWatcher(workspace.rootPath, workspace.id)
      return workspace
    })
  }

  async updateRemoteProject(
    projectId: string,
    remoteServer: RemoteServerConnectionInput,
  ): Promise<void> {
    return this.projectLifecycle.withProjectLifecycleLock(
      projectId,
      () => this.updateRemoteProjectLocked(projectId, remoteServer),
    )
  }

  private async updateRemoteProjectLocked(
    projectId: string,
    remoteServer: RemoteServerConnectionInput,
  ): Promise<void> {
    const workspace = loadStoredConfig()?.workspaces.find(candidate => candidate.id === projectId)
    if (!workspace?.remoteServer) {
      throw new Error('Only an existing remote Project can be reconnected here.')
    }
    await updateWorkspaceRemoteServer(projectId, remoteServer)
  }

  async removeWorkspace(projectId: string): Promise<boolean> {
    return this.projectLifecycle.removeWorkspace(projectId)
  }

  private async removeWorkspaceLocked(claim: ProjectInvalidationClaim): Promise<boolean> {
    const { workspace, sessions } = claim
    if (sessions.some(managed => !this.projectLifecycle.ownsProjectInvalidation(claim, managed))) {
      throw new Error(`Project ${workspace.id} removal was superseded`)
    }

    if (!workspace.remoteServer && isWorkspaceRootAvailable(workspace)) {
      await Promise.all(sessions.map(async managed => {
        // Runtime drain is the write barrier. Retire any older tail, then
        // durably save the final in-memory snapshot before detaching.
        await sessionPersistenceQueue.retire(managed.id)
        this.persistence.enqueueInvalidationSnapshot(managed)
        await this.flushSession(managed.id)
      }))
      for (const managed of sessions) sessionPersistenceQueue.cancel(managed.id)
    } else {
      await Promise.all(sessions.map(managed => sessionPersistenceQueue.retire(managed.id)))
    }

    const watcher = this.configWatchers.get(workspace.rootPath)
    watcher?.stop()
    this.configWatchers.delete(workspace.rootPath)
    const automationSystem = this.automationSystems.get(workspace.rootPath)
    this.automationSystems.delete(workspace.rootPath)
    if (automationSystem) await automationSystem.dispose()

    const removed = await removeStoredWorkspace(workspace.id)
    if (!removed) throw new Error(`Project not found: ${workspace.id}`)

    for (const managed of sessions) {
      try {
        this.broadcaster.clearSessionDeltas(managed.id)
        this.browserTakeoverTurns.delete(managed.id)
        this.clearAdminRememberApprovalsForSession(managed.id)
        this.clearPendingPermissionRequestsForSession(managed.id)
        this.cancelPendingUserQuestionsForSession(managed.id)
        unregisterSessionScopedToolCallbacks(managed.id)
        this.browserPaneManager?.destroyForSession(managed.id)
      } catch (error) {
        getSessionLog().warn(`Project removed; failed to release Session ${managed.id} metadata:`, error)
      } finally {
        this.sessions.delete(managed.id)
      }
    }
    return true
  }

  async rebindWorkspaceRoot(projectId: string, currentRoot: string): Promise<Workspace> {
    return this.projectLifecycle.rebindWorkspaceRoot(projectId, currentRoot)
  }

  private async rebindWorkspaceRootLocked(claim: WorkspaceRelinkClaim): Promise<Workspace> {
    const { plan, sessions: reboundSessions } = claim
    if (reboundSessions.some(managed => !this.projectLifecycle.ownsProjectInvalidation(claim, managed))) {
      throw new Error(`Project ${plan.projectId} relink was superseded`)
    }
    const projectId = plan.projectId
    const currentRoot = plan.currentRoot
    const previousRoot = plan.previousRoot
    if (plan.workspace.grantedWorkingDirectoryRoots === undefined) {
      plan.workspace.grantedWorkingDirectoryRoots = await discoverLegacyWorkingDirectoryRoots(
        plan.workspace,
        currentRoot,
      )
    }

    const staged = new Map<string, ManagedSession>()
    const watcher = this.configWatchers.get(previousRoot)
    watcher?.stop()
    this.configWatchers.delete(previousRoot)

    const automationSystem = this.automationSystems.get(previousRoot)
    this.automationSystems.delete(previousRoot)
    if (automationSystem) await automationSystem.dispose()

    // Runtime drain is the old-root write barrier. No operation can enqueue
    // another snapshot after these tails are retired.
    await Promise.all(reboundSessions.map(managed => sessionPersistenceQueue.retire(managed.id)))

    for (const managed of reboundSessions) {
      const rebound: ManagedSession = {
        ...managed,
        workspace: plan.workspace,
        workingDirectory: rebasePathWithinProjectRoot(
          managed.workingDirectory,
          previousRoot,
          currentRoot,
        ) ?? currentRoot,
        sdkCwd: rebasePathWithinProjectRoot(managed.sdkCwd, previousRoot, currentRoot),
        branchFromSessionPath: rebasePathWithinProjectRoot(
          managed.branchFromSessionPath,
          previousRoot,
          currentRoot,
        ),
        branchFromSdkCwd: rebasePathWithinProjectRoot(
          managed.branchFromSdkCwd,
          previousRoot,
          currentRoot,
        ),
      }
      if (!managed.messagesLoaded) {
        this.persistence.hydrateMessagesFromRoot(rebound, currentRoot, false)
      }
      staged.set(managed.id, rebound)
      this.persistence.enqueuePersistStrict(rebound)
    }
    await Promise.all(reboundSessions.map(managed => this.flushSession(managed.id)))

    // Host identity moves only after every target Session snapshot is durable.
    const updated = commitWorkspaceRootRelink(plan)
    try {
      rebaseWorkspaceDefaultWorkingDirectory(plan)
    } catch (error) {
      getSessionLog().warn('Relink committed; default working directory will fall back to the Project root:', error)
    }
    for (const managed of reboundSessions) {
      const rebound = staged.get(managed.id)!
      Object.assign(managed, rebound, { workspace: updated })
      if (this.projectLifecycle.ownsProjectInvalidation(claim, managed)) {
        managed.runtimeState = undefined
      }
    }
    try {
      await this.persistence.loadSessionsFromDisk(projectId)
    } catch (error) {
      getSessionLog().error('Project relink committed, but its Session index is unavailable:', error)
    }
    try {
      this.setupConfigWatcher(currentRoot, projectId)
    } catch (error) {
      getSessionLog().error('Project relink committed, but runtime observers are unavailable:', error)
    }
    return updated
  }

  async updateProjectHostSetting(
    projectId: string,
    key: 'permissionMode' | 'enabledSourceSlugs' | 'localMcpEnabled' | 'automationsEnabled',
    value: unknown,
  ): Promise<void> {
    const { runtimeDispose, projectTransition } = await this.projectLifecycle.withProjectLifecycleLock(
      projectId,
      async () => this.updateProjectHostSettingLocked(projectId, key, value),
    )
    try {
      await projectTransition?.operationsDrained
      await runtimeDispose
      if (key === 'enabledSourceSlugs') {
        await this.reconcileProjectSourceRuntimes(projectId)
        return
      }
      if (key !== 'localMcpEnabled') return

      await Promise.all([...this.sessions.values()]
        .filter(managed => managed.workspace.id === projectId && !managed.runtimeState)
        .map(async managed => {
          try {
            await this.reloadSessionSources(managed)
          } catch (error) {
            if (managed.runtimeState || this.sessions.get(managed.id) !== managed) return
            throw error
          }
        }))
    } finally {
      if (projectTransition) this.projectLifecycle.releaseProjectTransition(projectTransition)
    }
  }

  private updateProjectHostSettingLocked(
    projectId: string,
    key: 'permissionMode' | 'enabledSourceSlugs' | 'localMcpEnabled' | 'automationsEnabled',
    value: unknown,
  ): {
    runtimeDispose?: Promise<void>
    projectTransition?: ProjectTransitionClaim
  } {
    const workspace = resolveRuntimeWorkspaceById(projectId)
    if (!workspace || workspace.remoteServer) throw new Error(`Project not found: ${projectId}`)

    const hostConfig = loadStoredConfig()
    const hostWorkspace = hostConfig?.workspaces.find(candidate => candidate.id === projectId)
    if (!hostConfig || !hostWorkspace) throw new Error(`Project not found: ${projectId}`)

    const previousSourceRefs = [...(hostWorkspace.defaultEnabledSourceRefs ?? [])]
    const previousLocalMcpEnabled = hostWorkspace.localMcpEnabled === true
    const previousAutomationsEnabled = hostWorkspace.automationsEnabled === true

    if (key === 'permissionMode') {
      if (value !== 'safe' && value !== 'ask' && value !== 'allow-all') {
        throw new Error(`Invalid permission mode: ${String(value)}`)
      }
      hostWorkspace.defaultPermissionMode = value
    } else if (key === 'enabledSourceSlugs') {
      if (!Array.isArray(value) || value.some(candidate => typeof candidate !== 'string')) {
        throw new Error('enabledSourceSlugs must be an array of strings')
      }
      const sourceSlugs = value as string[]
      const refs = createSourceGrantRefs(
        sourceSlugs,
        loadWorkspaceSources(workspace.rootPath, workspace.id),
      )
      if (refs.length !== new Set(sourceSlugs).size) {
        throw new Error('One or more Sources no longer resolve to the selected Project.')
      }
      hostWorkspace.defaultEnabledSourceRefs = refs
    } else if (key === 'localMcpEnabled') {
      if (typeof value !== 'boolean') throw new Error('localMcpEnabled must be a boolean')
      hostWorkspace.localMcpEnabled = value
    } else {
      if (typeof value !== 'boolean') throw new Error('automationsEnabled must be a boolean')
      hostWorkspace.automationsEnabled = value
    }
    saveConfig(hostConfig)

    if (key === 'enabledSourceSlugs') {
      for (const managed of this.sessions.values()) {
        if (managed.workspace.id === projectId) {
          managed.workspace.defaultEnabledSourceRefs = [...(hostWorkspace.defaultEnabledSourceRefs ?? [])]
        }
      }
      const nextRefs = hostWorkspace.defaultEnabledSourceRefs ?? []
      return {
        projectTransition: previousSourceRefs.some(ref => !nextRefs.includes(ref))
          ? this.projectLifecycle.beginProjectTransition(workspace, [this.projectLifecycle.projectRootLifecycleKey(workspace.rootPath)])
          : undefined,
      }
    }

    if (key === 'localMcpEnabled') {
      for (const managed of this.sessions.values()) {
        if (managed.workspace.id !== projectId) continue
        managed.workspace.localMcpEnabled = value as boolean
      }
      return {
        projectTransition: previousLocalMcpEnabled && value === false
          ? this.projectLifecycle.beginProjectTransition(workspace, [this.projectLifecycle.projectRootLifecycleKey(workspace.rootPath)])
          : undefined,
      }
    }
    if (key !== 'automationsEnabled') return {}

    for (const managed of this.sessions.values()) {
      if (managed.workspace.id === projectId) managed.workspace.automationsEnabled = value as boolean
    }
    if (value) {
      this.setupAutomationSystem(workspace.rootPath, projectId)
      return {}
    }
    const automationSystem = this.automationSystems.get(workspace.rootPath)
    this.automationSystems.delete(workspace.rootPath)
    const projectTransition = previousAutomationsEnabled || automationSystem
      ? this.projectLifecycle.beginProjectTransition(
          workspace,
          [this.projectLifecycle.projectRootLifecycleKey(workspace.rootPath)],
        )
      : undefined
    const runtimeDispose = automationSystem?.dispose()
    return {
      runtimeDispose,
      projectTransition,
    }
  }

  private async reconcileProjectSourceRuntimes(projectId: string): Promise<void> {
    const managedSessions = [...this.sessions.values()]
      .filter(managed => managed.workspace.id === projectId && !managed.runtimeState)

    await Promise.all(managedSessions.map(async managed => {
      try {
        await this.withAgentRuntimeLock(managed, async () => {
          const workspace = resolveRuntimeWorkspaceById(projectId)
          const refs = workspace && !workspace.remoteServer
            ? workspace.defaultEnabledSourceRefs ?? []
            : []
          managed.workspace.defaultEnabledSourceRefs = [...refs]
          const allowedSlugs = new Set(workspace && !workspace.remoteServer
            ? resolveHostGrantedSourceSlugs(
              refs,
              loadWorkspaceSources(workspace.rootPath, workspace.id),
            )
            : [])
          const currentSlugs = managed.enabledSourceSlugs
            ?? readSessionHeader(getSessionFilePath(managed.workspace.rootPath, managed.id))?.enabledSourceSlugs
            ?? []
          const nextSlugs = currentSlugs.filter(slug => allowedSlugs.has(slug))
          const changed = currentSlugs.length !== nextSlugs.length
            || currentSlugs.some((slug, index) => slug !== nextSlugs[index])
          if (!changed && !managed.agent) return
          await this.setSessionSourcesLocked(managed, nextSlugs)
        })
      } catch (error) {
        if (managed.runtimeState || this.sessions.get(managed.id) !== managed) return
        throw error
      }
    }))
  }

  getActiveSessionCount(workspaceId?: string): number {
    let count = 0
    for (const managed of this.sessions.values()) {
      if (workspaceId && managed.workspace.id !== workspaceId) continue
      if (managed.isProcessing) count++
    }
    return count
  }

  getWorkspaceAutomationSummary(workspaceId: string): { automationCount: number; schedulerRunning: boolean } {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) return { automationCount: 0, schedulerRunning: false }

    const automationSystem = this.automationSystems.get(workspace.rootPath)
    if (!automationSystem) return { automationCount: 0, schedulerRunning: false }

    const config = automationSystem.getConfig()
    let automationCount = 0
    if (config) {
      for (const matchers of Object.values(config.automations)) {
        automationCount += matchers?.length ?? 0
      }
    }

    return {
      automationCount,
      schedulerRunning: automationSystem.isSchedulerRunning(),
    }
  }

  getActiveSessionsInfo(): ActiveSessionInfo[] {
    const result: ActiveSessionInfo[] = []
    for (const managed of this.sessions.values()) {
      if (!managed.isProcessing) continue

      result.push({
        sessionId: managed.id,
        workspaceId: managed.workspace.id,
        workspaceName: managed.workspace.name,
        title: managed.name || undefined,
        status: 'processing',
        triggeredBy: managed.triggeredBy
          ? { automationName: managed.triggeredBy.automationName ?? 'Unknown', timestamp: managed.triggeredBy.timestamp ?? 0 }
          : undefined,
        createdAt: managed.lastMessageAt,
      })
    }
    return result
  }

  /**
   * Reload all sessions from disk.
   * Used after importing sessions to refresh the in-memory session list.
   */
  async reloadSessions(workspaceId?: string): Promise<void> {
    if (workspaceId) {
      await this.projectLifecycle.withProjectLifecycleLock(
        workspaceId,
        () => this.persistence.loadSessionsFromDisk(workspaceId),
      )
      return
    }
    for (const workspace of getWorkspaces()) {
      await this.projectLifecycle.withProjectLifecycleLock(
        workspace.id,
        () => this.persistence.loadSessionsFromDisk(workspace.id),
      )
    }
  }

  getSessions(workspaceId?: string): Session[] {
    // Returns session metadata only - messages are NOT included to save memory
    // Use getSession(id) to load messages for a specific session
    let sessions = Array.from(this.sessions.values())

    // Filter by workspace if specified (used when switching workspaces)
    if (workspaceId) {
      sessions = sessions.filter(m => m.workspace.id === workspaceId)
    }

    return sessions
      .map(m => managedToSession(m, { pendingUserQuestions: this.getPendingUserQuestions(m.id), userQuestionRevision: this.userQuestionRevision }))
      .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
  }

  /**
   * Aggregate unread state across all workspaces.
   * Excludes hidden and archived sessions from counts/indicators.
   */
  getUnreadSummary(): UnreadSummary {
    const byWorkspace: Record<string, number> = {}
    const hasUnreadByWorkspace: Record<string, boolean> = {}

    for (const workspace of listSessionWorkspaces()) {
      byWorkspace[workspace.id] = 0
      hasUnreadByWorkspace[workspace.id] = false
    }

    for (const session of this.sessions.values()) {
      if (session.hidden || session.isArchived) continue
      if (!session.hasUnread) continue

      const workspaceId = session.workspace.id
      byWorkspace[workspaceId] = (byWorkspace[workspaceId] ?? 0) + 1
      hasUnreadByWorkspace[workspaceId] = true
    }

    const totalUnreadSessions = Object.values(byWorkspace).reduce((sum, count) => sum + count, 0)

    return {
      totalUnreadSessions,
      byWorkspace,
      hasUnreadByWorkspace,
    }
  }

  /**
   * Refresh badge count from current unread state.
   * Called by renderer on mount — ensures badge is set even if the initial
   * emitUnreadSummaryChanged() fired before the renderer was ready.
   */
  refreshBadge(): void {
    const summary = this.getUnreadSummary()
    getSessionRuntimeHooks().updateBadgeCount(summary.totalUnreadSessions)
  }

  /**
   * Broadcast global unread summary to all workspace windows.
   */
  private emitUnreadSummaryChanged(): void {
    const summary = this.getUnreadSummary()

    // Update badge via runtime hook — host decides whether/how to render badges
    getSessionRuntimeHooks().updateBadgeCount(summary.totalUnreadSessions)

    // Broadcast to renderers for UI updates (session list dots, etc.)
    this.broadcaster.broadcastUnreadSummaryChanged(summary)
  }

  /**
   * Get a single session by ID with all messages loaded.
   * Used for lazy loading session messages when session is selected.
   * Messages are loaded from disk on first access to reduce memory usage.
   */
  async getSession(sessionId: string): Promise<Session | null> {
    const getSessionSpan = perf.span('session.getSession', { sessionId })
    const m = this.getMutableSession(sessionId)
    if (!m) {
      getSessionSpan.setMetadata('status', 'not_found')
      getSessionSpan.end()
      return null
    }

    let release: (() => void) | undefined
    try {
      release = this.beginSessionOperationLease(m)
      // Lazy-load messages from disk if not yet loaded
      await this.ensureMessagesLoaded(m)
      getSessionSpan.mark('messages.loaded')
      getSessionSpan.setMetadata('messageCount', m.messages.length)

      this.applyMessageBranchabilityMetadata(m)
      getSessionSpan.mark('branchability.applied')

      const session = managedToSession(m, {
        messages: m.messages,
        pendingUserQuestions: this.getPendingUserQuestions(sessionId),
        userQuestionRevision: this.userQuestionRevision,
      })
      getSessionSpan.mark('session.serialized')
      getSessionSpan.setMetadata('status', 'ok')
      return session
    } finally {
      release?.()
      getSessionSpan.end()
    }
  }

  /**
   * Ensure messages are loaded for a managed session. (Delegates to SessionPersistence.)
   */
  private async ensureMessagesLoaded(managed: ManagedSession): Promise<void> {
    await this.persistence.ensureMessagesLoaded(managed)
  }

  /**
   * Drop an idle session's in-memory transcript. (Delegates to SessionPersistence.)
   */
  async releaseIdleSessionMessages(sessionId: string): Promise<boolean> {
    return this.persistence.releaseIdleSessionMessages(sessionId)
  }

  /**
   * Enrich loaded runtime messages with branchability derived from provider sidecars.
   * The sidecar remains the source of truth for provider-native fork anchors.
   */
  private applyMessageBranchabilityMetadata(managed: ManagedSession): void {
    const supportsBranching = resolveSupportsBranching(managed)

    if (!supportsBranching) {
      for (const message of managed.messages) {
        if (message.role !== 'assistant' || message.isIntermediate) {
          delete message.canBranch
          continue
        }
        message.canBranch = false
      }
      return
    }

    // canBranch is persisted as a UI hint when assistant turns complete. Use it
    // for the read path so opening a session does not block on provider sidecars;
    // branch creation still validates sidecar anchors before forking.
    if (hasPersistedAssistantBranchability(managed.messages)) {
      return
    }

    const sessionPath = getSessionStoragePath(managed.workspace.rootPath, managed.id)
    let anchors: Record<string, string> = {}
    try {
      anchors = loadPiTurnAnchors(sessionPath).anchors
    } catch (error) {
      getSessionLog().warn(`Failed to load Pi turn anchors for session ${managed.id}:`, error)
    }

    for (const message of managed.messages) {
      if (message.role !== 'assistant' || message.isIntermediate) {
        delete message.canBranch
        continue
      }

      if (!message.turnId) {
        message.canBranch = false
        continue
      }

      message.canBranch = Object.hasOwn(anchors, message.id)
    }
  }

  /**
   * Get the filesystem path to a session's folder
   */
  getSessionPath(sessionId: string): string | null {
    const managed = this.sessions.get(sessionId)
    if (!managed) return null
    return getSessionStoragePath(managed.workspace.rootPath, sessionId)
  }

  async withSessionPathOperation<T>(
    sessionId: string,
    work: (sessionPath: string) => Promise<T>,
  ): Promise<T> {
    return this.withRequiredSessionOperation(sessionId, async managed => {
      return work(getSessionStoragePath(managed.workspace.rootPath, managed.id))
    })
  }

  async createSession(
    workspaceId: string,
    options?: CreateSessionOptions,
    origin: SessionCreationOrigin = 'interactive',
  ): Promise<Session> {
    try {
      return await this.projectLifecycle.withProjectLifecycleLock(
        workspaceId,
        () => this.createSessionLocked(workspaceId, options, origin),
      )
    } catch (cause) {
      const source = cause instanceof AggregateError ? cause.errors[0] : cause
      const failure = classifyFsError(source instanceof Error && source.cause ? source.cause : source)
      if (!failure.code) throw cause
      throw Object.assign(new Error(
        failure.kind === 'transient' ? 'Session storage is temporarily busy. Please retry.' : 'Session storage could not be accessed.',
        { cause },
      ), {
        code: failure.kind === 'transient' ? 'SESSION_STORAGE_BUSY' : 'SESSION_STORAGE_FAILED',
        fsError: failure,
      })
    }
  }

  private async createSessionLocked(
    workspaceId: string,
    options?: CreateSessionOptions,
    origin: SessionCreationOrigin = 'interactive',
  ): Promise<Session> {
    const workspace = resolveRuntimeWorkspaceById(workspaceId)
      ?? getWorkspaces().find(candidate => candidate.id === workspaceId)
    if (!workspace) {
      throw new Error(`Workspace ${workspaceId} not found`)
    }
    if (!isFreeConversationWorkspaceId(workspace.id) && !isWorkspaceRootAvailable(workspace)) {
      throw new Error(`Project directory is unavailable; relink Project ${workspace.id} before creating a Session`)
    }

    // Get new session defaults from workspace config (with global fallback)
    // Options.permissionMode overrides the workspace default (used by EditPopover for auto-execute)
    const workspaceRootPath = workspace.rootPath
    const wsConfig = await retryTransientFs(() => loadWorkspaceConfig(workspaceRootPath))
    const globalDefaults = loadConfigDefaults()

    // Only ordinary conversations created by the desktop UI inherit the Host-owned choice.
    const rememberedMode = options?.creationSource === 'desktop' && !options.hidden && !options.branchFromSessionId
      && options.permissionMode === undefined
      ? this.permissionModePreferences.lastSelectedMode
      : undefined
    const defaultPermissionMode = options?.permissionMode
      ?? rememberedMode
      ?? resolveWorkspaceDefaultPermissionMode(
        workspace,
        globalDefaults.workspaceDefaults.permissionMode,
      )

    const userDefaultWorkingDir = wsConfig?.defaults?.workingDirectory || workspaceRootPath
    // Resolve thinking level with caller-first precedence, matching permissionMode above:
    //   caller override → workspace default → global default.
    // normalizeThinkingLevel() tolerates undefined/unknown inputs.
    const defaultThinkingLevel =
      normalizeThinkingLevel(options?.thinkingLevel)
      ?? normalizeThinkingLevel(wsConfig?.defaults?.thinkingLevel)
      ?? getDefaultThinkingLevel()
    // Get default model from workspace config (used when no session-specific model is set)
    const defaultModel = wsConfig?.defaults?.model
    const projectRoot = isFreeConversationWorkspaceId(workspace.id) ? undefined : workspaceRootPath
    const defaultEnabledSourceSlugs = options?.enabledSourceSlugs ?? resolveHostGrantedSourceSlugs(
      workspace.defaultEnabledSourceRefs,
      loadAllSources(projectRoot, workspace.id),
    )

    // Resolve model tier hints ('fast' / 'default') to actual model IDs.
    // EditPopover uses tier hints instead of hardcoded Anthropic model names
    // so the right model is selected regardless of the active LLM provider.
    let resolvedModelOption = options?.model || defaultModel
    if (resolvedModelOption === 'fast' || resolvedModelOption === 'default') {
      const tierConnection = resolveSessionConnection(
        options?.llmConnection,
        wsConfig?.defaults?.defaultLlmConnection,
      )
      if (tierConnection) {
        resolvedModelOption = resolvedModelOption === 'fast'
          ? (getMiniModel(tierConnection) ?? tierConnection.defaultModel ?? defaultModel)
          : (tierConnection.defaultModel ?? defaultModel)
      } else {
        resolvedModelOption = defaultModel
      }
    }

    // Resolve backend target early for branching policy checks.
    const targetBackendContext = resolveBackendContext({
      sessionConnectionSlug: options?.llmConnection,
      workspaceDefaultConnectionSlug: wsConfig?.defaults?.defaultLlmConnection,
      managedModel: resolvedModelOption,
    })
    if (origin !== 'interactive' && (
      options?.llmConnection === CHATGPT_PLAN_CONNECTION_SLUG
      || targetBackendContext.connection?.slug === CHATGPT_PLAN_CONNECTION_SLUG
    )) {
      throw new Error(CHATGPT_PLAN_INTERACTIVE_ONLY)
    }
    const targetProviderType = targetBackendContext.connection?.providerType
      ?? 'pi'
    const targetPiAuthProvider = targetBackendContext.connection?.piAuthProvider

    // Resolve working directory from options:
    // - 'user_default' or undefined: Use workspace's configured default
    // - 'none': Use the private session folder (materialized after storage allocates the ID)
    // - Absolute path: Use as-is
    let resolvedWorkingDir: string | undefined
    if (isFreeConversationWorkspaceId(workspace.id)) {
      // The concrete path is derived after storage allocates the session ID.
      // Free Conversations never inherit a project or user-default cwd.
      resolvedWorkingDir = undefined
    } else if (options?.workingDirectory === 'none') {
      resolvedWorkingDir = undefined
    } else if (options?.workingDirectory === 'user_default' || options?.workingDirectory === undefined) {
      resolvedWorkingDir = userDefaultWorkingDir
    } else {
      resolvedWorkingDir = options.workingDirectory
    }
    if (!isFreeConversationWorkspaceId(workspace.id) && resolvedWorkingDir) {
      const requestedDirectory = resolvedWorkingDir
      resolvedWorkingDir = await retryTransientFs(() => resolveWorkspaceWorkingDirectory(workspace, requestedDirectory))
    }
    // Validate branch request up-front so branch metadata is only set for valid branches.
    // This prevents creating sessions that claim to be branched but don't have copied history.
    let validatedBranch: {
      sourceSessionId: string
      sourceMessageId: string
      sourceSession: StoredSession
      branchIdx: number
      branchContextStrategy: 'sdk-fork' | 'seeded-fresh-session'
      branchFromSdkSessionId?: string
      branchFromSessionPath?: string
      branchFromSdkTurnId?: string
    } | undefined

    if (options?.branchFromSessionId || options?.branchFromMessageId) {
      if (!options.branchFromSessionId || !options.branchFromMessageId) {
        getSessionLog().warn('Branch validation failed: missing branchFromSessionId or branchFromMessageId', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
          branchFromMessageId: options.branchFromMessageId,
        })
        throw new Error('Invalid branch request: both branchFromSessionId and branchFromMessageId are required')
      }

      const sourceManaged = this.sessions.get(options.branchFromSessionId)
      if (sourceManaged) {
        if (sourceManaged.workspace.rootPath !== workspaceRootPath) {
          getSessionLog().warn('Branch validation failed: source session belongs to different workspace', {
            workspaceId,
            targetWorkspaceRootPath: workspaceRootPath,
            sourceWorkspaceRootPath: sourceManaged.workspace.rootPath,
            branchFromSessionId: options.branchFromSessionId,
          })
          throw new Error('Invalid branch request: source session belongs to a different workspace')
        }

        // Flush source session to disk to ensure latest message list is available for branch copy.
        this.persistSession(sourceManaged)
        await sessionPersistenceQueue.flush(sourceManaged.id)
      }

      const sourceSession = loadStoredSession(workspaceRootPath, options.branchFromSessionId)
      if (!sourceSession) {
        getSessionLog().warn('Branch validation failed: source session not found on disk', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
        })
        throw new Error(`Invalid branch request: source session ${options.branchFromSessionId} not found`)
      }

      const sourceBackendContext = resolveBackendContext({
        sessionConnectionSlug: sourceManaged?.llmConnection || sourceSession.llmConnection,
        workspaceDefaultConnectionSlug: wsConfig?.defaults?.defaultLlmConnection,
        managedModel: sourceManaged?.model || sourceSession.model,
      })
      const sourceProviderType = sourceBackendContext.connection?.providerType
        ?? 'pi'
      const sourcePiAuthProvider = sourceBackendContext.connection?.piAuthProvider

      const providerTypeMismatch = sourceProviderType !== targetProviderType
      const piAuthProviderMismatch = sourcePiAuthProvider !== targetPiAuthProvider

      if (providerTypeMismatch || piAuthProviderMismatch) {
        getSessionLog().warn('Branch validation failed: source and target model providers are incompatible', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
          sourceProviderType,
          sourcePiAuthProvider,
          targetProviderType,
          targetPiAuthProvider,
        })
        throw new Error('Branching is only supported within the same model provider and auth context. Switch this panel connection and try again.')
      }

      const branchIdx = sourceSession.messages.findIndex(m => m.id === options.branchFromMessageId)
      if (branchIdx === -1) {
        getSessionLog().warn('Branch validation failed: message not found in source session', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
          branchFromMessageId: options.branchFromMessageId,
        })
        throw new Error(`Invalid branch request: message ${options.branchFromMessageId} not found in source session`)
      }

      // New branches always use strict provider-level SDK fork semantics.
      // Seeded mode remains only for legacy sessions created before strict fork was enforced.
      const branchContextStrategy: 'sdk-fork' | 'seeded-fresh-session' = 'sdk-fork'

      const branchFromSdkSessionId = branchContextStrategy === 'sdk-fork'
        ? (sourceManaged?.sdkSessionId || sourceSession.sdkSessionId)
        : undefined
      const branchFromSessionPath = branchContextStrategy === 'sdk-fork'
        ? getSessionStoragePath(workspaceRootPath, options.branchFromSessionId)
        : undefined

      // Pi session entry ID loaded from sidecar (pi-turn-anchors.json).
      let branchFromSdkTurnId: string | undefined
      if (branchContextStrategy === 'sdk-fork' && branchFromSessionPath) {
        branchFromSdkTurnId = getPiTurnAnchor(branchFromSessionPath, options.branchFromMessageId)
        if (!branchFromSdkTurnId) {
          getSessionLog().warn('Pi branch anchor missing: rejecting unsafe SDK fork branch', {
            workspaceId,
            branchFromSessionId: options.branchFromSessionId,
            branchFromMessageId: options.branchFromMessageId,
          })
        }
      }

      if (branchContextStrategy === 'sdk-fork' && !branchFromSdkSessionId) {
        getSessionLog().warn('Branch validation failed: sdk-fork requires parent SDK session ID', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
        })
        throw new Error('Cannot create branch yet: parent session SDK context is not initialized. Send one message in the parent session and try again.')
      }

      if (branchContextStrategy === 'sdk-fork') {
        branchFromSdkTurnId = requireSdkForkBranchAnchor({
          branchFromSessionId: options.branchFromSessionId,
          branchFromMessageId: options.branchFromMessageId,
          branchFromSdkTurnId,
        })
      }

      validatedBranch = {
        sourceSessionId: options.branchFromSessionId,
        sourceMessageId: options.branchFromMessageId,
        sourceSession,
        branchIdx,
        branchContextStrategy,
        branchFromSdkSessionId,
        branchFromSessionPath,
        branchFromSdkTurnId,
      }

      getSessionLog().info('Branch validation succeeded', {
        workspaceId,
        branchFromSessionId: validatedBranch.sourceSessionId,
        branchFromMessageId: validatedBranch.sourceMessageId,
        branchContextStrategy: validatedBranch.branchContextStrategy,
        branchFromSdkSessionId: !!validatedBranch.branchFromSdkSessionId,
        copiedMessageCount: validatedBranch.branchIdx + 1,
      })
    }

    // Use storage layer to create and persist the session
    const storedSession = await createStoredSession(workspaceRootPath, {
      name: options?.name,
      permissionMode: defaultPermissionMode,
      workingDirectory: resolvedWorkingDir,
      hidden: options?.hidden,
      sessionStatus: options?.sessionStatus,
      labels: options?.labels,
      isFlagged: options?.isFlagged,
      isPinned: options?.isPinned,
    })

    try {
      if (isFreeConversationWorkspaceId(workspace.id)) {
        const privateWorkingDirectory = join(
          getSessionStoragePath(workspaceRootPath, storedSession.id),
          'work',
        )
        await retryTransientFs(() => mkdir(privateWorkingDirectory, { recursive: true }))
        await updateSessionMetadata(workspaceRootPath, storedSession.id, {
          workingDirectory: privateWorkingDirectory,
          sdkCwd: privateWorkingDirectory,
        })
        storedSession.workingDirectory = privateWorkingDirectory
        storedSession.sdkCwd = privateWorkingDirectory
        resolvedWorkingDir = privateWorkingDirectory
      } else if (options?.workingDirectory === 'none') {
        const sessionWorkingDirectory = getSessionStoragePath(workspaceRootPath, storedSession.id)
        await updateSessionMetadata(workspaceRootPath, storedSession.id, {
          workingDirectory: sessionWorkingDirectory,
        })
        storedSession.workingDirectory = sessionWorkingDirectory
        resolvedWorkingDir = sessionWorkingDirectory
      }

      // Branch: copy messages from source session up to and including the branch point
      if (validatedBranch) {
        const branchedStored = loadStoredSession(workspaceRootPath, storedSession.id)
        if (!branchedStored) {
          throw new Error(`Failed to load newly created session ${storedSession.id} for branch copy`)
        }

        const sourceMessages = validatedBranch.sourceSession.messages.slice(0, validatedBranch.branchIdx + 1)

        // Re-map embedded paths: source messages were loaded with expandSessionPath(sourceDir),
        // so they contain absolute paths to the *source* session directory. When saved to the
        // branch session, makeSessionPathPortable uses the *branch* dir — which won't match.
        // Fix: replace source dir paths with branch dir paths so tokenization works on save.
        const sourceDir = normalizePath(getSessionStoragePath(workspaceRootPath, validatedBranch.sourceSessionId))
        const branchDir = normalizePath(getSessionStoragePath(workspaceRootPath, storedSession.id))
        if (sourceDir !== branchDir) {
          branchedStored.messages = sourceMessages.map(m => {
            const json = JSON.stringify(m)
            if (!json.includes(sourceDir)) return m
            return JSON.parse(json.replaceAll(sourceDir, branchDir)) as StoredMessage
          })
        } else {
          branchedStored.messages = sourceMessages
        }

        branchedStored.branchFromMessageId = validatedBranch.sourceMessageId
        branchedStored.branchFromSdkSessionId = validatedBranch.branchFromSdkSessionId
        branchedStored.branchFromSessionPath = validatedBranch.branchFromSessionPath
        branchedStored.branchFromSdkTurnId = validatedBranch.branchFromSdkTurnId
        await saveStoredSession(branchedStored)
      }

      if (rememberedMode === 'allow-all') {
        this.permissionModePreferences.save(workspace, storedSession, rememberedMode)
      }
    } catch (error) {
      await sessionPersistenceQueue.retire(storedSession.id)
      try {
        await retryTransientFs(() => rm(
          resolveProjectOwnedPath(workspaceRootPath, getSessionStoragePath(workspaceRootPath, storedSession.id)),
          { recursive: true },
        ))
      } catch (cleanupError) {
        getSessionLog().warn('Failed to remove unpublished Session', { sessionId: storedSession.id, cleanupError })
      }
      throw error
    }

    // Resolve connection/provider/auth/model using the provider-agnostic backend resolver.
    // Reuse precomputed target context so branch validation and session construction share the same target identity.
    const resolvedContext = targetBackendContext
    const resolvedModel = resolvedContext.resolvedModel

    // Log mini agent session creation
    if (options?.systemPromptPreset === 'mini' || options?.model) {
      getSessionLog().info(`🤖 Creating mini agent session: model=${resolvedModel}, systemPromptPreset=${options?.systemPromptPreset}`)
    }

    const isBranch = !!validatedBranch

    const managed = createManagedSession(storedSession, workspace, {
      permissionMode: defaultPermissionMode,
      workingDirectory: resolvedWorkingDir,
      model: resolvedModel,
      llmConnection: options?.llmConnection,
      thinkingLevel: defaultThinkingLevel,
      systemPromptPreset: options?.systemPromptPreset,
      enabledSourceSlugs: defaultEnabledSourceSlugs,
      branchFromMessageId: validatedBranch?.sourceMessageId,
      branchContextStrategy: validatedBranch?.branchContextStrategy,
      branchFromSdkSessionId: validatedBranch?.branchFromSdkSessionId,
      branchFromSessionPath: validatedBranch?.branchFromSessionPath,
      branchFromSdkTurnId: validatedBranch?.branchFromSdkTurnId,
      branchSeedApplied: validatedBranch ? validatedBranch.branchContextStrategy === 'sdk-fork' : undefined,
      // The fork is being established by the current Pi runtime. If preflight
      // fails, branch rollback removes the session instead of persisting ambiguity.
      needsPiMigrationSeed: false,
      messagesLoaded: !isBranch,  // Branched sessions: lazy-load messages from JSONL
    })

    // Eagerly load messages for branched sessions so the renderer gets the full
    // conversation immediately (needed for scroll-to-bottom on panel open)
    if (isBranch) {
      await this.ensureMessagesLoaded(managed)
      this.sessions.set(storedSession.id, managed)

      const requiresBranchPreflight = managed.branchContextStrategy === 'sdk-fork'
      if (requiresBranchPreflight) {
        // Enforce branch correctness at creation time.
        // A branch is only valid if backend context can be established now,
        // not deferred to the first user message.
        try {
          await this.withAgentRuntimeLock(managed, async getOrCreateAgent => {
            const agent = await getOrCreateAgent()
            await agent.ensureBranchReady()
          })
        } catch (error) {
          getSessionLog().warn('Branch creation failed during backend preflight handshake', {
            workspaceId,
            sessionId: storedSession.id,
            branchFromSessionId: validatedBranch?.sourceSessionId,
            branchFromMessageId: validatedBranch?.sourceMessageId,
            branchContextStrategy: managed.branchContextStrategy,
            error: error instanceof Error ? error.message : String(error),
          })

          await rollbackFailedBranchCreation({
            managed,
            workspaceRootPath,
            sessionId: storedSession.id,
            deleteFromRuntimeSessions: (id) => {
              this.sessions.delete(id)
            },
            deleteStoredSession,
          })

          throw new Error(
            `Could not create branch: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
    }

    // Initialize mode-manager state immediately to avoid UI/enforcement races
    // before the agent instance is lazily created.
    setPermissionMode(storedSession.id, managed.permissionMode ?? 'ask', { changedBy: 'restore' })
    if (managed.previousPermissionMode) {
      hydratePreviousPermissionMode(storedSession.id, managed.previousPermissionMode)
    }

    this.sessions.set(storedSession.id, managed)

    // Initialize session metadata in AutomationSystem for diffing
    const automationSystem = this.automationSystems.get(workspaceRootPath)
    if (automationSystem) {
      automationSystem.setInitialSessionMetadata(storedSession.id, {
        permissionMode: storedSession.permissionMode,
        labels: storedSession.labels,
        isFlagged: storedSession.isFlagged,
        sessionStatus: storedSession.sessionStatus,
        sessionName: managed.name,
      })
    }

    return managedToSession(managed, isBranch ? { messages: managed.messages } : undefined)
  }

  /**
   * In-place rewind: truncate craft transcript at a user message and move the
   * Pi session leaf via native navigateTree. Same session id; no fork/new session.
   */
  async rewindUserMessage(
    sessionId: string,
    userMessageId: string,
  ): Promise<{ draftText: string }> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      throw new Error(`Session ${sessionId} not found`)
    }

    // Stop feedback is published before Pi has necessarily settled. Wait
    // outside the runtime lock so stop cleanup can finish before validation.
    await this.waitForStopDrain(managed)

    return this.withAgentRuntimeLock(
      managed,
      getOrCreateAgent => this.rewindUserMessageLocked(managed, userMessageId, getOrCreateAgent),
    )
  }

  private async rewindUserMessageLocked(
    managed: ManagedSession,
    userMessageId: string,
    getOrCreateAgent: () => Promise<AgentInstance>,
  ): Promise<{ draftText: string }> {
    const sessionId = managed.id

    await this.ensureMessagesLoaded(managed)

    const messageIndex = managed.messages.findIndex(message => message.id === userMessageId)
    if (messageIndex === -1) {
      throw new Error(`Message ${userMessageId} not found in session ${sessionId}`)
    }

    const target = managed.messages[messageIndex]
    if (target?.role !== 'user') {
      throw new Error('Only user messages can be rewound')
    }

    const draftText = typeof target.content === 'string' ? target.content : ''
    const hasPriorUserMessage = managed.messages
      .slice(0, messageIndex)
      .some(message => message.role === 'user')

    if (managed.isProcessing || managed.messageQueue.length > 0) {
      throw new Error('Cannot rewind while this conversation is processing or has queued messages')
    }

    const sessionPath = getSessionStoragePath(managed.workspace.rootPath, sessionId)
    const hasPiTranscript = hasPersistedPiTranscript(sessionPath)

    if (hasPiTranscript) {
      // Rewind is a model-free Pi tree operation. Reuse the loaded session even
      // when a newly selected provider will require a restart on the next send.
      let agent = managed.agent
      if (!agent) {
        agent = await getOrCreateAgent()
      }
      try {
        await agent.rewindUserMessage(target.id)
      } catch (error) {
        managed.pendingConversationRewind = undefined
        throw error
      }
    } else if (hasPriorUserMessage) {
      // Mid-history without a provider session file would desync UI transcript from LLM context.
      throw new Error(
        'Cannot rewind this message yet: provider session is not initialized. Send one message and try again.',
      )
    } else {
      const prepared = await this.handleConversationRewind(managed, {
        phase: 'prepare',
        boundary: { retainThroughMessageId: null },
      })
      if (prepared.phase !== 'prepared') throw new Error('Failed to prepare local conversation rewind')
      await this.handleConversationRewind(managed, {
        phase: 'commit',
        token: prepared.token,
        expectedRevision: prepared.revision,
      })
    }

    return { draftText }
  }

  private conversationRewindRevision(managed: ManagedSession): string {
    return createHash('sha256')
      .update(JSON.stringify({ messages: managed.messages, queue: managed.messageQueue }))
      .digest('hex')
  }

  private async handleConversationRewind(
    managed: ManagedSession,
    request: ConversationRewindRequest,
  ): Promise<ConversationRewindResult> {
    await this.ensureMessagesLoaded(managed)

    if (request.phase === 'abort') {
      if (managed.pendingConversationRewind?.token === request.token) {
        managed.pendingConversationRewind = undefined
      }
      return { phase: 'aborted' }
    }

    if (request.phase === 'prepare') {
      const retainIndex = request.boundary.retainThroughMessageId === null
        ? -1
        : managed.messages.findIndex(message => message.id === request.boundary.retainThroughMessageId)
      if (request.boundary.retainThroughMessageId !== null && retainIndex === -1) {
        throw new Error(`Product rewind boundary ${request.boundary.retainThroughMessageId} is no longer on the active transcript`)
      }
      if (managed.isProcessing || managed.messageQueue.length > 0 || managed.rewindCommitInProgress) {
        throw new Error('Cannot prepare rewind while this conversation is processing or has queued messages')
      }
      if (
        managed.pendingConversationRewind
        && managed.pendingConversationRewind.expiresAt > Date.now()
      ) {
        throw new Error('Another conversation rewind is already prepared')
      }

      const reservation = {
        token: randomUUID(),
        boundary: request.boundary,
        revision: this.conversationRewindRevision(managed),
        expiresAt: Date.now() + 30_000,
      }
      managed.pendingConversationRewind = reservation
      return { phase: 'prepared', token: reservation.token, revision: reservation.revision }
    }

    const reservation = managed.pendingConversationRewind
    if (!reservation || reservation.token !== request.token) {
      throw new Error('Conversation rewind reservation is missing or no longer active')
    }
    managed.pendingConversationRewind = undefined
    if (reservation.expiresAt <= Date.now()) {
      throw new Error('Conversation rewind reservation expired')
    }
    if (
      request.expectedRevision !== reservation.revision
      || this.conversationRewindRevision(managed) !== reservation.revision
    ) {
      throw new Error('Conversation changed after rewind was prepared')
    }

    const boundary = reservation.boundary
    const retainIndex = boundary.retainThroughMessageId === null
      ? -1
      : managed.messages.findIndex(message => message.id === boundary.retainThroughMessageId)
    if (boundary.retainThroughMessageId !== null && retainIndex === -1) {
      throw new Error(`Product rewind boundary ${boundary.retainThroughMessageId} is no longer on the active transcript`)
    }

    const snapshot = {
      messages: managed.messages,
      messageQueue: managed.messageQueue,
      streamingText: managed.streamingText,
      lastMessageRole: managed.lastMessageRole,
      lastFinalMessageId: managed.lastFinalMessageId,
      messageCount: managed.messageCount,
      preview: managed.preview,
    }
    managed.rewindCommitInProgress = true
    try {
      managed.messages = managed.messages.slice(0, retainIndex + 1)
      const lastUser = [...managed.messages].reverse().find(message => message.role === 'user')
      const lastFinalAssistant = [...managed.messages].reverse().find(
        message => message.role === 'assistant' && !message.isIntermediate,
      )
      managed.lastMessageRole = lastFinalAssistant ? 'assistant' : lastUser ? 'user' : undefined
      managed.lastFinalMessageId = lastFinalAssistant?.id
      managed.messageCount = managed.messages.length
      managed.preview = typeof lastUser?.content === 'string' ? lastUser.content.slice(0, 200) : ''

      this.persistence.enqueuePersistStrict(managed)
      await this.flushSession(managed.id)
      this.sendEvent({
        type: 'messages_rewound',
        sessionId: managed.id,
        messages: managed.messages,
        ...(boundary.draftText !== undefined ? { draftText: boundary.draftText } : {}),
      }, managed.workspace.id)
      return { phase: 'committed' }
    } catch (error) {
      Object.assign(managed, snapshot)
      try {
        this.persistence.enqueuePersistStrict(managed)
        await this.flushSession(managed.id)
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], `Failed to rewind and restore product session ${managed.id}`)
      }
      throw error
    } finally {
      managed.rewindCommitInProgress = false
    }
  }

  /** Keep short pre-runtime session work ahead of deletion and invalidation. (Delegates to AgentRuntimeLease.) */
  private beginSessionOperationLease(managed: ManagedSession): () => void {
    return this.agentLease.beginSessionOperationLease(managed)
  }

  private async withSessionOperation<T>(
    sessionId: string,
    unavailable: T,
    work: (managed: ManagedSession) => Promise<T>,
  ): Promise<T> {
    const managed = this.getMutableSession(sessionId)
    if (!managed) return unavailable
    const release = this.beginSessionOperationLease(managed)
    try {
      return await work(managed)
    } finally {
      release()
    }
  }

  private async withRequiredSessionOperation<T>(
    sessionId: string,
    work: (managed: ManagedSession) => Promise<T>,
  ): Promise<T> {
    const managed = this.sessions.get(sessionId)
    if (!managed) throw new Error(`Session ${sessionId} not found`)
    const release = this.beginSessionOperationLease(managed)
    try {
      return await work(managed)
    } finally {
      release()
    }
  }

  /** Annotation writes must reject when the session is unavailable instead of resolving as a no-op. */
  private async withRequiredAnnotationOperation<T>(
    sessionId: string,
    work: (managed: ManagedSession) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.withRequiredSessionOperation(sessionId, async managed => {
        if (managed.runtimeState) throw new Error('ANNOTATION_SESSION_NOT_FOUND')
        return work(managed)
      })
    } catch (error) {
      if (error instanceof Error && (error.message === `Session ${sessionId} not found` || error.message === `Session ${sessionId} is closing`)) {
        throw new Error('ANNOTATION_SESSION_NOT_FOUND')
      }
      throw error
    }
  }

  /** Serialize exclusive control-plane mutations per session. (Delegates to AgentRuntimeLease.) */
  private async withAgentRuntimeLock<T>(
    managed: ManagedSession,
    work: (getOrCreateAgent: () => Promise<AgentInstance>) => Promise<T>,
    allowClosing = false,
  ): Promise<T> {
    return this.agentLease.withAgentRuntimeLock(managed, work, allowClosing)
  }

  /** Retain one stable Pi subprocess for a compatible operation. (Delegates to AgentRuntimeLease.) */
  private async withAgentRuntimeLease<T>(
    managed: ManagedSession,
    work: (agent: AgentInstance) => Promise<T>,
  ): Promise<T> {
    return this.agentLease.withAgentRuntimeLease(managed, work)
  }

  /** Tear down a session's Pi runtime and MCP pool. (Delegates to AgentRuntime.) */
  private async disposeManagedAgentRuntime(managed: ManagedSession, reason: string): Promise<void> {
    this.clearStopTimer(managed)
    await this.agentRuntime.disposeManagedAgentRuntime(managed, reason)
  }


  /** Send-path refresh; kept on the Facade so per-instance test stubs keep working. (Delegates to AgentRuntime.) */
  private async tryRefreshAgentRuntimeLocked(managed: ManagedSession, reason: string): Promise<void> {
    await this.agentRuntime.tryRefreshAgentRuntimeLocked(managed, reason)
  }

  /** Push a connection's runtime updates to every active session using it. (Delegates to AgentRuntime.) */
  async refreshConnectionRuntime(connectionSlug: string): Promise<void> {
    await this.agentRuntime.refreshConnectionRuntime(connectionSlug)
  }

  /** Push a rotated credential into every live backend using this connection. (Delegates to AgentRuntime.) */
  async reloadConnectionCredentials(
    connectionSlug: string,
    managedModelAccess?: ManagedModelAccess,
  ): Promise<void> {
    await this.agentRuntime.reloadConnectionCredentials(connectionSlug, managedModelAccess)
  }

  /** Revoke all live runtimes that still hold credentials for this connection. (Delegates to AgentRuntime.) */
  async disposeConnectionRuntimes(connectionSlug: string): Promise<void> {
    await this.agentRuntime.disposeConnectionRuntimes(connectionSlug)
  }


  /** Resolve managed access without returning or mutating a live runtime. (Delegates to AgentRuntime.) */
  private async resolveManagedModelAccess(
    managed: ManagedSession,
    forceRefresh = false,
  ): Promise<ManagedModelAccess | undefined> {
    return this.agentRuntime.resolveManagedModelAccess(managed, forceRefresh)
  }

  /** Renew a rejected capability without mutating the reporting runtime. (Delegates to AgentRuntime.) */
  private async refreshManagedCredentialForNextTurn(managed: ManagedSession): Promise<ManagedAccessRenewal> {
    return this.agentRuntime.refreshManagedCredentialForNextTurn(managed)
  }

  /**
   * Get or create agent for a session (lazy loading). (Delegates to AgentRuntime.)
   * Kept on the Facade so the lease factory and per-instance test stubs resolve here.
   */
  private async getOrCreateAgentLocked(managed: ManagedSession): Promise<AgentInstance> {
    return this.agentRuntime.getOrCreateAgentLocked(managed)
  }

  /** Flag a session (delegates to SessionCrudMetadata). */
  async flagSession(sessionId: string): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, () =>
      this.crudMetadata.flagSession(sessionId))
  }

  /** Unflag a session (delegates to SessionCrudMetadata). */
  async unflagSession(sessionId: string): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, () =>
      this.crudMetadata.unflagSession(sessionId))
  }

  async pinSession(sessionId: string): Promise<void> {
    return this.withRequiredSessionOperation(sessionId, () =>
      this.crudMetadata.pinSession(sessionId))
  }

  async unpinSession(sessionId: string): Promise<void> {
    return this.withRequiredSessionOperation(sessionId, () =>
      this.crudMetadata.unpinSession(sessionId))
  }

  /** Archive a session (delegates to SessionCrudMetadata). */
  async archiveSession(sessionId: string): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, () =>
      this.crudMetadata.archiveSession(sessionId))
  }

  /** Unarchive a session (delegates to SessionCrudMetadata). */
  async unarchiveSession(sessionId: string): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, () =>
      this.crudMetadata.unarchiveSession(sessionId))
  }

  /** Set a session's workflow status (delegates to SessionCrudMetadata). */
  async setSessionStatus(sessionId: string, sessionStatus: SessionStatus): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, () =>
      this.crudMetadata.setSessionStatus(sessionId, sessionStatus))
  }

  /** Set the LLM connection for a not-yet-started session (delegates to SessionCrudMetadata). */
  async setSessionConnection(sessionId: string, connectionSlug: string): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, () =>
      this.crudMetadata.setSessionConnection(sessionId, connectionSlug))
  }

  // ============================================
  // Pending Plan Execution (Accept & Compact)
  // ============================================

  // Use the same snapshot queue as messages. A standalone header write would
  // be overwritten by the next turn snapshot (including /compact itself).
  private async updatePendingPlan(
    sessionId: string,
    update: (managed: ManagedSession) => void,
  ): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, async managed => {
      await this.ensureMessagesLoaded(managed)
      let publication: Promise<void> | undefined
      while ((publication = this.queuedMessagePublications.get(managed))) await publication
      const previous = managed.pendingPlanExecution
      update(managed)
      const next = managed.pendingPlanExecution
      if (previous === next) return
      this.persistSession(managed)
      try {
        await this.flushSession(sessionId)
      } catch (error) {
        if (managed.pendingPlanExecution === next) managed.pendingPlanExecution = previous
        throw error
      }
    })
  }

  async setPendingPlanExecution(sessionId: string, planPath: string, draftInputSnapshot?: string): Promise<void> {
    await this.updatePendingPlan(sessionId, managed => setPendingPlanExecution(managed, planPath, draftInputSnapshot))
  }

  async markCompactionComplete(sessionId: string): Promise<void> {
    await this.updatePendingPlan(sessionId, markCompactionComplete)
  }

  async markPendingPlanExecutionDispatched(sessionId: string): Promise<void> {
    await this.updatePendingPlan(sessionId, markPendingPlanExecutionDispatched)
  }

  async releasePendingPlanExecution(sessionId: string, planPath: string, draftInputSnapshot?: string): Promise<void> {
    await this.updatePendingPlan(sessionId, managed => {
      const claim = managed.pendingPlanExecution
      if (claim?.executionDispatched && claim.planPath === planPath && claim.draftInputSnapshot === draftInputSnapshot) {
        managed.pendingPlanExecution = { ...claim, executionDispatched: false }
      }
    })
  }

  async clearPendingPlanExecution(sessionId: string, expectedWaitingPath?: string): Promise<void> {
    const expected = this.getMutableSession(sessionId)?.pendingPlanExecution
    await this.updatePendingPlan(sessionId, managed => {
      // A rejected gateway command must not erase a replacement or a ready plan.
      if (expectedWaitingPath !== undefined && (managed.pendingPlanExecution !== expected
        || !expected?.awaitingCompaction || expected.planPath !== expectedWaitingPath)) return
      clearPendingPlanExecution(managed)
    })
  }

  /** Read pending plan execution state for a session. */
  getPendingPlanExecution(sessionId: string): PendingPlanExecutionState | null {
    const managed = this.getMutableSession(sessionId)
    return managed ? getPendingPlanExecution(managed) : null
  }

  /**
   * Dispatch a plan approval for a session, equivalent to the desktop
   * "Accept plan" button. Switches the session out of Explore mode (safe)
   * into allow-all if needed so the plan can execute without per-tool
   * prompts, then sends the approval message through the normal sendMessage
   * path.
   */
  async acceptPlan(sessionId: string, planPath?: string): Promise<void> {
    const managed = this.getMutableSession(sessionId)
    if (!managed) {
      getSessionLog().warn(`acceptPlan: session ${sessionId} not found`)
      return
    }
    const claim = managed.pendingPlanExecution
    let accepted = false
    try {
      if (resolveManagedConnectionSlug(managed) === CHATGPT_PLAN_CONNECTION_SLUG) {
        throw new Error('Approve this ChatGPT plan session from the Storyflow desktop app.')
      }

      if (managed.permissionMode === 'safe') {
        await this.setSessionPermissionMode(sessionId, 'allow-all', false)
      }

      await this.sendMessage(sessionId, PLAN_APPROVAL_MESSAGE, undefined, undefined, undefined, undefined, () => {
        accepted = true
      })
    } catch (error) {
      if (!accepted && claim?.executionDispatched && claim.planPath === planPath) {
        await this.updatePendingPlan(sessionId, current => {
          if (current.pendingPlanExecution === claim) {
            current.pendingPlanExecution = { ...claim, executionDispatched: false }
          }
        })
      }
      throw error
    }
  }

  // ============================================
  // Session Sharing
  // ============================================

  /** Revoke a shared session. */
  async revokeShare(sessionId: string): Promise<import('@craft-agent/shared/protocol').ShareResult> {
    return this.withSessionOperation(
      sessionId,
      { success: false, error: 'Session not found' },
      managed => revokeShare(managed, this.broadcaster),
    )
  }

  // ============================================
  // Session Sources
  // ============================================

  /**
   * Update session's enabled sources
   * If agent exists, builds and applies servers immediately.
   * Otherwise, servers will be built fresh on next message.
   */
  async setSessionSources(sessionId: string, sourceSlugs: string[]): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      throw new Error(`Session not found: ${sessionId}`)
    }

    await this.withAgentRuntimeLock(
      managed,
      () => this.setSessionSourcesLocked(managed, sourceSlugs),
    )
  }

  private async setSessionSourcesLocked(managed: ManagedSession, sourceSlugs: string[]): Promise<void> {
    const sessionId = managed.id
    const workspaceRootPath = managed.workspace.rootPath
    const projectRoot = getResourceProjectRoot(managed.workspace)
    getSessionLog().info(`Setting sources for session ${sessionId}:`, sourceSlugs)

    // Clean up credential cache for sources being disabled (security)
    const previousSlugs = new Set(managed.enabledSourceSlugs || [])
    const newSlugs = new Set(sourceSlugs)
    const disabledSlugs = [...previousSlugs].filter(prevSlug => !newSlugs.has(prevSlug))
    if (disabledSlugs.length > 0) {
      try {
        await cleanupSourceRuntimeArtifacts(workspaceRootPath, disabledSlugs)
      } catch (err) {
        getSessionLog().warn(`Failed to clean up source runtime artifacts: ${err}`)
      }
    }

    managed.enabledSourceSlugs = sourceSlugs

    const agent = managed.agent
    if (agent) {
      const sources = getSourcesBySlugs(projectRoot, sourceSlugs, managed.workspace.id)
      const sessionPath = getSessionStoragePath(workspaceRootPath, sessionId)
      const { mcpServers, apiServers, errors, resolvedSources } = await buildServersFromSources(
        sources,
        sessionPath,
        managed.tokenRefreshManager,
        agent.getSummarizeCallback(),
        managed.workspace,
      )
      if (errors.length > 0) getSessionLog().warn('Source build errors:', errors)

      const allSources = loadAllSources(projectRoot, managed.workspace.id)
      agent.setAllSources(allSources)
      const usableSources = resolvedSources.filter(isSourceUsable)
      const intendedSlugs = usableSources.map(source => source.config.slug)
      await agent.applyBridgeUpdates({ sessionPath, enabledSources: usableSources, mcpServers, sessionId: managed.id, workspaceRootPath, context: 'source config change' })
      await agent.setSourceServers(mcpServers, apiServers, intendedSlugs)

      getSessionLog().info(`Applied ${Object.keys(mcpServers).length} MCP + ${Object.keys(apiServers).length} API sources to active agent (${allSources.length} total)`)
    }

    this.persistSession(managed)
    this.sendEvent({
      type: 'sources_changed',
      sessionId,
      enabledSourceSlugs: sourceSlugs,
    }, managed.workspace.id)
    getSessionLog().info(`Session ${sessionId} sources updated: ${sourceSlugs.length} sources`)
  }

  /**
   * Get the enabled source slugs for a session
   */
  getSessionSources(sessionId: string): string[] {
    const managed = this.sessions.get(sessionId)
    return managed?.enabledSourceSlugs ?? []
  }

  /** Track which session the user is actively viewing (delegates to SessionCrudMetadata). */
  async setActiveViewingSession(sessionId: string | null, workspaceId: string): Promise<void> {
    if (!sessionId) {
      this.crudMetadata.setActiveViewingSession(null, workspaceId)
      return
    }
    await this.withSessionOperation(sessionId, undefined, async () => {
      this.crudMetadata.setActiveViewingSession(sessionId, workspaceId)
    })
  }

  /** Clear the actively-viewed session for a workspace (delegates to SessionCrudMetadata). */
  clearActiveViewingSession(workspaceId: string): void {
    this.crudMetadata.clearActiveViewingSession(workspaceId)
  }

  /**
   * Check if a session is currently being viewed by the user
   */
  private isSessionBeingViewed(sessionId: string, workspaceId: string): boolean {
    return this.crudMetadata.isSessionBeingViewed(sessionId, workspaceId)
  }

  /** Mark a session as read (delegates to SessionCrudMetadata). */
  async markSessionRead(sessionId: string): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, () =>
      this.crudMetadata.markSessionRead(sessionId))
  }

  /** Mark a session as unread (delegates to SessionCrudMetadata). */
  async markSessionUnread(sessionId: string): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, () =>
      this.crudMetadata.markSessionUnread(sessionId))
  }

  /** Mark all visible sessions in a workspace as read (delegates to SessionCrudMetadata). */
  async markAllSessionsRead(workspaceId: string): Promise<void> {
    await this.withProjectOperation(workspaceId, async workspace => {
      const releases: Array<() => void> = []
      try {
        for (const managed of this.sessions.values()) {
          if (managed.workspace.id !== workspace.id || managed.runtimeState) continue
          releases.push(this.beginSessionOperationLease(managed))
        }
        await this.crudMetadata.markAllSessionsRead(workspace.id)
      } finally {
        for (const release of releases) release()
      }
    })
  }

  /** Rename a session (delegates to SessionCrudMetadata). */
  async renameSession(sessionId: string, name: string): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, () =>
      this.crudMetadata.renameSession(sessionId, name))
  }

  /**
   * Regenerate the session title based on recent messages.
   * Uses the last few user messages to capture what the session has evolved into.
   * Automatically uses the same provider as the session (Claude or OpenAI).
   */
  async refreshTitle(sessionId: string, desktopClient?: boolean): Promise<{ success: boolean; title?: string; error?: string }> {
    getSessionLog().info(`refreshTitle called for session ${sessionId}`)
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      getSessionLog().warn(`refreshTitle: Session ${sessionId} not found`)
      return { success: false, error: 'Session not found' }
    }
    if (!desktopClient && resolveManagedConnectionSlug(managed) === CHATGPT_PLAN_CONNECTION_SLUG) {
      return { success: false, error: CHATGPT_PLAN_INTERACTIVE_ONLY }
    }

    // Ensure messages are loaded from disk (lazy loading support)
    await this.ensureMessagesLoaded(managed)

    // Select a spread of user messages (first, middle, last) to capture the session's purpose
    const allUserContents = managed.messages
      .filter((m) => m.role === 'user')
      .map((m) => sanitizeForTitle(m.content))
    const userMessages = selectSpreadMessages(allUserContents)

    getSessionLog().info(`refreshTitle: Selected ${userMessages.length} spread messages from ${allUserContents.length} total`)

    if (userMessages.length === 0) {
      getSessionLog().warn(`refreshTitle: No user messages found`)
      return { success: false, error: 'No user messages to generate title from' }
    }

    // Get the most recent assistant response
    const lastAssistantMsg = managed.messages
      .filter((m) => m.role === 'assistant' && !m.isIntermediate)
      .slice(-1)[0]

    const assistantResponse = lastAssistantMsg?.content ?? ''

    // Notify renderer that title regeneration has started (for shimmer effect)
    managed.isAsyncOperationOngoing = true
    this.sendEvent({ type: 'async_operation', sessionId, isOngoing: true }, managed.workspace.id)

    try {
      getSessionLog().info(`refreshTitle: Calling agent.regenerateTitle...`)
      const title = await this.withAgentRuntimeLease(
        managed,
        async (agent) => {
          const title = await agent.regenerateTitle(userMessages, assistantResponse, { language: getCurrentLanguageName() })
          if (title) {
            managed.name = title
            this.persistSession(managed)
            this.sendEvent({ type: 'title_generated', sessionId, title }, managed.workspace.id)
          }
          return title
        },
      )
      getSessionLog().info(`refreshTitle: regenerateTitle returned: ${title ? `"${title}"` : 'null'}`)
      if (title) {
        getSessionLog().info(`Refreshed title for session ${sessionId}: "${title}"`)
        return { success: true, title }
      }
      return { success: false, error: 'Failed to generate title' }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      getSessionLog().error(`Failed to refresh title for session ${sessionId}:`, error)
      return { success: false, error: message }
    } finally {
      // Signal async operation end
      managed.isAsyncOperationOngoing = false
      if (this.sessions.get(sessionId) === managed && managed.runtimeState !== 'deleting') {
        this.sendEvent({ type: 'async_operation', sessionId, isOngoing: false }, managed.workspace.id)
      }
    }
  }

  /**
   * Update the working directory for a session.
   * Pi binds cwd when AgentSession is created, so changing it after the
   * conversation starts would split tool execution from rendered file links.
   * (Delegates to SessionCrudMetadata.)
   */
  async updateWorkingDirectory(sessionId: string, path: string): Promise<void> {
    await this.withRequiredSessionOperation(sessionId, async () => {
      this.crudMetadata.updateWorkingDirectory(sessionId, path)
    })
  }

  /**
   * Update the model for a session
   * Pass null to clear the session-specific model (will use global config)
   * @param connection - Optional LLM connection slug. Started sessions must
   * keep the effective connection that owns their history.
   * (Delegates to SessionCrudMetadata.)
   */
  async updateSessionModel(sessionId: string, workspaceId: string, model: string | null, connection?: string, allowChatGptPlan = true): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, () =>
      this.crudMetadata.updateSessionModel(sessionId, workspaceId, model, connection, allowChatGptPlan))
  }

  /** Update a message's content in place (delegates to MessageEdits). */
  async updateMessageContent(sessionId: string, messageId: string, content: string): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, async () => {
      this.messageEdits.updateMessageContent(sessionId, messageId, content)
    })
  }

  /** Add an annotation to a message (delegates to MessageEdits). */
  async addMessageAnnotation(sessionId: string, messageId: string, annotation: NonNullable<Message['annotations']>[number]): Promise<void> {
    await this.withRequiredAnnotationOperation(sessionId, async () => {
      this.messageEdits.addMessageAnnotation(sessionId, messageId, annotation)
    })
  }

  /** Patch an existing annotation on a message (delegates to MessageEdits). */
  async updateMessageAnnotation(
    sessionId: string,
    messageId: string,
    annotationId: string,
    patch: Partial<NonNullable<Message['annotations']>[number]>
  ): Promise<void> {
    await this.withRequiredAnnotationOperation(sessionId, async () => {
      this.messageEdits.updateMessageAnnotation(sessionId, messageId, annotationId, patch)
    })
  }

  /** Remove an annotation from a message (delegates to MessageEdits). */
  async removeMessageAnnotation(sessionId: string, messageId: string, annotationId: string): Promise<void> {
    await this.withRequiredAnnotationOperation(sessionId, async () => {
      this.messageEdits.removeMessageAnnotation(sessionId, messageId, annotationId)
    })
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.deleteSessionConditionally(sessionId, false)
  }

  async deleteEmptySession(sessionId: string): Promise<boolean> {
    return this.deleteSessionConditionally(sessionId, true)
  }

  private async deleteSessionConditionally(sessionId: string, onlyIfEmpty: boolean): Promise<boolean> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      getSessionLog().warn(`Cannot delete session: ${sessionId} not found`)
      return false
    }
    if (managed.runtimeState === 'deleting') return false

    const claim = await this.projectLifecycle.withProjectLifecycleLock(
      managed.workspace.id,
      () => this.deleteSessionLocked(sessionId, onlyIfEmpty),
    )
    if (!claim) return false

    const {
      managed: claimedSession,
      projectId,
      workspaceRootPath,
      runtimeEpoch,
    } = claim
    const ownsDeletion = () => (
      this.sessions.get(sessionId) === claimedSession
      && claimedSession.runtimeState === 'deleting'
      && claimedSession.runtimeEpoch === runtimeEpoch
    )

    try {
      // If processing is in progress, force-abort via Query.close() and wait for cleanup.
      if (claimedSession.isProcessing && claimedSession.agent) {
        claimedSession.agent.forceAbort(AbortReason.UserStop)
        await new Promise(resolve => setTimeout(resolve, 100))
      }

      sessionPersistenceQueue.cancel(sessionId)

      // Do not hold the Project lifecycle lock while waiting for a Pi turn. A
      // running turn may itself need that lock for spawn_session.
      await this.withAgentRuntimeLock(
        claimedSession,
        () => this.disposeManagedAgentRuntime(claimedSession, 'session deletion'),
        true,
      )

      // An operation accepted before the tombstone may have queued a final
      // snapshot while deletion waited for its lease.
      sessionPersistenceQueue.cancel(sessionId)
      await sessionPersistenceQueue.flush(sessionId)
      this.resolveStopDrainWaiter(claimedSession, claimedSession.processingGeneration)

      await this.projectLifecycle.withProjectLifecycleLock(projectId, async () => {
        if (!ownsDeletion()) throw new Error(`Session ${sessionId} deletion was superseded`)
        if (
          !isFreeConversationWorkspaceId(projectId)
          && !isWorkspaceRootAvailable(claimedSession.workspace)
        ) {
          throw new Error(`Project directory is unavailable; relink Project ${projectId} before deleting a Session`)
        }
        if (!deleteStoredSession(workspaceRootPath, sessionId)) {
          throw new Error(`Could not delete Session ${sessionId} from its Project-owned storage`)
        }
        this.sessions.delete(sessionId)
        this.workspaceFreshness.forget(sessionId)
        try {
          this.permissionModePreferences.save(claimedSession.workspace, claimedSession, 'ask')
        } catch (error) {
          getSessionLog().warn('Failed to clear permission grant for deleted Session', { sessionId, error })
        }
      })
    } catch (error) {
      this.resolveStopDrainWaiter(claimedSession, claimedSession.processingGeneration)
      if (ownsDeletion()) claimedSession.runtimeState = undefined
      throw error
    }

    // Durable deletion is committed. External and in-memory cleanup is now
    // best-effort and must not make a failed filesystem mutation look successful.
    if (claimedSession.sharedId) {
      try {
        const { LEGACY_SHARE_CLEANUP_URL } = await import('@craft-agent/shared/branding')
        const response = await fetch(
          `${LEGACY_SHARE_CLEANUP_URL}/s/api/${claimedSession.sharedId}`,
          { method: 'DELETE', signal: AbortSignal.timeout(5000) }
        )
        if (!response.ok) {
          getSessionLog().warn(`Failed to revoke share for ${sessionId}: HTTP ${response.status}`)
        } else {
          getSessionLog().info(`Revoked share for deleted session ${sessionId}`)
        }
      } catch (error) {
        getSessionLog().warn(`Failed to revoke share for ${sessionId}:`, error)
      }
    }

    this.broadcaster.clearSessionDeltas(sessionId)
    this.browserTakeoverTurns.delete(sessionId)
    this.clearAdminRememberApprovalsForSession(sessionId)
    this.clearPendingPermissionRequestsForSession(sessionId)
    this.cancelPendingUserQuestionsForSession(sessionId)
    unregisterSessionScopedToolCallbacks(sessionId)
    this.browserPaneManager?.destroyForSession(sessionId)

    const automationSystem = this.automationSystems.get(workspaceRootPath)
    if (automationSystem) automationSystem.removeSessionMetadata(sessionId)

    this.sendEvent({ type: 'session_deleted', sessionId }, projectId)
    this.emitUnreadSummaryChanged()
    getSessionLog().info(`Deleted session ${sessionId}`)
    return true
  }

  private async deleteSessionLocked(sessionId: string, onlyIfEmpty = false): Promise<SessionDeletionClaim | undefined> {
    const managed = this.sessions.get(sessionId)
    if (!managed || managed.runtimeState === 'deleting') return
    // Check and tombstone under the same Project lock. Unknown/cold content and
    // accepted work are never empty; a client timeout cannot revoke that work.
    if (onlyIfEmpty && (
      !managed.messagesLoaded
      || managed.messages.length > 0
      || (managed.messageCount ?? 0) > 0
      || managed.isProcessing
      || managed.messageQueue.length > 0
      || this.agentLease.hasActiveOperations(sessionId)
    )) return
    if (managed.runtimeState) {
      throw new Error(`Session ${sessionId} is already being changed; retry deletion.`)
    }
    if (
      !isFreeConversationWorkspaceId(managed.workspace.id)
      && !isWorkspaceRootAvailable(managed.workspace)
    ) {
      throw new Error(`Project directory is unavailable; relink Project ${managed.workspace.id} before deleting a Session`)
    }

    // Tombstone synchronously so queued title/query work cannot recreate or
    // persist this session after the Project lock is released.
    managed.runtimeState = 'deleting'
    managed.runtimeEpoch = (managed.runtimeEpoch ?? 0) + 1
    return {
      managed,
      projectId: managed.workspace.id,
      workspaceRootPath: managed.workspace.rootPath,
      runtimeEpoch: managed.runtimeEpoch,
    }
  }

  async queryOnce(sessionId: string, request: OneShotLlmRequest, desktopClient?: boolean): Promise<OneShotLlmResult> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      throw new Error(`Session ${sessionId} not found`)
    }
    const isChatGptPlan = resolveManagedConnectionSlug(managed) === CHATGPT_PLAN_CONNECTION_SLUG
    if (isChatGptPlan && !desktopClient) {
      throw new Error(CHATGPT_PLAN_INTERACTIVE_ONLY)
    }

    try {
      // ChatGPT subscriptions do not accept an explicit output cap.
      const { maxTokens: _maxTokens, ...uncappedRequest } = request
      const result = await this.withAgentRuntimeLease(managed, agent => agent.queryLlm(isChatGptPlan ? uncappedRequest : request))
      // This published RPC is success-or-error; partial runtime results must not
      // become replacement text in clients that predate structured outcomes.
      if (result.status && result.status !== 'completed') {
        throw new Error(result.warning || `LLM query ${result.status}`)
      }
      return result
    } catch (error) {
      const connectionSlug = resolveManagedConnectionSlug(managed)
      const errorText = error instanceof Error ? error.message : String(error)
      const isManagedAuthError = isManagedDefaultGatewayConnection(connectionSlug)
        && (
          errorText.toLowerCase().includes('invalid model access token')
          || errorText.toLowerCase().includes('model_access_token_invalid')
        )
      if (!isManagedAuthError) throw error

      await this.refreshManagedCredentialForNextTurn(managed)
      getSessionLog().warn('[queryOnce] managed auth failed; automatic replay is disabled', {
        sessionId,
        error: errorText,
      })
      throw error
    }
  }

  async rewriteNovelSelection(sessionId: string, request: NovelSelectionRewriteRequest, desktopClient?: boolean): Promise<NovelSelectionRewriteResult> {
    const prompt = buildNovelSelectionRewritePrompt(request)
    const result = await this.queryOnce(sessionId, {
      prompt,
      temperature: 0.2,
      maxTokens: 4096,
    }, desktopClient)

    return {
      replacement: sanitizeNovelSelectionReplacement(result.text),
    }
  }

  async sendMessage(
    sessionId: string,
    message: string,
    attachments?: FileAttachment[],
    storedAttachments?: StoredAttachment[],
    options?: SendMessageOptions,
    existingMessageId?: string | null,
    /**
     * Internal hook fired after the user message has been pushed to
     * `managed.messages` and persisted to disk, but before the model-streaming
     * work begins. The RPC handler uses this to send a synchronous "accepted"
     * ack to the client so a crash mid-stream doesn't lose the user message
     * (#616). Pre-persist errors still reject the outer promise as before.
     */
    onAck?: (messageId: string) => void,
  ): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      throw new Error(`Session ${sessionId} not found`)
    }
    if (!options?.hideUserMessage) this.cancelBrowserContinuation(sessionId)

    const acceptSpan = perf.span('session.sendMessage.accept', {
      sessionId,
      queuedAtEntry: managed.isProcessing,
      attachmentCount: attachments?.length ?? 0,
      storedAttachmentCount: storedAttachments?.length ?? 0,
      hiddenUserMessage: options?.hideUserMessage === true,
      hasOneTimeContext: !!options?.oneTimeContext?.trim(),
      existingMessage: existingMessageId !== undefined,
    })
    let acceptSpanEnded = false
    const releaseSessionOperation = this.beginSessionOperationLease(managed)
    let releaseAdmission: (() => void) | undefined
    let resolveQueuedPublication: (() => void) | undefined
    try {
    releaseAdmission = await this.agentLease.acquireSendAdmission(sessionId)

    let publication: Promise<void> | undefined
    while ((publication = this.queuedMessagePublications.get(managed))) await publication
    if (options?.externalTrigger && resolveManagedConnectionSlug(managed) === CHATGPT_PLAN_CONNECTION_SLUG) {
      throw new Error(CHATGPT_PLAN_INTERACTIVE_ONLY)
    }
    if (this.failedQueueStops.has(managed)) {
      await this.cancelProcessing(sessionId)
    } else if (this.unsavedSessionSnapshots.has(managed)) {
      // Replace the failed persistence tail from live state, which still owns
      // completed replies and excludes any rejected queued send.
      this.persistSession(managed)
      await this.flushSession(sessionId)
      this.unsavedSessionSnapshots.delete(managed)
    }

    // Ensure messages are loaded before we try to add new ones
    await this.ensureMessagesLoaded(managed)
    acceptSpan.mark('messages.loaded')
    if (managed.rewindCommitInProgress) {
      acceptSpan.setMetadata('status', 'rewind-commit-in-progress')
      acceptSpan.end()
      acceptSpanEnded = true
      throw new Error('Conversation rewind is committing; retry this message')
    }

    while ((publication = this.queuedMessagePublications.get(managed))) await publication
    if (this.failedQueueStops.has(managed)) await this.cancelProcessing(sessionId)

    // Only the approval's bare command (or its retry) can resume this plan.
    // Capture its identity so a late event cannot approve a replacement plan.
    const compactPlan = message.trim() === '/compact' && managed.pendingPlanExecution?.awaitingCompaction
      ? managed.pendingPlanExecution
      : undefined
    const hideUserMessage = options?.hideUserMessage === true
    const isQueuedReplay = existingMessageId !== undefined
    // Replays were accepted earlier, possibly before this plan even existed.
    const cancelPlan = !compactPlan && !isQueuedReplay ? managed.pendingPlanExecution : undefined

    const ackAccepted = (messageId: string, status: 'accepted' | 'queued' | 'hidden'): void => {
      if (existingMessageId === undefined && !compactPlan) acceptSpan.mark('pendingPlan.cleared')
      acceptSpan.setMetadata('status', status)
      acceptSpan.setMetadata('messageCount', managed.messages.length)
      acceptSpan.mark('ack')
      acceptSpan.end()
      acceptSpanEnded = true
      onAck?.(messageId)
    }

    // If currently processing, an ordinary send is only queued. The active
    // turn continues to natural completion; explicit interruption is reserved
    // for sendQueuedMessageNow().
    if (managed.isProcessing && isQueuedReplay) {
      throw new Error('Cannot replay a queued message while this conversation is processing')
    }
    if (managed.isProcessing || (!isQueuedReplay && managed.messageQueue.length > 0)) {
      getSessionLog().info('mid-stream send', {
        sessionId,
        behavior: 'queue',
        queueLengthBefore: managed.messageQueue.length,
        backend: managed.agent ? managed.agent.constructor.name : 'none',
      })

      const respondsToPlan = managed.awaitingPlanDecision
      const queuedMessageId = options?.optimisticMessageId ?? generateMessageId()
      const userMessage: Message | undefined = hideUserMessage ? undefined : {
        id: queuedMessageId,
        role: 'user',
        content: message,
        timestamp: this.monotonic(),
        attachments: storedAttachments,
        badges: options?.badges,
        isQueued: true,
      }

      const publication = Promise.withResolvers<void>()
      this.queuedMessagePublications.set(managed, publication.promise)
      resolveQueuedPublication = publication.resolve
      try {
        await this.persistence.commitQueuedSend(managed, {
          message, attachments, storedAttachments, options,
          messageId: userMessage?.id, optimisticMessageId: options?.optimisticMessageId,
        }, userMessage, cancelPlan)
      } catch (error) {
        this.unsavedSessionSnapshots.add(managed)
        throw error
      }
      acceptSpan.mark('session.flushed')
      // Approval, rejection feedback and a fresh send all use this path.
      // Only a durable send may release messages held behind a published plan.
      if (respondsToPlan) managed.awaitingPlanDecision = false
      if (userMessage) {
        this.sendEvent({
          type: 'user_message',
          sessionId,
          message: userMessage,
          status: 'queued',
          ...(managed.drainingStop && { waitingForStop: true }),
          optimisticMessageId: options?.optimisticMessageId
        }, managed.workspace.id)
      }

      ackAccepted(userMessage?.id ?? generateMessageId(), 'queued')
      if (!managed.isProcessing) this.processNextQueuedMessage(sessionId)
      return
    }

    // Add user message with stored attachments for persistence
    // Skip if existingMessageId is provided (message was already created when queued)
    let userMessage: Message | undefined
    let initialTitle: string | undefined
    let titleMessageToGenerate: string | undefined
    if (isQueuedReplay) {
      const queued = managed.messageQueue[0]
      if (!queued || queued.messageId !== (existingMessageId ?? undefined)) {
        throw new QueuedReplaySupersededError(`Queued message ${existingMessageId ?? '(hidden)'} is no longer next`)
      }
      if (existingMessageId !== null) {
        userMessage = managed.messages.find(m => m.id === existingMessageId)
        if (!userMessage) {
          throw new Error(`Existing message ${existingMessageId} not found`)
        }
      }

      try {
        await this.persistence.commitQueuedReplay(managed, existingMessageId, this.monotonic())
      } catch (error) {
        this.unsavedSessionSnapshots.add(managed)
        throw error
      }
      acceptSpan.mark('session.flushed')
      ackAccepted(userMessage?.id ?? generateMessageId(), userMessage ? 'accepted' : 'hidden')
      if (userMessage) {
        this.sendEvent({
          type: 'user_message',
          sessionId,
          message: userMessage,
          status: 'processing',
          optimisticMessageId: queued.optimisticMessageId,
        }, managed.workspace.id)
      }
    } else if (!hideUserMessage) {
      // Prefer the renderer's optimistic id so UI and persisted transcript share one key.
      // (Queued path already does this; diverging here broke rewind on live messages.)
      userMessage = {
        id: options?.optimisticMessageId || generateMessageId(),
        role: 'user',
        content: message,
        timestamp: this.monotonic(),
        attachments: storedAttachments, // Include for persistence (has thumbnailBase64)
        badges: options?.badges,  // Include content badges (sources, skills with embedded icons)
      }
      const previousRole = managed.lastMessageRole
      managed.messages.push(userMessage)

      // Update lastMessageRole for badge display
      managed.lastMessageRole = 'user'

      // Compute the deterministic first title before the durability flush so the
      // accepted message and its initial session metadata become authoritative
      // in one write. Renderer events still follow the accepted ack below.
      const isFirstUserMessage = managed.messages.filter(m => m.role === 'user').length === 1
      if (isFirstUserMessage && !managed.name && !managed.triggeredBy) {
        // Replace bracket mentions with their display labels (e.g. [skill:ws:commit] -> "Commit")
        // so titles show human-readable names instead of raw IDs
        let titleSource = message
        if (options?.badges) {
          for (const badge of options.badges) {
            if (badge.rawText && badge.label) {
              titleSource = titleSource.replace(badge.rawText, badge.type === 'context' ? '' : badge.label)
            }
          }
        }
        // Sanitize: strip any remaining bracket mentions, XML blocks, tags
        const sanitized = sanitizeForTitle(titleSource)
        if (!isLowSignal(sanitized)) titleMessageToGenerate = sanitized
        initialTitle = sanitized.slice(0, 50) + (sanitized.length > 50 ? '…' : '')
        managed.name = initialTitle
      }

      // Persist + flush before announcing — the user message must be
      // genuinely on disk before we tell the renderer "accepted", and
      // `persistSession` is debounced (500ms). #616.
      if (cancelPlan) clearPendingPlanExecution(managed)
      try {
        // A failed enqueue must not let an empty flush certify an in-memory message.
        const enqueued = this.persistence.persistSession(managed)
        await this.flushSession(managed.id)
        if (enqueued) userMessage.isPending = false
      } catch (error) {
        // A rejected approval must not leak into a later claim rollback snapshot.
        managed.messages = managed.messages.filter(m => m !== userMessage)
        if (managed.lastMessageRole === 'user') managed.lastMessageRole = previousRole
        if (initialTitle !== undefined && managed.name === initialTitle) managed.name = undefined
        if (cancelPlan && !managed.pendingPlanExecution) managed.pendingPlanExecution = cancelPlan
        throw error
      }
      acceptSpan.mark('session.flushed')
      ackAccepted(userMessage.id, 'accepted')

      // Emit user_message event so UI can confirm the optimistic message
      this.sendEvent({
        type: 'user_message',
        sessionId,
        message: userMessage,
        status: 'accepted',
        optimisticMessageId: options?.optimisticMessageId
      }, managed.workspace.id)

      // AI generation will enhance the initial title later, but greetings and
      // acknowledgements keep the deterministic title to avoid a cold-path call.
      if (initialTitle !== undefined) {
        this.sendEvent({
          type: 'title_generated',
          sessionId,
          title: initialTitle,
        }, managed.workspace.id)

      }
    } else {
      if (cancelPlan) await this.updatePendingPlan(sessionId, current => {
        if (current.pendingPlanExecution === cancelPlan) clearPendingPlanExecution(current)
      })
      ackAccepted(generateMessageId(), 'hidden')
    }

    if (!acceptSpanEnded) {
      acceptSpan.setMetadata('status', 'continued')
      acceptSpan.end()
      acceptSpanEnded = true
    }

    // Evaluate auto-label rules against the user message (common path for both
    // fresh and queued messages). Scans regex patterns configured on labels,
    // then merges any new matches into the session's label array.
    if (!hideUserMessage) try {
      const labelTree = listLabels(managed.workspace.rootPath)
      const autoMatches = evaluateAutoLabels(message, labelTree)

      if (autoMatches.length > 0) {
        const existingLabels = managed.labels ?? []
        const newEntries = autoMatches
          .map(m => `${m.labelId}::${m.value}`)
          .filter(entry => !existingLabels.includes(entry))

        if (newEntries.length > 0) {
          managed.labels = [...existingLabels, ...newEntries]
          this.persistSession(managed)
          this.sendEvent({
            type: 'labels_changed',
            sessionId,
            labels: managed.labels,
          }, managed.workspace.id)
        }
      }
    } catch (e) {
      getSessionLog().warn(`Auto-label evaluation failed for session ${sessionId}:`, e)
    }

    managed.lastMessageAt = Date.now()
    managed.turnStartedAt = userMessage?.timestamp ?? Date.now()
    this.setProcessing(managed, true)
    managed.streamingText = ''
    managed.processingGeneration++
    managed.turnStartFinalMessageId = getLastFinalOutputMessageId(managed.messages)

    // Capture the generation to detect if a new request supersedes this one.
    // This prevents the finally block from clobbering state when a follow-up message arrives.
    managed.awaitingPlanDecision = false
    managed.drainingStop = false
    managed.turnStop = new AbortController()
    wireBrowserPaneTools(this.browserPaneManager, managed)
    const myGeneration = managed.processingGeneration
    this.queuedReplays.delete(managed)
    const previousTurn = this.turnDrains.get(managed)
    let finishTurn!: () => void
    const turnDrain = new Promise<void>(resolve => { finishTurn = resolve })
    this.turnDrains.set(managed, turnDrain)
    // Later sends may now queue, without waiting for this turn's model execution.
    releaseAdmission()
    const turnWatchdog = new TurnWatchdog({
      hardTimeoutMs: SESSION_TURN_HARD_TIMEOUT_MS,
      onTimeout: timeout => this.handleTurnWatchdogTimeout(sessionId, myGeneration, timeout),
    })
    turnWatchdog.start()

    // Pre-enable sources required by invoked skills (Issue #249)
    // This eliminates the two-turn penalty where the agent discovers missing sources at runtime.
    // Load only the invoked Skill instead of scanning every definition.
    if (options?.skillSlugs?.length) {
      try {
        const projectRoot = getResourceProjectRoot(managed.workspace)
        const skillCwd = managed.workingDirectory ?? projectRoot
        const requiredSources = new Set<string>()
        const { skills } = await loadPiSkillCatalog(skillCwd)
        const skillsBySlug = new Map(skills.map(skill => [skill.slug, skill]))
        for (const slug of options.skillSlugs) {
          const skill = skillsBySlug.get(slug)
          if (skill?.metadata.requiredSources) {
            for (const src of skill.metadata.requiredSources) {
              requiredSources.add(src)
            }
          }
        }

        if (requiredSources.size > 0) {
          const currentSlugs = new Set(managed.enabledSourceSlugs || [])
          const toEnable: string[] = []
          const skipped: string[] = []
          const candidateSlugs = Array.from(requiredSources)
          const loadedSources = getSourcesBySlugs(projectRoot, candidateSlugs, managed.workspace.id)
          const hostGrantedSlugs = loadedSources
            .filter(source => canAutoEnableSource(
              managed.workspace,
              managed.enabledSourceSlugs ?? [],
              source,
            ))
            .map(source => source.config.slug)
          const usableSources = new Set(
            loadedSources
              .filter(isSourceUsable)
              .map(source => source.config.slug)
          )

          for (const srcSlug of candidateSlugs) {
            if (currentSlugs.has(srcSlug)) continue
            if (usableSources.has(srcSlug) && hostGrantedSlugs.includes(srcSlug)) {
              toEnable.push(srcSlug)
            } else {
              skipped.push(srcSlug)
            }
          }

          if (skipped.length > 0) {
            getSessionLog().warn(`Skill requires sources that are unusable or not Host-granted: ${skipped.join(', ')}`)
          }

          if (toEnable.length > 0) {
            managed.enabledSourceSlugs = [...(managed.enabledSourceSlugs || []), ...toEnable]
            getSessionLog().info(`Pre-enabled sources for skill invocation: ${toEnable.join(', ')}`)
            this.persistSession(managed)
            this.sendEvent({
              type: 'sources_changed',
              sessionId,
              enabledSourceSlugs: managed.enabledSourceSlugs,
            }, managed.workspace.id)
          }
        }
      } catch (e) {
        getSessionLog().warn(`Failed to pre-enable skill sources for session ${sessionId}:`, e)
      }
    }

    // Start perf span for entire sendMessage flow
    const sendSpan = perf.span('session.sendMessage', { sessionId })

    try {
    const workspaceRootPath = managed.workspace.rootPath
    const projectRoot = getResourceProjectRoot(managed.workspace)
    const enabledSlugs = managed.enabledSourceSlugs ?? []
    const hasSources = enabledSlugs.length > 0

    // Load enabled sources up-front so we can refresh tokens BEFORE the runtime lease
    // runs its internal cold-session build. Otherwise that build sees stale tokens
    // and emits AUTH_REQUIRED, causing a brief "needs_auth" UI flicker before the
    // post-build refresh restores state (#710).
    const loadedSources: LoadedSource[] = hasSources
      ? getSourcesBySlugs(projectRoot, enabledSlugs, managed.workspace.id)
      : []
    const currentWorkspace = resolveRuntimeWorkspaceById(managed.workspace.id) ?? managed.workspace
    const sources = !isFreeConversationWorkspaceId(currentWorkspace.id)
      ? loadedSources.filter(source => isSourceHostGranted(currentWorkspace.defaultEnabledSourceRefs, source))
      : loadedSources

    if (sources.length > 0 && managed.tokenRefreshManager) {
      const refreshResult = await refreshExpiredCredentials(sources, managed.tokenRefreshManager)
      if (refreshResult.failedSources.length > 0) {
        getSessionLog().warn('[OAuth] Some sources failed token refresh:', refreshResult.failedSources.map(f => f.slug))
      }
      if (refreshResult.refreshedCount > 0) {
        sendSpan.mark('oauth.refreshed')
      }
    }

    releaseSessionOperation()

    // Claim the agent for the full source-setup and chat lifecycle. Its cold-session build at
    // ~L2956 now sees fresh tokens (or correctly-needs_auth failed sources, since
    // ensureFreshToken mirrors the disk write to source.config in-memory).
    // The previous iterator may still be releasing its runtime lease.
    await previousTurn
    const workspaceBrief = isFreeConversationWorkspaceId(managed.workspace.id)
      ? undefined
      : await this.workspaceFreshness.brief(sessionId, workspaceRootPath)
    if (managed.processingGeneration !== myGeneration || !managed.isProcessing) return
    await this.withAgentRuntimeLease(managed, async agent => {
    sendSpan.mark('agent.facade.ready')

    // Always set all sources for context (even if none are enabled), including built-ins
    const allSources = loadAllSources(projectRoot, managed.workspace.id)
    agent.setAllSources(allSources)
    sendSpan.mark('sources.loaded')

    // Apply source servers if any are enabled
    if (hasSources) {
      const sessionPath = getSessionStoragePath(workspaceRootPath, sessionId)
      // Single fresh build — tokens already refreshed above.
      const { mcpServers, apiServers, errors, resolvedSources } = await buildServersFromSources(
        sources,
        sessionPath,
        managed.tokenRefreshManager,
        agent.getSummarizeCallback(),
        currentWorkspace,
      )
      if (errors.length > 0) {
        getSessionLog().warn(`Source build errors:`, errors)
      }

      const mcpCount = Object.keys(mcpServers).length
      const apiCount = Object.keys(apiServers).length
      if (mcpCount > 0 || apiCount > 0 || enabledSlugs.length > 0) {
        const usableSources = resolvedSources.filter(isSourceUsable)
        const intendedSlugs = usableSources.map(s => s.config.slug)
        await agent.setSourceServers(mcpServers, apiServers, intendedSlugs)
        await agent.applyBridgeUpdates({ sessionPath, enabledSources: usableSources, mcpServers, sessionId, workspaceRootPath, context: 'send message' })
        getSessionLog().info(`Applied ${mcpCount} MCP + ${apiCount} API sources to session ${sessionId} (${allSources.length} total)`)
      }
      sendSpan.mark('servers.applied')
    }

      if (managed.stopRequested || this.turnHasEnded(managed, myGeneration)) return
      getSessionLog().info('Starting chat', {
        sessionId,
        workspaceId: managed.workspace.id,
        messageLength: message.length,
        attachmentCount: attachments?.length ?? 0,
        storedAttachmentCount: storedAttachments?.length ?? 0,
        model: agent.getModel(),
      })

      // Process the message through the agent
      getSessionLog().info('Calling agent.chat()...')
      if (attachments?.length) {
        getSessionLog().info('Attachments:', attachments.length)
      }

      // Keep the rule stable; only the current turn's interruption fact expires.
      const turnPolicies = ['When current turn data reports previous_response_interrupted as true, the previous assistant response was interrupted by the user and may be incomplete. Do not repeat or continue the interrupted response unless asked. Focus on the new request.']
      const interruptionContext = managed.wasInterrupted
        ? '<previous_response_interrupted>true</previous_response_interrupted>'
        : undefined
      managed.wasInterrupted = false
      turnPolicies.push('When current turn data contains <workspace-brief>, the listed files changed outside this conversation. Before editing any listed file, read its latest content first.')

      const messageBackendContext = resolveBackendContext({
        sessionConnectionSlug: managed.llmConnection,
        workspaceDefaultConnectionSlug: loadWorkspaceConfig(workspaceRootPath)?.defaults?.defaultLlmConnection,
        managedModel: managed.model,
      })
      const modelInputAttachments = filterAttachmentsForModelInput(
        attachments,
        messageBackendContext.connection,
        messageBackendContext.resolvedModel,
      )
      if (modelInputAttachments.omittedImages.length > 0) {
        const omittedNames = modelInputAttachments.omittedImages.map(a => a.name).join(', ')
        getSessionLog().info(`Omitting ${modelInputAttachments.omittedImages.length} image attachment(s) from model input for ${messageBackendContext.resolvedModel}: ${omittedNames}`)
        this.sendEvent({
          type: 'info',
          sessionId,
          message: `Image attachment${modelInputAttachments.omittedImages.length === 1 ? '' : 's'} not sent because image input is disabled for ${messageBackendContext.resolvedModel}.`,
          level: 'warning',
        }, managed.workspace.id)
      }

      sendSpan.mark('chat.starting')
      const userIteration = managed.messages.filter(message => message.role === 'user').length
      const productUserIndex = userMessage
        ? managed.messages.findIndex(entry => entry.id === userMessage.id)
        : -1
      const hasPriorUserMessage = productUserIndex > 0 && managed.messages
        .slice(0, productUserIndex)
        .some(entry => entry.role === 'user')
      const precedingPersistedMessageId = [...managed.messages.slice(0, productUserIndex)]
        .reverse()
        .find(entry => entry.role !== 'status')?.id ?? null
      const rewindBoundary = {
        ...(userMessage ? { visibleUserMessageId: userMessage.id } : {}),
        retainThroughMessageId: userMessage
          ? (hasPriorUserMessage ? precedingPersistedMessageId : null)
          : ([...managed.messages].reverse().find(entry => entry.role !== 'status')?.id ?? null),
        ...(userMessage ? { draftText: message } : {}),
      }
      managed.turnAgent = agent
      const chatIterator = agent.chat(message, modelInputAttachments.attachments, {
        oneTimeContext: [interruptionContext, options?.oneTimeContext, workspaceBrief]
          .map(context => context?.trim())
          .filter(Boolean)
          .join('\n\n') || undefined,
        turnPolicy: turnPolicies.join('\n\n'),
        userIteration,
        rewindBoundary,
      })
      getSessionLog().info('Got chat iterator, starting iteration...')

      let hasMarkedFirstAgentEvent = false
      for await (const event of chatIterator) {
        if (!hasMarkedFirstAgentEvent && event.type !== 'activity') {
          sendSpan.mark('agent.first_event')
          hasMarkedFirstAgentEvent = true
        }
        if (turnWatchdog.getTimeout()) {
          getSessionLog().info('Dropping agent event after turn watchdog timeout', { sessionId, eventType: event.type })
          break
        }
        if (managed.processingGeneration !== myGeneration) {
          getSessionLog().info('Dropping stale agent event after newer generation started', { sessionId, eventType: event.type })
          break
        }
        // Log events (skip noisy text_delta and activity)
        if (event.type !== 'text_delta' && event.type !== 'activity') {
          if (event.type === 'tool_start') {
            getSessionLog().info(`tool_start: ${event.toolName} (${event.toolUseId})`)
          } else if (event.type === 'tool_result') {
            getSessionLog().info(`tool_result: ${event.toolUseId} isError=${event.isError}`)
          } else {
            getSessionLog().info('Got event:', event.type)
          }
        }

        // Process the event first
        await this.processEvent(managed, event, compactPlan)

        // Fallback: Capture SDK session ID if the onSdkSessionIdUpdate callback didn't fire.
        // Primary capture happens in getOrCreateAgent() via onSdkSessionIdUpdate callback,
        // which immediately flushes to disk. This fallback handles edge cases where the
        // callback might not fire (e.g., SDK version mismatch, callback not supported).
        if (!managed.sdkSessionId) {
          const sdkId = agent.getSessionId()
          if (sdkId) {
            managed.sdkSessionId = sdkId
            getSessionLog().info(`Captured SDK session ID via fallback: ${sdkId}`)
            // Also flush here since we're in fallback mode
            this.persistSession(managed)
            sessionPersistenceQueue.flush(managed.id)
          }
        }

        // Handle complete event - SDK always sends this (even after interrupt)
        // This is the central place where processing ends
        if (event.type === 'complete') {
          // A timeout may already have finished cleanup.
          if (!managed.isProcessing) {
            getSessionLog().info('Chat completed after explicit handoff/stop; skipping normal completion handling')
            sendSpan.mark('chat.complete.already_stopped')
            sendSpan.end()
            return
          }

          getSessionLog().info('Chat completed via complete event')

          // Check if we got an assistant response in this turn
          // If not, the SDK may have hit context limits or other issues
          const lastReply = managed.messages.findLast(m =>
            m.role === 'plan' || (m.role === 'assistant' && !m.isIntermediate)
          )
          const lastUserMsg = managed.messages.findLast(m => m.role === 'user' && !m.isQueued)

          // If the last user message is newer than any assistant response, we got no reply
          // This can happen due to context overflow or API issues
          if (lastUserMsg && (!lastReply || lastUserMsg.timestamp > lastReply.timestamp)) {
            getSessionLog().warn(`Session ${sessionId} completed without assistant response - possible context overflow or API issue`)

            // A provider failure is already persisted by the typed/plain error
            // event. Do not append the status-only diagnostic a second time.
            const hasTurnError = managed.messages.some(message =>
              message.role === 'error' && message.timestamp >= lastUserMsg.timestamp,
            )

            // Check if there's a captured API error that explains the silent failure.
            // Pass explicit session path to avoid reading from the wrong session
            // (_sessionDir singleton can be clobbered by concurrent sessions).
            const sessionErrorPath = getSessionStoragePath(managed.workspace.rootPath, managed.id)
            const apiError = getLastApiError(sessionErrorPath)

            if (!hasTurnError && apiError && apiError.status === 400) {
              const isImageError = apiError.message?.includes('image exceeds')

              const errorMessage: Message = {
                id: generateMessageId(),
                role: 'error',
                content: apiError.message,
                timestamp: this.monotonic(),
                errorCode: isImageError ? 'image_too_large' : 'invalid_request',
                errorTitle: isImageError ? 'Image Too Large' : 'Invalid Request',
                errorDetails: isImageError
                  ? ['An image in the conversation exceeds the 5 MB API limit.',
                     'This session cannot recover — the image is embedded in the history.',
                     'Please start a new session to continue.']
                  : [apiError.message],
                errorCanRetry: false,
              }
              managed.messages.push(errorMessage)
              this.sendEvent({
                type: 'typed_error',
                sessionId,
                error: {
                  code: isImageError ? 'image_too_large' as const : 'invalid_request' as const,
                  title: errorMessage.errorTitle!,
                  message: apiError.message,
                  actions: [],
                  canRetry: false,
                  details: errorMessage.errorDetails,
                },
              }, managed.workspace.id)
            }
          }

          if (event.usage) sendSpan.setMetadata('usage', event.usage)
          sendSpan.mark('chat.complete')
          const saved = await this.onProcessingStopped(sessionId, 'complete', myGeneration, event.status === 'completed')
          if (saved) sendSpan.mark('session.flushed')
          sendSpan.end()
          return  // Exit function, skip finally block (onProcessingStopped handles cleanup)
        }

        // NOTE: We no longer break early on !isProcessing or stopRequested.
        // After soft interrupt (forceAbort), the backend sets turnComplete=true which causes
        // the generator to yield remaining queued events and then complete naturally.
        // This ensures we don't lose in-flight messages.
      }

      // Loop exited - either via complete event (normal) or generator ended after soft interrupt
      if (turnWatchdog.getTimeout()) {
        getSessionLog().info('Chat loop exited after turn watchdog timeout')
        sendSpan.mark('chat.timeout')
        sendSpan.end()
      } else if (!managed.isProcessing) {
        getSessionLog().info('Chat loop exited after explicit handoff/stop')
        sendSpan.mark('chat.exit.already_stopped')
        sendSpan.end()
      } else if (managed.stopRequested) {
        getSessionLog().info('Chat loop completed after stop request - events drained successfully')
        await this.onProcessingStopped(sessionId, 'interrupted', myGeneration)
      } else {
        getSessionLog().info('Chat loop exited unexpectedly')
      }
    })
    } catch (error) {
      if (managed.processingGeneration !== myGeneration) return
      const reason = error instanceof Error ? error.cause as AbortReason | undefined : undefined
      const isAbortError = managed.stopRequested || (error instanceof Error && (
        error.name === 'AbortError' || Object.values(AbortReason).includes(reason as AbortReason)
      ))

      if (isAbortError) {
        getSessionLog().info(`Chat aborted (reason: ${reason || 'unknown'})`)
        sendSpan.mark('chat.aborted')
        sendSpan.setMetadata('abort_reason', reason || 'unknown')
        sendSpan.end()

        await this.onProcessingStopped(sessionId, 'interrupted', myGeneration)
      } else {
        getSessionLog().error('Error in chat:', error)
        getSessionLog().error('Error message:', error instanceof Error ? error.message : String(error))
        getSessionLog().error('Error stack:', error instanceof Error ? error.stack : 'No stack')

        // Report chat/SDK errors via runtime hooks (Electron can forward to Sentry)
        getSessionRuntimeHooks().captureException(error, { errorSource: 'chat', sessionId })

        sendSpan.mark('chat.error')
        sendSpan.setMetadata('error', error instanceof Error ? error.message : String(error))
        sendSpan.end()
        if (isManagedAccessRefreshError(error) && isManagedDefaultGatewayConnection(resolveManagedConnectionSlug(managed))) {
          if (this.turnHasEnded(managed, myGeneration)) {
            // A stop's timeout fallback can finish (or be finishing) the turn while renewal is pending.
            getSessionLog().info('Skipping managed access recovery for a turn that already stopped')
          } else {
            // Pre-send capability renewal failed before any model call: same recovery as a gateway rejection.
            this.recordTypedError(managed, presentManagedAccessRecovery(error.recovery, {
              renewal: { recovery: error.recovery, reason: error.reason, correlationId: error.correlationId },
            }))
          }
        } else {
          this.sendEvent({
            type: 'error',
            sessionId,
            error: error instanceof Error ? error.message : 'Unknown error'
          }, managed.workspace.id)
        }
        // Handle error via centralized handler
        if (managed.isProcessing) await this.onProcessingStopped(sessionId, 'error', myGeneration)
      }
    } finally {
      turnWatchdog.stop()
      finishTurn()
      if (this.turnDrains.get(managed) === turnDrain) this.turnDrains.delete(managed)
      // Only handle cleanup for unexpected exits (loop break without complete event)
      // Normal completion returns early after calling onProcessingStopped
      // Errors are handled in catch block
      if (managed.isProcessing && managed.processingGeneration === myGeneration) {
        getSessionLog().info('Finally block cleanup - unexpected exit')
        sendSpan.mark('chat.unexpected_exit')
        sendSpan.end()
        await this.onProcessingStopped(sessionId, 'interrupted', myGeneration)
      }
    }

    // Title inference shares the same runtime lease, so start it only after
    // the interactive turn releases ownership of the Pi runtime.
    if (titleMessageToGenerate && !managed.runtimeState && resolveManagedConnectionSlug(managed) !== CHATGPT_PLAN_CONNECTION_SLUG) {
      void this.generateTitle(managed, titleMessageToGenerate)
    }
    } finally {
      if (resolveQueuedPublication) {
        this.queuedMessagePublications.delete(managed)
        // Wake Stop waiters before releasing admission to completion or another send.
        resolveQueuedPublication()
      }
      releaseAdmission?.()
      releaseSessionOperation()
    }
  }

  async cancelProcessing(sessionId: string, silent = false): Promise<void> {
    const managed = this.sessions.get(sessionId)
    // A continuation being admitted is not processing yet, but Stop must still withdraw it.
    if (managed?.isProcessing || this.browserTakeoverTurns.get(sessionId)?.returning) this.cancelBrowserContinuation(sessionId)
    if (!managed || (!managed.isProcessing && !this.failedQueueStops.has(managed))) return
    const generation = managed.processingGeneration
    let publication: Promise<void> | undefined
    while ((publication = this.queuedMessagePublications.get(managed))) {
      await publication
      if (this.sessions.get(sessionId) !== managed || managed.processingGeneration !== generation) return
    }
    const failedStop = this.failedQueueStops.get(managed)
    if (!managed.isProcessing && !failedStop) return

    // Reserve publication before completion can dispatch the queue. Completion
    // may already be waiting for send admission behind the last queued write.
    const release = this.beginSessionOperationLease(managed)
    const stopPublication = Promise.withResolvers<void>()
    this.queuedMessagePublications.set(managed, stopPublication.promise)
    try {
      if (!failedStop) this.requestTurnStop(managed, generation, silent ? AbortReason.Redirect : AbortReason.UserStop)
      await this.commitStop(managed, failedStop?.silent ?? silent)
    } finally {
      this.queuedMessagePublications.delete(managed)
      stopPublication.resolve()
      release()
    }
  }

  private async commitStop(managed: ManagedSession, silent: boolean): Promise<void> {
    const sessionId = managed.id
    getSessionLog().info('Cancelling processing for session:', sessionId, silent ? '(silent)' : '')

    const queue = managed.messageQueue
    const queuedTexts = queue.map(entry => entry.message)
    const stoppedQueue: Message[] = []
    // Hold stopped messages in the transcript store until the desktop saves its draft.
    // They are no longer eligible for dispatch, including after Host restart.
    if (!silent && queue.length > 0) {
      const messagesById = new Map(managed.messages.map(message => [message.id, message]))
      for (const entry of queue) {
        const queued = entry.messageId ? messagesById.get(entry.messageId) : undefined
        stoppedQueue.push({
          ...(queued ?? {
            id: entry.messageId ?? generateMessageId(),
            role: 'user',
            content: entry.message,
            timestamp: this.monotonic(),
            attachments: entry.storedAttachments,
          }),
          isQueued: true,
          isStoppedQueue: true,
        })
      }
    }
    const interruptedMessage: Message | undefined = silent ? undefined : {
      id: generateMessageId(),
      role: 'info',
      content: 'Response interrupted',
      timestamp: this.monotonic(),
      interruptReason: AbortReason.UserStop,
    }
    const cancelCompaction = !silent && managed.pendingPlanExecution?.awaitingCompaction
    if (cancelCompaction) clearPendingPlanExecution(managed)
    const retrying = this.failedQueueStops.has(managed)
    if (queue.length > 0 || retrying || cancelCompaction) {
      try {
        await this.persistence.commitQueueStop(managed, stoppedQueue, interruptedMessage)
        this.unsavedSessionSnapshots.delete(managed)
      } catch (error) {
        this.unsavedSessionSnapshots.add(managed)
        this.failedQueueStops.set(managed, { silent })
        if (!retrying) {
          this.sendEvent({
            type: 'error',
            sessionId,
            error: 'Could not save the stopped queue. Your queued messages are still in memory. Check available disk space and try sending again to recover them.',
          }, managed.workspace.id)
        }
        throw error
      }
    } else if (interruptedMessage) {
      managed.messages.push(interruptedMessage)
    }

    this.failedQueueStops.delete(managed)

    // Publish feedback and release the queue writer now. onProcessingStopped
    // keeps the session busy until Pi settles, so later sends can persist safely.
    managed.drainingStop = true

    // Only show "Response interrupted" message when user explicitly clicked Stop
    // Silent mode is used when redirecting (sending new message while processing)
    if (interruptedMessage) {
      this.sendEvent({
        type: 'interrupted',
        sessionId,
        message: interruptedMessage,
        ...(stoppedQueue.length > 0 ? { stoppedQueue } : {}),
      }, managed.workspace.id)
    } else {
      // Still send interrupted event but without the message (for UI state update)
      this.sendEvent({
        type: 'interrupted',
        sessionId,
        // Include queued texts so the UI can restore them to the input field
        ...(queuedTexts.length > 0 ? { queuedMessages: queuedTexts } : {}),
      }, managed.workspace.id)
    }
  }

  private requestTurnStop(managed: ManagedSession, generation: number, reason: AbortReason): void {
    const sessionId = managed.id
    // Abort immediately, then let the generator drain its remaining events.
    managed.stopRequested = true
    managed.wasInterrupted = true
    managed.turnInterruptReason = reason
    this.ensureStopDrainWaiter(managed, generation)
    this.turnActivity.apply(managed, { type: 'stop_requested' })
    managed.agent?.forceAbort(reason)
    this.stopBrowserSteps(managed)
    this.cancelPendingUserQuestionsForSession(sessionId)

    // Safety timeout: if event loop doesn't complete within 5 seconds, force cleanup
    // This handles cases where the generator gets stuck
    this.clearStopTimer(managed)
    const timer = setTimeout(() => {
      if (managed.processingGeneration === generation && managed.stopRequested && managed.isProcessing) {
        getSessionLog().warn('Generator did not complete after stop request, forcing cleanup')
        void this.onProcessingStopped(sessionId, 'timeout', generation).catch(error => {
          getSessionLog().error('Failed to stop processing after cancel timeout:', error)
        })
      }
    }, 5000)
    timer.unref()
    this.stopTimers.set(managed, timer)

    // NOTE: We don't clear isProcessing or send complete event here anymore.
    // The event loop will drain remaining events and call onProcessingStopped when done.
  }

  /**
   * Pi settles only after its running tool returns, so end the browser step as well. Call this after the
   * abort is sent: the step's result must not reach Pi first and start another model call.
   * A step that cannot be taken back still holds the turn, and the page says that it is stopping.
   */
  private stopBrowserSteps(managed: ManagedSession): void {
    managed.turnStop?.abort()
    this.browserPaneManager?.markAgentControlStopping(managed.id)
  }

  async sendQueuedMessageNow(sessionId: string, messageId: string, desktopClient?: boolean): Promise<void> {
    await this.withQueuedMessageAdmission(sessionId, managed => {
      if (!desktopClient && resolveManagedConnectionSlug(managed) === CHATGPT_PLAN_CONNECTION_SLUG) {
        throw new Error(CHATGPT_PLAN_INTERACTIVE_ONLY)
      }
      if (this.failedQueueStops.has(managed)) throw new Error('The stopped queue must be saved before sending queued messages')
      const queuedIndex = managed.messageQueue.findIndex(entry => entry.messageId === messageId)
      if (queuedIndex < 0) {
        throw new Error(`Queued message ${messageId} not found`)
      }

      const [selected] = managed.messageQueue.splice(queuedIndex, 1)
      if (!selected) {
        throw new Error(`Queued message ${messageId} not found`)
      }
      managed.awaitingPlanDecision = false
      managed.messageQueue.unshift(selected)
      this.persistSession(managed)

      if (!managed.isProcessing) {
        this.processNextQueuedMessage(sessionId)
        return
      }

      getSessionLog().info('Sending queued message now:', {
        sessionId,
        messageId,
        queueLength: managed.messageQueue.length,
      })

      managed.stopRequested = true
      managed.wasInterrupted = true
      managed.turnInterruptReason = AbortReason.Redirect
      const generation = managed.processingGeneration
      this.ensureStopDrainWaiter(managed, generation)
      this.turnActivity.apply(managed, { type: 'stop_requested' })

      if (managed.agent) {
        managed.agent.forceAbort(AbortReason.Redirect)
      }
      this.stopBrowserSteps(managed)

      this.sendEvent({
        type: 'interrupted',
        sessionId,
        reason: 'queued_handoff',
      }, managed.workspace.id)

      this.clearStopTimer(managed)
      const timer = setTimeout(() => {
        if (managed.processingGeneration === generation && managed.stopRequested && managed.isProcessing) {
          getSessionLog().warn('Generator did not complete after queued send-now request, forcing cleanup')
          void this.onProcessingStopped(sessionId, 'timeout', generation).catch(error => {
            getSessionLog().error('Failed to stop queued processing after timeout:', error)
          })
        }
      }, 5000)
      timer.unref()
      this.stopTimers.set(managed, timer)
    })
  }

  async removeQueuedMessage(sessionId: string, messageId: string, activeOnly = false): Promise<void> {
    await this.withQueuedMessageAdmission(sessionId, async managed => {
      const queuedIndex = managed.messageQueue.findIndex(entry => entry.messageId === messageId)
      // Editing only owns an active entry. If Stop retained it in the meantime,
      // leave it available to the stopped-message recovery path.
      if (queuedIndex < 0 && (activeOnly || !managed.messages.some(message => message.id === messageId && message.isStoppedQueue))) {
        throw new Error(`Queued message ${messageId} not found`)
      }

      const publication = Promise.withResolvers<void>()
      this.queuedMessagePublications.set(managed, publication.promise)
      try {
        await this.persistence.commitQueuedRemoval(managed, messageId, queuedIndex)
      } catch (error) {
        this.unsavedSessionSnapshots.add(managed)
        throw error
      } finally {
        this.queuedMessagePublications.delete(managed)
        // Stop restores the messages still queued after the removal settles.
        publication.resolve()
      }

      this.sendEvent({
        type: 'queued_message_removed',
        sessionId,
        messageId,
      }, managed.workspace.id)
    })
  }

  private async withQueuedMessageAdmission(
    sessionId: string,
    work: (managed: ManagedSession) => void | Promise<void>,
  ): Promise<void> {
    await this.withRequiredSessionOperation(sessionId, async managed => {
      await this.ensureMessagesLoaded(managed)
      // A replay must retain ownership of its staged head until the write settles.
      const release = await this.agentLease.acquireSendAdmission(sessionId)
      try {
        let publication: Promise<void> | undefined
        while ((publication = this.queuedMessagePublications.get(managed))) await publication
        await work(managed)
      } finally {
        release()
      }
    })
  }

  /**
   * Central handler for when processing stops (any reason).
   * Single source of truth for cleanup and queue processing.
   *
   * @param sessionId - The session that stopped processing
   * @param reason - Why processing stopped ('complete' | 'interrupted' | 'error')
   * @param completed - Whether the turn ended with a complete reply
   */
  private async onProcessingStopped(
    sessionId: string,
    reason: 'complete' | 'interrupted' | 'error' | 'timeout',
    generation: number,
    completed = false,
  ): Promise<boolean | undefined> {
    const managed = this.sessions.get(sessionId)
    if (!managed || !managed.isProcessing || managed.processingGeneration !== generation
      || this.stoppingGenerations.get(managed) === generation) return
    this.stoppingGenerations.set(managed, generation)
    this.clearStopTimer(managed)
    let releaseAdmission: (() => void) | undefined
    try {
      getSessionLog().info(`Processing stopped for session ${sessionId}: ${reason}`)
      // The 5s generator fallback and hard watchdog can beat Pi's abort
      // deadline. Keep new sends queued until settlement or confirmed exit.
      const pending = managed.agent?.waitForNativeTurn?.()
      if (pending) {
        await pending
        if (this.sessions.get(sessionId) !== managed || managed.processingGeneration !== generation) return
      }
      // Whatever the stop reason, the agent may have written files during the turn.
      if (!isFreeConversationWorkspaceId(managed.workspace.id)) {
        void this.workspaceFreshness.checkpoint(sessionId, managed.workspace.rootPath)
      }

      let wasStopped = managed.stopRequested
      managed.stopRequested = false

      const turnStartFinalMessageId = managed.turnStartFinalMessageId
      managed.turnStartFinalMessageId = undefined

      // Clear agent control overlay between turns. The session keeps browser
      // ownership (boundSessionId) — only the visual overlay is removed.
      // Full unbind happens below when the queue is empty (session truly done).
      if (this.browserPaneManager) {
        await this.browserPaneManager.clearVisualsForSession(sessionId)
        if (managed.processingGeneration !== generation) return
      }

      // Handle unread state based on whether user is viewing this session
      //    This is the explicit state machine for NEW badge:
      //    - If user is viewing: mark as read (they saw it complete)
      //    - If user is NOT viewing: mark as unread (they have new content)
      //    IMPORTANT: only apply this when the turn produced a NEW final output.
      const isViewing = this.isSessionBeingViewed(sessionId, managed.workspace.id)
      const currentFinalMessageId = getLastFinalOutputMessageId(managed.messages)
      const didReceiveNewFinalOutput = !!currentFinalMessageId && currentFinalMessageId !== turnStartFinalMessageId

      if (reason === 'complete' && didReceiveNewFinalOutput) {
        if (isViewing) {
          // User is watching - mark as read immediately
          await this.markSessionRead(sessionId)
          if (managed.processingGeneration !== generation) return
        } else {
          // User is not watching - mark as unread for NEW badge
          if (!managed.hasUnread) {
            managed.hasUnread = true
            this.emitUnreadSummaryChanged()
          }
        }
      }

      // Keep accepting queued sends during async cleanup above, then serialize
      // the final snapshot and replay decision with send admission.
      releaseAdmission = await this.agentLease.acquireSendAdmission(sessionId)
      let publication: Promise<void> | undefined
      while ((publication = this.queuedMessagePublications.get(managed))) await publication
      if (this.sessions.get(sessionId) !== managed || managed.processingGeneration !== generation || !managed.isProcessing) return
      let saved = false
      try {
        if (reason === 'complete' && managed.systemPromptPreset === 'mini' && managed.sessionStatus !== 'done') {
          await this.setSessionStatus(sessionId, 'done')
          if (managed.processingGeneration !== generation) return
        }
        if (managed.pendingExternalMetadata) {
          const pendingHeader = readSessionHeader(getSessionFilePath(managed.workspace.rootPath, managed.id))
            ?? managed.pendingExternalMetadata
          managed.pendingExternalMetadata = undefined
          getSessionLog().info(`Applying deferred external metadata for session ${sessionId} after processing stop`)
          this.applyExternalSessionMetadata(managed, pendingHeader)
        }
        while ((publication = this.queuedMessagePublications.get(managed))) await publication
        // Stop has published its notice by now, so the record can go on it. On Host
        // exit the turn usually settles here, before shutdown() can write a notice.
        if (completed) managed.turnInterruptReason = undefined
        if (managed.turnInterruptReason === AbortReason.AppExit) this.commitShutdownTranscript(managed)
        this.recordUnfinishedTurn(managed)
        if (!this.failedQueueStops.has(managed)) {
          this.persistSession(managed)
          await this.flushSession(sessionId)
          while ((publication = this.queuedMessagePublications.get(managed))) await publication
        }
        // Retry the queue transition with the final transcript. An ordinary
        // completion snapshot would leave the stopped messages replayable on restart.
        if (this.failedQueueStops.has(managed)) await this.cancelProcessing(sessionId)
        this.unsavedSessionSnapshots.delete(managed)
        saved = true
      } catch (error) {
        this.unsavedSessionSnapshots.add(managed)
        getSessionLog().error(`Failed to save completed turn for session ${sessionId}:`, error)
      }

      while ((publication = this.queuedMessagePublications.get(managed))) await publication
      if (this.sessions.get(sessionId) !== managed || managed.processingGeneration !== generation) return
      // Stop can also begin during the completion write. Let it publish before
      // deciding whether the remaining queue is eligible for replay.
      wasStopped ||= managed.stopRequested
      managed.stopRequested = false
      managed.drainingStop = false
      managed.turnStartedAt = undefined
      managed.turnAgent = undefined
      managed.turnInterruptReason = undefined
      this.setProcessing(managed, false)
      saved &&= !this.unsavedSessionSnapshots.has(managed)
      const failedStop = this.failedQueueStops.has(managed)
      const holdQueue = managed.awaitingPlanDecision && managed.messageQueue.length > 0
      if (saved && !failedStop && !holdQueue && managed.messageQueue.length > 0) {
        // Has queued messages - process next
        this.processNextQueuedMessage(sessionId)
      } else {
        // Session is truly done — release browser ownership.
        // The window stays alive (hidden) and becomes reusable by future sessions.
        // On the next turn, getOrCreateForSession() will re-bind it.
        if (this.browserPaneManager) {
          this.browserPaneManager.unbindAllForSession(sessionId)
        }

        if (!saved && !failedStop) {
          this.sendEvent({
            type: 'error',
            sessionId,
            error: 'Could not save the session. The reply and queued messages are still in memory. Check available disk space and try sending again.',
          }, managed.workspace.id)
        }
        // Emit complete to UI (include tokenUsage and hasUnread for state updates).
        this.sendEvent({
          type: 'complete',
          sessionId,
          tokenUsage: managed.tokenUsage,
          turnMetrics: managed.pendingTurnMetrics
            ? Array.from(managed.pendingTurnMetrics, ([messageId, metrics]) => ({ messageId, metrics }))
            : undefined,
          hasUnread: managed.hasUnread,  // Propagate unread state to renderer
          ...((!saved || failedStop || holdQueue) && {
            pendingQueuedMessageIds: managed.messageQueue.flatMap(entry => entry.messageId ? [entry.messageId] : []),
          }),
        }, managed.workspace.id)
        managed.pendingTurnMetrics = undefined
        if (saved && completed && !wasStopped && didReceiveNewFinalOutput && isViewing && !managed.hidden) {
          const reply = managed.messages.findLast(message => message.id === currentFinalMessageId)
          if (reply?.role === 'assistant' && reply.content.trim()) {
            void this.publishNextMessageSuggestion(managed, generation, reply.id)
          }
        }
      }
      return saved
    } finally {
      if (this.stoppingGenerations.get(managed) === generation) this.stoppingGenerations.delete(managed)
      this.resolveStopDrainWaiter(managed, generation)
      releaseAdmission?.()
    }
  }

  private async publishNextMessageSuggestion(
    managed: ManagedSession,
    generation: number,
    replyId: string,
  ): Promise<void> {
    const epoch = managed.runtimeEpoch
    const isCurrent = () => !this.shuttingDown
      && this.sessions.get(managed.id) === managed
      && !managed.runtimeState && managed.runtimeEpoch === epoch
      && !managed.isProcessing && managed.processingGeneration === generation
      && this.isSessionBeingViewed(managed.id, managed.workspace.id)
      // A new user message is appended before its durable acceptance claims a generation.
      && managed.messages.findLast(message => message.role === 'user' || message.role === 'error'
        || message.role === 'plan' || (message.role === 'assistant' && !message.isIntermediate))?.id === replyId

    if (!isCurrent() || resolveManagedConnectionSlug(managed) === CHATGPT_PLAN_CONNECTION_SLUG) return
    try {
      const text = await this.withAgentRuntimeLease(managed, async agent =>
        isCurrent() ? suggestNextMessage(managed.messages, request => agent.queryLlm(request)) : undefined
      )
      if (text && isCurrent()) {
        this.sendEvent({
          type: 'next_message_suggested',
          sessionId: managed.id,
          suggestion: { replyId, text },
        }, managed.workspace.id)
      }
    } catch {
      // A secondary inference failure must not change the finished chat turn.
      getSessionLog().debug('Next message suggestion unavailable', { sessionId: managed.id })
    }
  }

  /**
   * Process the next message in the queue.
   * Called by onProcessingStopped when queue has messages.
   */
  private processNextQueuedMessage(sessionId: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed || this.shuttingDown || managed.runtimeState || managed.isProcessing || managed.awaitingPlanDecision
      || this.queuedReplays.has(managed) || this.failedQueueStops.has(managed) || managed.messageQueue.length === 0) return
    const replay = {}
    this.queuedReplays.set(managed, replay)

    const next = managed.messageQueue[0]!
    getSessionLog().info('replay queued', {
      sessionId,
      messageId: next.messageId,
      queueLength: managed.messageQueue.length,
    })

    // sendMessage acquires the freshness lease synchronously before its first await.
    let superseded = false
    void this.sendMessage(
        sessionId,
        next.message,
        next.attachments,
        next.storedAttachments,
        next.options,
        next.messageId ?? null,
      ).catch(err => {
        if (err instanceof QueuedReplaySupersededError) {
          superseded = true
          return
        }
        getSessionLog().error('replay failed', {
          sessionId,
          messageId: next.messageId,
          error: err instanceof Error ? err.message : String(err),
        })
        // Report queued message failures via runtime hooks
        getSessionRuntimeHooks().captureException(err, { errorSource: 'chat-queue', sessionId })
        // Surface a typed error so the UI can show a clear, actionable banner
        // instead of a generic "Unknown error" (#616).
        this.sendEvent({
          type: 'typed_error',
          sessionId,
          error: {
            code: 'queued_message_replay_failed',
            title: 'Queued message could not be sent',
            message: 'The queued message could not start. After resolving the error, send another message to resume the queue.',
            actions: [],
            canRetry: false,
            originalError: err instanceof Error ? err.message : String(err),
          },
        }, managed.workspace.id)
      }).finally(() => {
        if (this.queuedReplays.get(managed) !== replay) return
        this.queuedReplays.delete(managed)
        // A queue command admitted ahead of this replay may have changed its head.
        if (superseded) this.processNextQueuedMessage(sessionId)
      })
  }

  async killShell(sessionId: string, shellId: string): Promise<{ success: boolean; error?: string }> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      return { success: false, error: 'Session not found' }
    }

    getSessionLog().info(`Killing shell ${shellId} for session: ${sessionId}`)

    // Try to kill the actual process using the stored command
    const command = managed.backgroundShellCommands.get(shellId)
    if (command) {
      try {
        const { execFile } = await import('node:child_process')
        const { promisify } = await import('node:util')
        const run = promisify(execFile)

        // pgrep interprets its pattern as an extended regular expression.
        const escapedCommand = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

        getSessionLog().info(`Attempting to kill process with command: ${command.slice(0, 100)}...`)

        const { stdout } = await run('pgrep', ['-f', '--', escapedCommand]).catch(error => {
          if (error.code === 1) return { stdout: '' } // No matches
          throw error
        })
        for (const line of stdout.split('\n')) {
          const pid = Number(line)
          if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue
          try {
            process.kill(pid, 'SIGTERM')
          } catch (error) {
            getSessionLog().warn(`Failed to kill process ${pid}: ${error}`)
          }
        }
      } catch (err) {
        getSessionLog().error(`Error killing shell process: ${err}`)
      } finally {
        managed.backgroundShellCommands.delete(shellId)
      }
    } else {
      getSessionLog().warn(`No command stored for shell ${shellId}, cannot kill process`)
    }

    // Always emit shell_killed to remove from UI regardless of process kill success
    this.sendEvent({
      type: 'shell_killed',
      sessionId,
      shellId,
    }, managed.workspace.id)

    return { success: true }
  }

  /**
   * Get output from a background task
   *
   * Looks up the output file stored when a task_completed event was received,
   * reads its contents, and returns them. Falls back to the SDK-provided summary
   * if the file cannot be read.
   *
   * @param taskId - The task or shell ID
   * @returns Task output content, or null if task not found
   */
  async getTaskOutput(taskId: string): Promise<string | null> {
    // O(1) lookup via taskOutputIndex
    const sessionId = this.taskOutputIndex.get(taskId)
    if (!sessionId) {
      getSessionLog().info(`No output found for task: ${taskId} (task may still be running)`)
      return null
    }

    const managed = this.sessions.get(sessionId)
    const info = managed?.backgroundTaskOutputs.get(taskId)
    if (!info) {
      // Index out of sync — clean up stale entry
      this.taskOutputIndex.delete(taskId)
      return null
    }

    getSessionLog().info(`Found output for task ${taskId}: file=${info.outputFile}, status=${info.status}`)
    try {
      const content = await readFile(info.outputFile, 'utf-8')
      // Delete after successful read to prevent memory leak
      managed!.backgroundTaskOutputs.delete(taskId)
      this.taskOutputIndex.delete(taskId)
      return content
    } catch (err) {
      getSessionLog().error(`Failed to read task output file: ${info.outputFile}`, err)
      // Fall back to SDK-provided summary
      return info.summary || null
    }
  }

  /**
   * Respond to a pending permission request
   * Returns true if the response was delivered, false if agent/session is gone
   */
  respondToPermission(
    sessionId: string,
    requestId: string,
    allowed: boolean,
    alwaysAllow: boolean,
    options?: import('@craft-agent/shared/protocol').PermissionResponseOptions,
  ): boolean {
    const managed = this.getMutableSession(sessionId)
    const requestMeta = this.pendingPermissionRequests.get(requestId)
    if (managed?.agent?.hasPendingPermission(requestId) && requestMeta?.sessionId === sessionId) {
      const switchToExecute = allowed && options?.permissionMode === 'allow-all' && requestMeta.type !== 'admin_approval'
      if (switchToExecute) {
        this.permissionModePreferences.save(managed.workspace, managed, 'allow-all')
      }
      this.pendingPermissionRequests.delete(requestId)
      this.turnActivity.apply(managed, { type: 'user_replied', requestId, startsTools: true })

      if (requestMeta?.type === 'admin_approval') {
        const brokerResult = this.privilegedExecutionBroker.resolveApproval(requestId, allowed, {
          expectedCommandHash: requestMeta.commandHash,
        })
        if (!brokerResult.ok) {
          getSessionLog().warn(`Admin approval rejected by broker for ${requestId}: ${brokerResult.reason}`)
          // Broker rejection should fail closed.
          managed.agent.respondToPermission(requestId, false, false)
          return false
        }

        if (allowed && requestMeta.commandHash && options?.rememberForMinutes) {
          this.storeAdminRememberApproval(sessionId, requestMeta.commandHash, requestId, options.rememberForMinutes)
        }
      }

      // Reuse the authoritative mode mutation (runtime, UI event, persistence)
      // before releasing Pi's pending tool_call hook. Admin approvals stay separate.
      if (switchToExecute) {
        this.crudMetadata.setSessionPermissionMode(sessionId, 'allow-all')
      }
      getSessionLog().info(`Permission response for ${requestId}: allowed=${allowed}, alwaysAllow=${alwaysAllow}`)
      managed.agent.respondToPermission(requestId, allowed, alwaysAllow)
      return true
    } else {
      getSessionLog().warn(`Cannot respond to permission - no live matching request for session ${sessionId}`)
      return false
    }
  }

  private getPendingUserQuestions(sessionId: string): UserQuestionRequest[] {
    return [...this.pendingUserQuestions.values()]
      .filter(pending => pending.sessionId === sessionId)
      .map(pending => pending.request)
  }

  respondToUserQuestion(
    sessionId: string,
    requestId: string,
    response: UserQuestionResponse,
  ): boolean {
    const pending = this.pendingUserQuestions.get(requestId)
    if (!pending || pending.sessionId !== sessionId) return false

    this.pendingUserQuestions.delete(requestId)
    const revision = this.advanceUserQuestionRevision()
    const managed = this.sessions.get(sessionId)
    if (managed) {
      this.sendEvent({ type: 'user_question_resolved', sessionId, requestId, revision }, managed.workspace.id)
    }
    pending.resolve(response)
    return true
  }

  /**
   * Respond to a pending credential request
   * Returns true if the response was delivered, false if no pending request found
   *
   * Supports both:
   * - New unified auth flow (via handleCredentialInput)
   * - Legacy callback flow (via pendingCredentialResolvers)
   */
  async respondToCredential(sessionId: string, requestId: string, response: import('@craft-agent/shared/protocol').CredentialResponse): Promise<boolean> {
    // First, check if this is a new unified auth flow request
    const managed = this.sessions.get(sessionId)
    if (managed?.pendingAuthRequest && managed.pendingAuthRequest.requestId === requestId) {
      getSessionLog().info(`Credential response (unified flow) for ${requestId}: cancelled=${response.cancelled}`)
      await this.handleCredentialInput(sessionId, requestId, response)
      return true
    }

    // Fall back to legacy callback flow
    const resolver = this.pendingCredentialResolvers.get(requestId)
    if (resolver) {
      getSessionLog().info(`Credential response (legacy flow) for ${requestId}: cancelled=${response.cancelled}`)
      resolver(response)
      this.pendingCredentialResolvers.delete(requestId)
      return true
    } else {
      getSessionLog().warn(`Cannot respond to credential - no pending request for ${requestId}`)
      return false
    }
  }

  /** Set the permission mode for a session (delegates to SessionCrudMetadata). */
  async setSessionPermissionMode(sessionId: string, mode: PermissionMode, remember: boolean): Promise<void> {
    if (!isPermissionMode(mode)) throw new Error('Invalid session permission mode')
    await this.withSessionOperation(sessionId, undefined, async managed => {
      if (mode !== 'allow-all' || remember) {
        this.permissionModePreferences.save(managed.workspace, managed, mode, remember)
      }
      this.crudMetadata.setSessionPermissionMode(sessionId, mode)
    })
  }

  /** Read authoritative permission-mode diagnostics for a session (delegates to SessionCrudMetadata). */
  getSessionPermissionModeState(sessionId: string): {
    permissionMode: PermissionMode
    previousPermissionMode?: PermissionMode
    transitionDisplay?: string
    modeVersion: number
    changedAt: string
    changedBy: 'user' | 'system' | 'restore' | 'automation' | 'unknown'
  } | null {
    return this.crudMetadata.getSessionPermissionModeState(sessionId)
  }

  async updateSessionLabel(sessionId: string, change: import('@craft-agent/shared/labels').SessionLabelChange): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, () =>
      this.crudMetadata.updateSessionLabel(sessionId, change))
  }

  /** Set labels for a session (delegates to SessionCrudMetadata). */
  async setSessionLabels(sessionId: string, labels: string[]): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, () =>
      this.crudMetadata.setSessionLabels(sessionId, labels))
  }

  /** Set the sticky thinking level for a session (delegates to SessionCrudMetadata). */
  async setSessionThinkingLevel(sessionId: string, level: ThinkingLevel): Promise<void> {
    await this.withSessionOperation(sessionId, undefined, async () => {
      this.crudMetadata.setSessionThinkingLevel(sessionId, level)
    })
  }

  /**
   * Generate an AI title for a session from the user's first message.
   * Uses the agent's generateTitle() method which handles provider-specific SDK calls.
   * If no agent exists, creates a temporary one using the session's connection.
   */
  private async generateTitle(managed: ManagedSession, userMessage: string): Promise<void> {
    getSessionLog().info(`[generateTitle] Starting for session ${managed.id}`)

    try {
      const title = await this.withAgentRuntimeLease(
        managed,
        async (agent) => {
          const title = await agent.generateTitle(userMessage, { language: getCurrentLanguageName() })
          if (!title) return title

          managed.name = title
          this.persistSession(managed)
          // Keep persistence inside the lease so deletion cannot pass its
          // writer boundary and then be followed by a stale title write.
          await this.flushSession(managed.id)
          this.sendEvent({ type: 'title_generated', sessionId: managed.id, title }, managed.workspace.id)
          return title
        },
      )
      if (title) {
        getSessionLog().info(`Generated title for session ${managed.id}: "${title}"`)
      } else {
        getSessionLog().warn(`Title generation returned null for session ${managed.id}`)
      }
    } catch (error) {
      getSessionLog().error(`Failed to generate title for session ${managed.id}:`, error)

      // Surface quota/auth errors to the user — these indicate the main chat call will also fail
      const errorMsg = error instanceof Error ? error.message : String(error)
      if (isManagedDefaultGatewayConnection(resolveManagedConnectionSlug(managed)) && readGatewayWalletErrorCode(errorMsg)) return
      if (
        this.sessions.get(managed.id) === managed
        && managed.runtimeState !== 'deleting'
        && (errorMsg.includes('quota') || errorMsg.includes('429') || errorMsg.includes('401') || errorMsg.includes('insufficient'))
      ) {
        this.sendEvent({
          type: 'typed_error',
          sessionId: managed.id,
          error: {
            code: 'provider_error',
            title: 'API Error',
            message: `API error: ${errorMsg.slice(0, 200)}`,
            actions: [{ key: 'r', label: 'Retry', action: 'retry' }],
            canRetry: true,
          }
        }, managed.workspace.id)
      }
    }
  }

  /**
   * True once a turn was removed, superseded, finished, or handed to stop cleanup.
   * A stop's timeout fallback resets stopRequested before it clears isProcessing, and
   * the generation only changes when a new turn starts, so neither flag alone shows that
   * a late access-renewal outcome belongs to a turn the user already stopped.
   */
  private turnHasEnded(managed: ManagedSession, generation: number): boolean {
    return this.sessions.get(managed.id) !== managed
      || managed.processingGeneration !== generation
      || !managed.isProcessing
      || this.stoppingGenerations.get(managed) === generation
  }

  /** Persist a typed error and send its full structure to the renderer. */
  private recordTypedError(managed: ManagedSession, typedError: TypedError): void {
    // Build rich error message with all diagnostic fields for persistence and UI display
    const typedErrorMessage: Message = {
      id: generateMessageId(),
      role: 'error',
      // Combine title and message for content display (handles undefined gracefully)
      content: typedError.message || typedError.title || 'An error occurred',
      timestamp: this.monotonic(),
      // Rich error fields for diagnostics and retry functionality
      errorCode: typedError.code,
      errorTitle: typedError.title,
      errorDetails: typedError.details,
      errorOriginal: typedError.originalError,
      errorCanRetry: typedError.canRetry,
      ...(typedError.actions.length > 0 ? { errorActions: typedError.actions } : {}),
    }
    managed.messages.push(typedErrorMessage)
    // Send typed_error event with full structure for renderer to handle
    this.sendEvent({
      type: 'typed_error',
      sessionId: managed.id,
      error: {
        code: typedError.code,
        title: typedError.title,
        message: typedError.message,
        actions: typedError.actions,
        canRetry: typedError.canRetry,
        details: typedError.details,
        originalError: typedError.originalError,
      },
      timestamp: typedErrorMessage.timestamp,
    }, managed.workspace.id)
  }

  private async processEvent(managed: ManagedSession, event: AgentEvent, compactPlan?: ManagedSession['pendingPlanExecution']): Promise<void> {
    const sessionId = managed.id
    const workspaceId = managed.workspace.id
    this.turnActivity.apply(managed, event)

    switch (event.type) {
      case 'text_delta':
        managed.streamingText += event.text
        // Queue delta for batched sending (performance: reduces IPC from 50+/sec to ~20/sec)
        this.broadcaster.queueDelta(sessionId, workspaceId, event.text, event.turnId, event.isIntermediate)
        break

      case 'text_complete': {
        // Flush any pending deltas before sending complete (ensures renderer has all content)
        this.flushDelta(sessionId, workspaceId)
        const assistantMessage: Message = {
          id: generateMessageId(),
          role: 'assistant',
          content: event.text,
          model: event.model,
          timestamp: this.monotonic(),
          isIntermediate: event.isIntermediate,
          turnId: event.turnId,
          parentToolUseId: event.parentToolUseId,
          canBranch: resolveLiveAssistantBranchability(managed, event),
        }
        managed.messages.push(assistantMessage)
        managed.streamingText = ''

        // Update lastMessageRole and lastFinalMessageId for badge/unread display (only for final messages)
        if (!event.isIntermediate) {
          managed.lastMessageRole = 'assistant'
          managed.lastFinalMessageId = assistantMessage.id

          const sessionPath = getSessionStoragePath(managed.workspace.rootPath, sessionId)

          // Pi branch-cutoff support: persist provider-native turn anchor in session sidecar.
          // Keeps session.jsonl schema unchanged while enabling strict branch cutoffs later.
          if (event.sdkTurnAnchor) {
            try {
              savePiTurnAnchor(sessionPath, assistantMessage.id, event.sdkTurnAnchor)
            } catch (error) {
              assistantMessage.canBranch = false
              getSessionLog().warn(`Failed to persist Pi turn anchor for session ${sessionId}:`, error)
            }
          }
        }

        this.sendEvent({ type: 'text_complete', sessionId, text: event.text, model: event.model, isIntermediate: event.isIntermediate, turnId: event.turnId, parentToolUseId: event.parentToolUseId, timestamp: assistantMessage.timestamp, messageId: assistantMessage.id, canBranch: assistantMessage.canBranch }, workspaceId)

        // Persist session after complete message to prevent data loss on quit
        this.persistSession(managed)
        break
      }

      case 'tool_start': {
        const toolInput = await captureWriteOriginalContent({
          toolName: event.toolName,
          input: event.input,
          workspaceRootPath: managed.workspace.rootPath,
          validatePath: (path) => validateFilePath(path, getWorkspaceAllowedDirs(workspaceId)),
          readTextFile: (path) => readFile(path, 'utf-8'),
        })
        // Format tool input paths to relative for better readability
        const formattedToolInput = formatToolInputPaths(toolInput)
        if (formattedToolInput && typeof toolInput.previous_content === 'string') {
          formattedToolInput.previous_content = toolInput.previous_content
        }

        // Resolve call_llm model for TurnCard badge display.
        // Resolve call_llm model short names to full IDs for display.
        // Note: Pi sessions override the model in PiEventAdapter (call_llm always uses miniModel).
        if (event.toolName === 'mcp__session__call_llm' && formattedToolInput?.model) {
          const shortName = String(formattedToolInput.model)
          const modelDef = MODEL_REGISTRY.find(m => m.id === shortName)
            || MODEL_REGISTRY.find(m => m.shortName.toLowerCase() === shortName.toLowerCase())
            || MODEL_REGISTRY.find(m => m.name.toLowerCase() === shortName.toLowerCase())
          if (modelDef) {
            formattedToolInput.model = modelDef.id
          }
        }

        // Resolve tool display metadata (icon, displayName) for skills/sources
        // Only resolve when we have input (second event for SDK dual-event pattern)
        const projectRoot = getResourceProjectRoot(managed.workspace)
        let toolDisplayMeta: ToolDisplayMeta | undefined
        if (formattedToolInput && Object.keys(formattedToolInput).length > 0) {
          const allSources = loadAllSources(projectRoot, managed.workspace.id)
          toolDisplayMeta = await resolveToolDisplayMeta(
            event.toolName,
            formattedToolInput,
            managed.workingDirectory ?? projectRoot,
            allSources,
          )
        }

        // Check if a message with this toolUseId already exists FIRST
        // SDK sends two events per tool: first from stream_event (empty input),
        // second from assistant message (complete input)
        const existingStartMsg = managed.messages.find(m => m.toolUseId === event.toolUseId)
        const isDuplicateEvent = !!existingStartMsg

        // Use parentToolUseId directly from the projected Pi event
        // from SDK's parent_tool_use_id (authoritative, handles parallel Tasks correctly).
        // No stack or map needed; the event carries the correct parent from the start.
        const parentToolUseId = event.parentToolUseId

        // Track if we need to send an event to the renderer
        // Send on: first occurrence OR when we have new input data to update
        let shouldSendEvent = !isDuplicateEvent

        if (existingStartMsg) {
          // Update existing message with complete input (second event has full input)
          if (formattedToolInput && Object.keys(formattedToolInput).length > 0) {
            const hadInputBefore = existingStartMsg.toolInput && Object.keys(existingStartMsg.toolInput).length > 0
            existingStartMsg.toolInput = formattedToolInput
            // Send update event if we're adding input that wasn't there before
            if (!hadInputBefore) {
              shouldSendEvent = true
            }
          }
          // Also set parent if not already set
          if (parentToolUseId && !existingStartMsg.parentToolUseId) {
            existingStartMsg.parentToolUseId = parentToolUseId
          }
          // Set toolDisplayMeta if not already set (has base64 icon for viewer)
          if (toolDisplayMeta && !existingStartMsg.toolDisplayMeta) {
            existingStartMsg.toolDisplayMeta = toolDisplayMeta
          }
          // Update toolIntent if not already set (second event has intent from complete input)
          if (event.intent && !existingStartMsg.toolIntent) {
            existingStartMsg.toolIntent = event.intent
          }
          // Update toolDisplayName if not already set
          if (event.displayName && !existingStartMsg.toolDisplayName) {
            existingStartMsg.toolDisplayName = event.displayName
          }
        } else {
          // Add tool message immediately (will be updated on tool_result)
          // This ensures tool calls are persisted even if they don't complete
          const toolStartMessage: Message = {
            id: generateMessageId(),
            role: 'tool',
            content: `Running ${event.toolName}...`,
            timestamp: this.monotonic(),
            toolName: event.toolName,
            toolUseId: event.toolUseId,
            toolInput: formattedToolInput,
            toolStatus: 'executing',
            toolIntent: event.intent,
            toolDisplayName: event.displayName,
            toolDisplayMeta,  // Includes base64 icon for viewer compatibility
            turnId: event.turnId,
            parentToolUseId,
          }
          managed.messages.push(toolStartMessage)
        }

        // Activate browser agent control overlay on actionable browser tool starts.
        // Skip browser_tool help/release commands to avoid pointless overlay flashes.
        const shouldActivateOverlay = shouldActivateBrowserOverlay(
          event.toolName,
          formattedToolInput,
        )

        // A tool start that arrives after Stop must not claim that AI is operating the page again.
        if (this.browserPaneManager && shouldActivateOverlay && !managed.turnStop?.signal.aborted) {
          // Ensure first browser action in a turn gets an instance before overlay activation.
          this.browserPaneManager.getOrCreateForSession(sessionId)

          const resolvedDisplayName = toolDisplayMeta?.displayName
            ?? event.displayName
            ?? event.toolName
          this.browserPaneManager.setAgentControl(sessionId, {
            displayName: resolvedDisplayName,
            intent: event.intent,
          })
        }

        // Send event to renderer on first occurrence OR when input data is updated
        if (shouldSendEvent) {
          const timestamp = existingStartMsg?.timestamp ?? this.monotonic()
          this.sendEvent({
            type: 'tool_start',
            sessionId,
            toolName: event.toolName,
            toolUseId: event.toolUseId,
            toolInput: formattedToolInput ?? {},
            toolIntent: event.intent,
            toolDisplayName: event.displayName,
            toolDisplayMeta,  // Includes base64 icon for viewer compatibility
            turnId: event.turnId,
            parentToolUseId,
            timestamp,
          }, workspaceId)
        }
        break
      }

      case 'tool_result': {
        // toolName comes directly from the normalized Agent event.
        const toolName = event.toolName || 'unknown'

        // Format absolute paths to relative paths for better readability
        const rawFormattedResult = event.result ? formatPathsToRelative(event.result) : ''

        // Safety net: prevent massive tool results from bloating session JSONL (protects all backends)
        const MAX_PERSISTED_RESULT_CHARS = 200_000 // ~50K tokens
        const formattedResult = rawFormattedResult.length > MAX_PERSISTED_RESULT_CHARS
          ? rawFormattedResult.slice(0, MAX_PERSISTED_RESULT_CHARS) +
            `\n\n[Truncated for storage: ${rawFormattedResult.length.toLocaleString()} chars total]`
          : rawFormattedResult

        // Some backends omit explicit isError but still prefix with [ERROR].
        const inferredError = event.isError === true || /^\s*(\[ERROR\]|Error:|error:)/.test(formattedResult)

        // Update existing tool message (created on tool_start) instead of creating new one
        const existingToolMsg = managed.messages.find(m => m.toolUseId === event.toolUseId)
        // Track if already completed to avoid sending duplicate events
        const wasAlreadyComplete = existingToolMsg?.toolStatus === 'completed'

        getSessionLog().info(`RESULT MATCH: toolUseId=${event.toolUseId}, found=${!!existingToolMsg}, toolName=${existingToolMsg?.toolName || toolName}, wasComplete=${wasAlreadyComplete}`)

        // parentToolUseId comes from Pi (runtime-authoritative) or the existing message
        const parentToolUseId = existingToolMsg?.parentToolUseId || event.parentToolUseId

        if (existingToolMsg) {
          // Keep lightweight status text in `content` and store full payload in `toolResult` only.
          existingToolMsg.toolResult = formattedResult
          existingToolMsg.toolStatus = inferredError ? 'error' : 'completed'
          existingToolMsg.isError = inferredError
          if (event.durationMs !== undefined) existingToolMsg.toolDuration = event.durationMs
          // If message doesn't have parent set, use event's parentToolUseId
          if (!existingToolMsg.parentToolUseId && event.parentToolUseId) {
            existingToolMsg.parentToolUseId = event.parentToolUseId
          }
        } else {
          // No matching tool_start found — create message from result.
          // This is normal for background subagent child tools where tool_result arrives
          // without a prior tool_start. If tool_start arrives later, findToolMessage will
          // locate this message by toolUseId and update it with input/intent/displayMeta.
          getSessionLog().info(`RESULT WITHOUT START: toolUseId=${event.toolUseId}, toolName=${toolName} (creating message from result)`)
          const fallbackProjectRoot = getResourceProjectRoot(managed.workspace)
          const fallbackSources = loadAllSources(fallbackProjectRoot, managed.workspace.id)
          const fallbackToolDisplayMeta = await resolveToolDisplayMeta(
            toolName,
            undefined,
            managed.workingDirectory ?? fallbackProjectRoot,
            fallbackSources,
          )

          const toolMessage: Message = {
            id: generateMessageId(),
            role: 'tool',
            content: '',
            timestamp: this.monotonic(),
            toolName: toolName,
            toolUseId: event.toolUseId,
            toolResult: formattedResult,
            toolStatus: inferredError ? 'error' : 'completed',
            toolDuration: event.durationMs,
            toolDisplayMeta: fallbackToolDisplayMeta,
            parentToolUseId,
            isError: inferredError,
          }
          managed.messages.push(toolMessage)
        }

        // Send event to renderer if: (a) first completion, or (b) result content changed
        // (e.g., safety net auto-completed with empty result, then real result arrived later)
        const resultChanged = wasAlreadyComplete && formattedResult && existingToolMsg?.toolResult !== formattedResult
        if (!wasAlreadyComplete || resultChanged) {
          // Use existing tool message timestamp, or fallback message timestamp for ordering
          const toolResultTimestamp = existingToolMsg?.timestamp ?? (managed.messages.find(m => m.toolUseId === event.toolUseId)?.timestamp)
          this.sendEvent({
            type: 'tool_result',
            sessionId,
            toolUseId: event.toolUseId,
            toolName: toolName,
            result: formattedResult,
            turnId: event.turnId,
            parentToolUseId,
            isError: inferredError,
            timestamp: toolResultTimestamp,
          }, workspaceId)
        }

        // Safety net: when a parent Task completes, mark all its still-pending child tools as completed.
        // This handles the case where child tool_result events never arrive (e.g., subagent internal tools
        // whose results aren't surfaced through the parent stream).
        if (isParentTaskTool(toolName) || toolName === 'TaskOutput') {
          const pendingChildren = managed.messages.filter(
            m => m.parentToolUseId === event.toolUseId
              && m.toolStatus !== 'completed'
              && m.toolStatus !== 'error'
          )
          for (const child of pendingChildren) {
            child.toolStatus = 'completed'
            child.toolResult = child.toolResult || ''
            getSessionLog().info(`CHILD AUTO-COMPLETED: toolUseId=${child.toolUseId}, toolName=${child.toolName} (parent ${toolName} completed)`)
            this.sendEvent({
              type: 'tool_result',
              sessionId,
              toolUseId: child.toolUseId!,
              toolName: child.toolName || 'unknown',
              result: child.toolResult || '',
              turnId: child.turnId,
              parentToolUseId: event.toolUseId,
            }, workspaceId)
          }
        }

        // Persist session after tool completes to prevent data loss on quit
        this.persistSession(managed)
        break
      }

      case 'status':
        this.sendEvent({
          type: 'status',
          sessionId,
          message: event.message,
          statusType: event.statusType ?? (event.message.includes('Compacting') ? 'compacting' : undefined)
        }, workspaceId)
        break

      case 'info': {
        const isCompactionComplete = event.statusType === 'compaction_complete' || event.message.startsWith('Compacted')
        const infoTimestamp = this.monotonic()

        // Persist compaction messages so they survive reload
        // Other info messages are transient (just sent to renderer)
        if (isCompactionComplete) {
          const compactionMessage: Message = {
            id: generateMessageId(),
            role: 'info',
            content: event.message,
            timestamp: infoTimestamp,
            statusType: 'compaction_complete',
          }
          managed.messages.push(compactionMessage)

          // Commit the completion and the ready plan together before notifying clients.
          if (compactPlan) {
            await this.updatePendingPlan(sessionId, current => {
              if (current.pendingPlanExecution === compactPlan) markCompactionComplete(current)
            })
          }
        }

        this.sendEvent({
          type: 'info',
          sessionId,
          message: event.message,
          level: event.level,
          statusType: isCompactionComplete ? 'compaction_complete' : undefined,
          timestamp: infoTimestamp,
        }, workspaceId)
        break
      }

      case 'error': {
        // Skip errors after handoff (plan submission, auth request) — the SDK may emit
        // an error from the interrupted query after we've already stopped processing.
        if (!managed.isProcessing) {
          getSessionLog().info('Skipping error event after handoff/stop:', event.message)
          break
        }

        // Skip abort errors - these are expected when force-aborting via Query.close()
        if (event.message.includes('aborted') || event.message.includes('AbortError')) {
          getSessionLog().info('Skipping abort error event (expected during interrupt)')
          break
        }

        // Defensive: detect auth-expiry text in plain errors that weren't classified
        // as typed_error (e.g. Pi SDK error path or future provider changes).
        const lowerErr = event.message.toLowerCase()
        const isPlainAuthError =
          lowerErr.includes('token is expired') ||
          lowerErr.includes('authentication token is expired') ||
          lowerErr.includes('please try signing in again') ||
          lowerErr.includes('invalid model access token') ||
          (lowerErr.includes('401') && (lowerErr.includes('unauthorized') || lowerErr.includes('auth')))

        if (isPlainAuthError) {
          const connectionSlug = resolveManagedConnectionSlug(managed)
          if (isManagedDefaultGatewayConnection(connectionSlug)) {
            void this.refreshManagedCredentialForNextTurn(managed)
          }
        }

        // AgentEvent uses `message` not `error`
        const errorMessage: Message = {
          id: generateMessageId(),
          role: 'error',
          content: event.message,
          timestamp: this.monotonic()
        }
        managed.messages.push(errorMessage)
        this.sendEvent({ type: 'error', sessionId, error: event.message, timestamp: errorMessage.timestamp }, workspaceId)
        break
      }

      case 'typed_error':
        // Skip errors after handoff (plan submission, auth request)
        if (!managed.isProcessing) {
          getSessionLog().info('Skipping typed_error event after handoff/stop:', event.error.message || event.error.title)
          break
        }

        // Skip abort errors - these are expected when force-aborting via Query.close()
        const typedErrorMsg = event.error.message || event.error.title || ''
        if (typedErrorMsg.includes('aborted') || typedErrorMsg.includes('AbortError')) {
          getSessionLog().info('Skipping typed abort error event (expected during interrupt)')
          break
        }
        const connectionSlug = resolveManagedConnectionSlug(managed)
        const accessRenewalGeneration = managed.processingGeneration
        let awaitedAccessRenewal = false
        // Managed access rejections wait for one bounded capability renewal so the
        // message states the observed next step; the failed turn is never replayed.
        const typedError = await normalizeManagedDefaultGatewayAuthError(
          event.error,
          connectionSlug,
          () => {
            awaitedAccessRenewal = true
            return this.refreshManagedCredentialForNextTurn(managed)
          },
        )
        // A user stop, redirect or shutdown first only sets stopRequested; its timeout fallback
        // later clears that flag while cleanup runs (turnHasEnded covers both). A Broker 401
        // revokes runtimes without stopping the turn and still reports that sign-in is required.
        if (
          this.turnHasEnded(managed, accessRenewalGeneration)
          || (awaitedAccessRenewal && managed.stopRequested)
        ) {
          getSessionLog().info('Skipping typed_error after a stop or newer turn during access renewal')
          break
        }

        // Typed errors have structured information - send both formats for compatibility
        getSessionLog().info('typed_error:', JSON.stringify(typedError, null, 2))
        this.recordTypedError(managed, typedError)
        break

      case 'subagent_progress': {
        // Kept in memory so a reloaded window shows the current step; messageToStored drops it.
        const subagentMessage = managed.messages.find(m => m.toolUseId === event.toolUseId)
        if (subagentMessage) subagentMessage.subagentProgress = event.progress
        this.sendEvent({ ...event, sessionId }, workspaceId)
        break
      }

      case 'task_backgrounded':
      case 'task_progress':
        managed.activeBackgroundTasks ??= new Map()
        if (event.type === 'task_backgrounded') managed.activeBackgroundTasks.set(event.toolUseId, event.taskId)
        else if (!managed.activeBackgroundTasks.has(event.toolUseId)) managed.activeBackgroundTasks.set(event.toolUseId, undefined)
        // Forward background task events directly to renderer
        this.sendEvent({
          ...event,
          sessionId,
        }, workspaceId)
        break

      case 'task_completed':
        for (const [toolUseId, taskId] of managed.activeBackgroundTasks ?? []) {
          if (taskId === event.taskId) managed.activeBackgroundTasks?.delete(toolUseId)
        }
        this.agentRuntime.scheduleIdleReclaim()
        // Store output for later retrieval via getTaskOutput()
        if (managed) {
          managed.backgroundTaskOutputs.set(event.taskId, {
            outputFile: event.outputFile || '',
            summary: event.summary || '',
            status: event.status,
            completedAt: Date.now(),
          })
          // O(1) index for getTaskOutput() — avoids scanning all sessions
          this.taskOutputIndex.set(event.taskId, sessionId)
          getSessionLog().info(`Background task ${event.taskId} completed (status=${event.status})`)

          // Evict stale entries older than 1 hour to bound memory growth
          const ONE_HOUR = 3_600_000
          const now = Date.now()
          for (const [tid, info] of managed.backgroundTaskOutputs) {
            if (now - info.completedAt > ONE_HOUR) {
              managed.backgroundTaskOutputs.delete(tid)
              this.taskOutputIndex.delete(tid)
            }
          }
        }
        // Forward to renderer for UI update
        this.sendEvent({
          ...event,
          sessionId,
        }, workspaceId)
        break

      case 'shell_backgrounded':
        // Store the command for later process killing
        if (event.command && managed) {
          managed.backgroundShellCommands.set(event.shellId, event.command)
          getSessionLog().info(`Stored command for shell ${event.shellId}: ${event.command.slice(0, 50)}...`)
        }
        // Forward to renderer
        this.sendEvent({
          ...event,
          sessionId,
        }, workspaceId)
        break

      case 'complete':
        // Projected Pi completion - accumulate usage from this turn
        // Actual 'complete' sent to renderer comes from the finally block in sendMessage
        {
          const finalMessageId = getLastFinalOutputMessageId(managed.messages)
          const finalMessage = finalMessageId && finalMessageId !== managed.turnStartFinalMessageId
            ? managed.messages.findLast(message => message.id === finalMessageId)
            : undefined
          // SubmitPlan persisted its usage before notifying the UI.
          if (finalMessage?.role === 'plan' && finalMessage.turnMetrics) break
          this.accumulateTurnUsage(managed, event.usage, finalMessage?.timestamp)
          if (finalMessage) {
            this.attachTurnMetrics(managed, finalMessage, event.usage)
          }
        }
        break

      case 'usage_update':
        // Real-time usage update for context display during processing
        // Update managed session's tokenUsage with latest context size
        if (event.usage) {
          if (!managed.tokenUsage) {
            managed.tokenUsage = {
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              contextTokens: 0,
              costUsd: 0,
            }
          }
          // Live updates are current context size, not cumulative session input.
          managed.tokenUsage.contextTokens = event.usage.contextTokens
          if (event.usage.contextWindow) {
            managed.tokenUsage.contextWindow = event.usage.contextWindow
          }

          // Send to renderer for immediate UI update
          this.sendEvent({
            type: 'usage_update',
            sessionId: managed.id,
            tokenUsage: {
              contextTokens: event.usage.contextTokens,
              contextWindow: event.usage.contextWindow,
            },
          }, workspaceId)
        }
        break

      case 'steer_undelivered':
        // Steer message was not delivered (no PreToolUse fired before turn ended).
        // Re-queue it so it's sent as a normal message on the next turn.
        getSessionLog().info(`Steer message undelivered, re-queuing for session ${sessionId}`)
        managed.messageQueue.push({ message: event.message })
        managed.wasInterrupted = true
        break

      // Note: working_directory_changed is user-initiated only (via updateWorkingDirectory),
      // the agent no longer has a change_working_directory tool
    }
  }

  private sendEvent(event: SessionEvent, workspaceId?: string): void {
    this.broadcaster.sendEvent(event, workspaceId)
    const prompt = promptInputFrom(event)
    const prompted = prompt && this.sessions.get(event.sessionId)
    if (prompted) this.turnActivity.apply(prompted, prompt)
  }

  /**
   * Flush any pending deltas for a session (sends batched IPC event)
   * Called on timer or when streaming ends (text_complete)
   */
  private flushDelta(sessionId: string, workspaceId: string): void {
    this.broadcaster.flushDelta(sessionId, workspaceId)
  }

  /**
   * Execute a prompt automation by creating a new session and sending the prompt.
   *
   * The options-object form replaced the previous positional-args signature
   * once the param list outgrew readability — `thinkingLevel` was the trigger.
   * When `thinkingLevel` is omitted, `createSession` falls back to the
   * workspace default (then DEFAULT_THINKING_LEVEL).
   */
  async executePromptAutomation(
    input: ExecutePromptAutomationInput,
    onCreated?: (id: string) => boolean,
  ): Promise<{ sessionId: string }> {
    const {
      workspaceId,
      workspaceRootPath,
      prompt,
      labels,
      permissionMode,
      mentions,
      llmConnection,
      model,
      thinkingLevel,
      automationName,
      telegramTopic,
    } = input

    const workspace = resolveRuntimeWorkspaceById(workspaceId)
    if (!workspace || workspace.rootPath !== workspaceRootPath) {
      throw new Error(`Automation workspace mismatch: ${workspaceId}`)
    }
    if (!isFreeConversationWorkspaceId(workspace.id) && workspace.automationsEnabled !== true) {
      throw new Error('Project automations are disabled by Host settings')
    }

    // Warn if llmConnection was specified but doesn't resolve
    if (llmConnection) {
      const connection = resolveSessionConnection(llmConnection)
      if (!connection) {
        getSessionLog().warn(`[Automations] llmConnection "${llmConnection}" not found, using default`)
      }
    }

    // Resolve @mentions to source/skill slugs
    const resolved = mentions
      ? await this.resolveAutomationMentions(workspaceRootPath, workspace.id, mentions)
      : undefined
    const resolvedWorkspace = resolveRuntimeWorkspaceById(workspaceId)
    if (!resolvedWorkspace || resolvedWorkspace.rootPath !== workspaceRootPath) {
      throw new Error(`Automation workspace mismatch: ${workspaceId}`)
    }
    if (!isFreeConversationWorkspaceId(resolvedWorkspace.id) && resolvedWorkspace.automationsEnabled !== true) {
      throw new Error('Project automations are disabled by Host settings')
    }

    if (input.sessionId) {
      const managed = this.sessions.get(input.sessionId)
      if (!managed) throw new Error(`Session ${input.sessionId} not found`)
      const release = this.beginSessionOperationLease(managed)
      let delivery: Promise<void>
      try {
        if (managed.workspace.id !== workspace.id || managed.workspace.rootPath !== workspaceRootPath) {
          throw new Error('Automation conversation belongs to another workspace')
        }
        if (managed.isArchived || managed.hidden) {
          throw new Error('Automation conversation is archived or hidden')
        }
        // Existing conversations retain their model, permissions, and sources.
        // sendMessage owns busy-session queuing and the normal execution lifecycle.
        const effectivePrompt = canonicalizeSkillReferences(prompt, resolved?.skillSlugs ?? [])
        delivery = this.sendMessage(managed.id, effectivePrompt, undefined, undefined, {
          skillSlugs: resolved?.skillSlugs,
          externalTrigger: 'automation',
        })
      } finally {
        // sendMessage synchronously takes its own operation lease. Never retain
        // this validation lease while cold runtime acquisition waits for leases.
        release()
      }
      await delivery
      return { sessionId: managed.id }
    }

    // Use automation name if provided, otherwise fall back to prompt snippet
    const fallback = `Automation: ${prompt.slice(0, 50)}${prompt.length > 50 ? '...' : ''}`
    const sessionName = automationName || fallback

    // Revalidate the Host grant atomically with Session creation. Mention and
    // label resolution may have yielded while automations or Sources changed.
    const session = await this.projectLifecycle.withProjectLifecycleLock(workspaceId, async () => {
      const currentWorkspace = resolveRuntimeWorkspaceById(workspaceId)
      if (!currentWorkspace || currentWorkspace.rootPath !== workspaceRootPath) {
        throw new Error(`Automation workspace mismatch: ${workspaceId}`)
      }
      if (!isFreeConversationWorkspaceId(currentWorkspace.id) && currentWorkspace.automationsEnabled !== true) {
        throw new Error('Project automations are disabled by Host settings')
      }
      const resolvedLabels = labels?.length
        ? ensureLabelsExist(currentWorkspace.rootPath, labels)
        : labels
      const automationSourceSlugs = resolved?.sourceSlugs.length
        ? isFreeConversationWorkspaceId(currentWorkspace.id)
          ? resolved.sourceSlugs
          : getSourcesBySlugs(workspaceRootPath, resolved.sourceSlugs, currentWorkspace.id)
            .filter(source => canAutoEnableSource(currentWorkspace, [], source))
            .map(source => source.config.slug)
        : undefined

      return this.createSessionLocked(workspaceId, {
        name: sessionName,
        labels: resolvedLabels,
        permissionMode: isFreeConversationWorkspaceId(currentWorkspace.id)
          ? permissionMode || 'safe'
          : capPermissionMode(permissionMode, currentWorkspace.defaultPermissionMode, 'safe'),
        enabledSourceSlugs: automationSourceSlugs,
        llmConnection,
        model,
        thinkingLevel,
        isPinned: true,
      }, 'background')
    })

    if (onCreated && !onCreated(session.id)) return { sessionId: session.id }

    // Populate triggeredBy metadata so title generation is explicitly skipped
    // and the session is identifiable as automation-initiated after reload
    const managed = this.sessions.get(session.id)
    if (managed) {
      managed.triggeredBy = { automationName, timestamp: Date.now() }
      this.persistSession(managed)
    }

    // Notify renderer to hydrate full session metadata (including title)
    // before streaming events arrive. Without this, the renderer may create
    // a synthetic empty session and temporarily show "New chat".
    this.sendEvent({ type: 'session_created', sessionId: session.id }, workspaceId)

    // Bind the new session to its Telegram forum topic if the matcher
    // declared `telegramTopic`. Done before `sendMessage` so the first
    // assistant tokens already route through the bound topic. Failure
    // is logged inside the binder; the session continues unbound.
    if (this.automationBinder && telegramTopic && telegramTopic.trim().length > 0) {
      try {
        await this.automationBinder({
          workspaceId,
          sessionId: session.id,
          topicName: telegramTopic.trim(),
        })
      } catch (err) {
        getSessionLog().warn('[Automations] automation binder threw', {
          sessionId: session.id,
          telegramTopic,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // Send the prompt
    const effectivePrompt = canonicalizeSkillReferences(prompt, resolved?.skillSlugs ?? [])
    await this.sendMessage(session.id, effectivePrompt, undefined, undefined, {
      skillSlugs: resolved?.skillSlugs,
      externalTrigger: 'automation',
    })

    return { sessionId: session.id }
  }

  /**
   * Resolve @mentions in automation prompts to source and skill slugs
   */
  private async resolveAutomationMentions(
    workspaceRootPath: string,
    workspaceId: string,
    mentions: string[],
  ): Promise<{ sourceSlugs: string[]; skillSlugs: string[] } | undefined> {
    const sources = loadWorkspaceSources(workspaceRootPath, workspaceId)
    const { skills } = await loadPiSkillCatalog(workspaceRootPath)
    const sourceSlugs: string[] = []
    const skillSlugs: string[] = []

    for (const mention of mentions) {
      if (sources.some(s => s.config.slug === mention)) {
        sourceSlugs.push(mention)
      } else if (skills.some(s => s.slug === mention)) {
        skillSlugs.push(mention)
      } else {
        getSessionLog().warn(`[Automations] Unknown mention: @${mention}`)
      }
    }

    return (sourceSlugs.length > 0 || skillSlugs.length > 0) ? { sourceSlugs, skillSlugs } : undefined
  }

  // ============================================
  // Export / Import / Dispatch
  // ============================================

  /** Export a summary payload for remote session transfer (delegates to ExportImport). */
  async exportRemoteSessionTransfer(sessionId: string, workspaceId: string): Promise<RemoteSessionTransferPayload | null> {
    return this.withSessionOperation(sessionId, null, () =>
      this.exportImport.exportRemoteSessionTransfer(sessionId, workspaceId))
  }

  /** Import a remote transfer payload as a new session (delegates to ExportImport). */
  async importRemoteSessionTransfer(
    workspaceId: string,
    payload: RemoteSessionTransferPayload,
  ): Promise<{ sessionId: string }> {
    return this.projectLifecycle.withProjectLifecycleLock(
      workspaceId,
      () => this.exportImport.importRemoteSessionTransfer(workspaceId, payload),
    )
  }

  /**
   * Export a session as a portable SessionBundle. (Delegates to ExportImport.)
   */
  async exportSession(sessionId: string, workspaceId: string): Promise<SessionBundle | null> {
    return this.withSessionOperation(sessionId, null, () =>
      this.exportImport.exportSession(sessionId, workspaceId))
  }

  /**
   * Import a session bundle into a target workspace. (Delegates to ExportImport.)
   */
  async importSession(
    workspaceId: string,
    bundle: SessionBundle,
    mode: DispatchMode,
  ): Promise<{ sessionId: string; warnings?: string[] }> {
    return this.projectLifecycle.withProjectLifecycleLock(
      workspaceId,
      () => this.exportImport.importSession(workspaceId, bundle, mode),
    )
  }

  private shuttingDown = false

  /** Host teardown joins Pi's real exit and accepted requests before the final flush. */
  async shutdown(requestsDrained: Promise<void> = Promise.resolve()): Promise<void> {
    this.shuttingDown = true
    const managedSessions = [...this.sessions.values()]
    // Existing delete/Project transitions retain their own final-write policy.
    const shutdownSessions = managedSessions.filter(managed => !managed.runtimeState).map(managed => ({
      managed, epoch: (managed.runtimeEpoch ?? 0) + 1,
    }))
    const automationSystems = [...this.automationSystems.values()]
    this.automationSystems.clear()
    for (const { managed, epoch } of shutdownSessions) {
      managed.runtimeState = 'invalidating'
      managed.runtimeEpoch = epoch
      this.ensureStopDrainWaiter(managed, managed.processingGeneration)
      managed.stopRequested = true
      if (managed.isProcessing) managed.turnInterruptReason ??= AbortReason.AppExit
    }
    const results = await Promise.allSettled([
      Promise.resolve().then(() => this.cleanup()),
      ...automationSystems.map(async system => system.dispose()),
      ...managedSessions.map(async managed => {
        // Dispose first to unblock active turns; then join the runtime mutex to
        // catch a factory/refresh already in flight when shutdown began.
        await this.disposeManagedAgentRuntime(managed, 'Host shutdown')
        await this.withAgentRuntimeLock(managed, () => this.disposeManagedAgentRuntime(managed, 'Host shutdown drain'), true)
      }),
    ])
    await requestsDrained
    for (const { managed } of shutdownSessions) {
      this.resolveStopDrainWaiter(managed, managed.processingGeneration)
    }
    results.push(...await Promise.allSettled(shutdownSessions.map(async ({ managed, epoch }) => {
      if (this.sessions.get(managed.id) === managed && managed.runtimeState === 'invalidating' && managed.runtimeEpoch === epoch) {
        if (this.commitShutdownTranscript(managed)) this.persistence.persistSession(managed)
        // Only persist writes deferred during this drain; leave untouched history on disk.
        this.persistence.enqueueInvalidationSnapshot(managed, true)
      }
    })))
    await this.flushAllSessions()
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Host runtime cleanup incomplete')
  }

  /** Make an in-flight turn visible before the host exits. */
  private commitShutdownTranscript(managed: ManagedSession): boolean {
    if (!managed.isProcessing && !managed.streamingText) return false
    if (managed.streamingText) {
      managed.messages.push({
        id: generateMessageId(),
        role: 'assistant',
        content: managed.streamingText,
        timestamp: this.monotonic(),
        isStreaming: false,
        isPending: false,
        isIntermediate: false,
      })
      managed.streamingText = ''
    }
    managed.messages.push({
      id: generateMessageId(),
      role: 'info',
      content: 'Response interrupted',
      timestamp: this.monotonic(),
      interruptReason: AbortReason.AppExit,
    })
    this.recordUnfinishedTurn(managed)
    return true
  }

  /**
   * Clean up all resources held by the SessionManager.
   * Should be called on app shutdown to prevent resource leaks.
   */
  cleanup(): void {
    for (const managed of this.stopTimers.keys()) this.clearStopTimer(managed)
    for (const [managed, waiter] of this.stopDrainWaiters) {
      this.stopDrainWaiters.delete(managed)
      waiter.resolve()
    }
    getSessionLog().info('Cleaning up resources...')
    const configWatcherCount = this.configWatchers.size
    const automationSystemCount = this.automationSystems.size

    // Stop all ConfigWatchers (file system watchers)
    for (const [path, watcher] of this.configWatchers) {
      watcher.stop()
      getSessionLog().debug(`Stopped config watcher for ${path}`)
    }
    this.configWatchers.clear()

    // Dispose all AutomationSystems (includes scheduler, handlers, and event loggers)
    for (const [workspacePath, automationSystem] of this.automationSystems) {
      try {
        automationSystem.dispose()
        getSessionLog().debug(`Disposed AutomationSystem for ${workspacePath}`)
      } catch (error) {
        getSessionLog().error(`Failed to dispose AutomationSystem for ${workspacePath}:`, error)
      }
    }
    this.automationSystems.clear()

    // Clear all pending delta flush timers
    this.broadcaster.dispose()
    this.turnActivity.dispose()

    // Clear pending credential resolvers (they won't be resolved, but prevents memory leak)
    this.pendingCredentialResolvers.clear()
    this.pendingPermissionRequests.clear()
    for (const pending of this.pendingUserQuestions.values()) {
      pending.resolve({ answers: {}, cancelled: true })
    }
    this.pendingUserQuestions.clear()
    this.adminRememberApprovals.clear()

    // Clean up session-scoped tool callbacks for all sessions
    for (const sessionId of this.sessions.keys()) {
      unregisterSessionScopedToolCallbacks(sessionId)
    }

    getSessionLog().info('Cleanup complete', { configWatcherCount, automationSystemCount })
  }
}
