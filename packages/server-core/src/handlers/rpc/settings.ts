// input: Settings RPC requests, session manager, and shared persistent configuration and native attachment grants
// output: Validated app, workspace, session, input, and preference setting handlers
// pos: Server RPC boundary for persisted user settings

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'path'
import { FREE_CONVERSATION_WORKSPACE_ID, RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { CHATGPT_PLAN_CONNECTION_SLUG } from '@craft-agent/shared/config'
import { assertChatGptPlanDesktopAccess } from '@craft-agent/server-core/domain'
import { getPreferencesPath, getSystemInstructionsPath, getUserProfilePath, saveSystemInstructionsMarkdown, saveUserProfileMarkdown, getSessionDraft, setSessionDraft, deleteSessionDraft, getAllSessionDrafts, takeDraftsRecovery, getWorkspaceByNameOrId, getDefaultLlmConnection, getDefaultThinkingLevel, getLlmConnections, normalizeLlmConnectionSlug, setDefaultLlmSelection, setDefaultThinkingLevel, updateWorkspaceName } from '@craft-agent/shared/config'
import { isValidThinkingLevel, normalizeThinkingLevel, THINKING_LEVEL_IDS } from '@craft-agent/shared/agent/thinking-levels'

const VALID_THINKING_LEVELS_LIST = THINKING_LEVEL_IDS.map(id => `'${id}'`).join(', ')
import { getWorkspaceOrThrow } from '@craft-agent/server-core/handlers'
import type { RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { requestClientOpenFileDialog } from '@craft-agent/server-core/transport'
import { isValidWorkingDirectory } from '../../utils/path-validation'
import {
  loadWorkspaceSources,
  resolveHostGrantedSourceSlugs,
} from '@craft-agent/shared/sources'
import { grantWorkspaceWorkingDirectory } from '@craft-agent/shared/workspaces'
import { requiresUserAttachmentAuthorization, resolveAuthorizedUserAttachment } from './user-attachment-access'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.workspace.SETTINGS_GET,
  RPC_CHANNELS.workspace.SETTINGS_UPDATE,
  RPC_CHANNELS.preferences.READ,
  RPC_CHANNELS.preferences.WRITE,
  RPC_CHANNELS.userProfile.READ,
  RPC_CHANNELS.userProfile.WRITE,
  RPC_CHANNELS.systemInstructions.READ,
  RPC_CHANNELS.systemInstructions.WRITE,
  RPC_CHANNELS.drafts.GET,
  RPC_CHANNELS.drafts.SET,
  RPC_CHANNELS.drafts.DELETE,
  RPC_CHANNELS.drafts.GET_ALL,
  RPC_CHANNELS.drafts.TAKE_RECOVERY,
  RPC_CHANNELS.input.GET_AUTO_CAPITALISATION,
  RPC_CHANNELS.input.SET_AUTO_CAPITALISATION,
  RPC_CHANNELS.input.GET_SEND_MESSAGE_KEY,
  RPC_CHANNELS.input.SET_SEND_MESSAGE_KEY,
  RPC_CHANNELS.input.GET_SPELL_CHECK,
  RPC_CHANNELS.input.SET_SPELL_CHECK,
  RPC_CHANNELS.power.GET_KEEP_AWAKE,
  RPC_CHANNELS.caching.GET_EXTENDED_PROMPT_CACHE,
  RPC_CHANNELS.caching.SET_EXTENDED_PROMPT_CACHE,
  RPC_CHANNELS.caching.GET_ENABLE_1M_CONTEXT,
  RPC_CHANNELS.caching.SET_ENABLE_1M_CONTEXT,
  RPC_CHANNELS.sessions.GET_MODEL,
  RPC_CHANNELS.sessions.SET_MODEL,
  RPC_CHANNELS.settings.GET_DEFAULT_THINKING_LEVEL,
  RPC_CHANNELS.settings.SET_DEFAULT_THINKING_LEVEL,
  RPC_CHANNELS.tools.GET_BROWSER_TOOL_ENABLED,
  RPC_CHANNELS.tools.SET_BROWSER_TOOL_ENABLED,
  RPC_CHANNELS.tools.GET_BROWSER_DIAGNOSTICS_ENABLED,
  RPC_CHANNELS.tools.SET_BROWSER_DIAGNOSTICS_ENABLED,
  RPC_CHANNELS.settings.GET_NETWORK_PROXY,
  RPC_CHANNELS.settings.GET_FREE_STORAGE,
  RPC_CHANNELS.settings.SET_FREE_STORAGE,
  RPC_CHANNELS.dialog.OPEN_FOLDER,
] as const

export function registerSettingsHandlers(server: RpcServer, deps: HandlerDeps): void {
  const refreshProviderSettings = async () => {
    await Promise.all(getLlmConnections().map(connection =>
      deps.sessionManager.refreshConnectionRuntime(connection.slug)
    ))
  }

  // ============================================================
  // Settings - Default Thinking Level (App-Level)
  // ============================================================

  server.handle(RPC_CHANNELS.settings.GET_DEFAULT_THINKING_LEVEL, async () => {
    return getDefaultThinkingLevel()
  })

  server.handle(RPC_CHANNELS.settings.SET_DEFAULT_THINKING_LEVEL, async (_ctx, level: string) => {
    if (!isValidThinkingLevel(level)) {
      throw new Error(`Invalid thinking level: ${level}. Valid values: ${VALID_THINKING_LEVELS_LIST}`)
    }
    const success = setDefaultThinkingLevel(level)
    if (!success) {
      throw new Error('Failed to persist default thinking level')
    }
    return { success: true }
  })

  // ============================================================
  // Settings - Model (Session-Specific)
  // ============================================================

  // Get session-specific model
  server.handle(RPC_CHANNELS.sessions.GET_MODEL, async (_ctx, sessionId: string, _workspaceId: string): Promise<string | null> => {
    const session = await deps.sessionManager.getSession(sessionId)
    return session?.model ?? null
  })

  // Set session-specific model (and optionally connection)
  server.handle(RPC_CHANNELS.sessions.SET_MODEL, async (ctx, sessionId: string, workspaceId: string, model: string | null, connection?: string) => {
    assertChatGptPlanDesktopAccess(connection, ctx?.desktopClient)
    await deps.sessionManager.updateSessionModel(sessionId, workspaceId, model, connection, ctx?.desktopClient === true)
    if (model && connection) {
      const connectionChanged = getDefaultLlmConnection() !== normalizeLlmConnectionSlug(connection)
      if (!setDefaultLlmSelection(connection, model)) {
        throw new Error(`Failed to persist model selection for connection: ${connection}`)
      }
      if (connectionChanged) {
        await deps.sessionManager.reinitializeAuth(connection)
      }
    }
    deps.platform.logger.info(`Session ${sessionId} model updated to: ${model}${connection ? ` (connection: ${connection})` : ''}`)
  })

  // Open native folder dialog for selecting working directory (routed to client)
  server.handle(RPC_CHANNELS.dialog.OPEN_FOLDER, async (ctx) => {
    const result = await requestClientOpenFileDialog(server, ctx.clientId, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Working Directory',
    })
    return result.canceled ? null : result.filePaths[0]
  })

  // ============================================================
  // Workspace Settings (per-workspace configuration)
  // ============================================================

  // Get workspace settings (model, permission mode, working directory, credential strategy)
  server.handle(RPC_CHANNELS.workspace.SETTINGS_GET, async (ctx, workspaceId: string) => {
    if (!getWorkspaceByNameOrId(workspaceId)) {
      deps.platform.logger.error(`Workspace not found: ${workspaceId}`)
      return null
    }
    return deps.sessionManager.withProjectLifecycle(workspaceId, async workspace => {
      const { loadWorkspaceConfig } = await import('@craft-agent/shared/workspaces')
      const config = loadWorkspaceConfig(workspace.rootPath)
      const defaultLlmConnection = config?.defaults?.defaultLlmConnection

      return {
        name: workspace.name,
        model: config?.defaults?.model,
        permissionMode: workspace.defaultPermissionMode,
        cyclablePermissionModes: config?.defaults?.cyclablePermissionModes,
        thinkingLevel: normalizeThinkingLevel(config?.defaults?.thinkingLevel),
        workingDirectory: config?.defaults?.workingDirectory,
        localMcpEnabled: workspace.localMcpEnabled ?? false,
        automationsEnabled: workspace.automationsEnabled ?? false,
        defaultLlmConnection: defaultLlmConnection === CHATGPT_PLAN_CONNECTION_SLUG && ctx?.desktopClient !== true
          ? undefined
          : defaultLlmConnection,
        enabledSourceSlugs: resolveHostGrantedSourceSlugs(
          workspace.defaultEnabledSourceRefs,
          loadWorkspaceSources(workspace.rootPath, workspace.id),
        ),
      }
    })
  })

  // Update a workspace setting
  server.handle(RPC_CHANNELS.workspace.SETTINGS_UPDATE, async (ctx, workspaceId: string, key: string, value: unknown) => {
    getWorkspaceOrThrow(workspaceId)
    let normalizedValue = key === 'workingDirectory' && typeof value === 'string'
      ? value.trim()
      : value

    // Validate key is a known workspace setting
    const validKeys = ['name', 'model', 'enabledSourceSlugs', 'permissionMode', 'cyclablePermissionModes', 'thinkingLevel', 'workingDirectory', 'localMcpEnabled', 'automationsEnabled', 'defaultLlmConnection']
    if (!validKeys.includes(key)) {
      throw new Error(`Invalid workspace setting key: ${key}. Valid keys: ${validKeys.join(', ')}`)
    }

    // Validate defaultLlmConnection exists before saving
    if (key === 'defaultLlmConnection' && normalizedValue !== undefined && normalizedValue !== null) {
      assertChatGptPlanDesktopAccess(normalizedValue, ctx?.desktopClient)
      const { getLlmConnection } = await import('@craft-agent/shared/config/storage')
      if (!getLlmConnection(normalizedValue as string)) {
        throw new Error(`LLM connection "${normalizedValue}" not found`)
      }
    }

    // Executable defaults live in the Host registry. Project files cannot grant
    // themselves execute mode, automatic Sources, local subprocesses, or Automations.
    if (key === 'permissionMode' || key === 'enabledSourceSlugs' || key === 'localMcpEnabled' || key === 'automationsEnabled') {
      await deps.sessionManager.updateProjectHostSetting(workspaceId, key, normalizedValue)
      deps.platform.logger.info(`Host-owned Project setting updated: ${key}`)
      return { success: true }
    }

    await deps.sessionManager.withProjectLifecycle(workspaceId, async workspace => {
      if (key === 'workingDirectory' && normalizedValue !== undefined && normalizedValue !== null) {
        const validation = isValidWorkingDirectory(String(normalizedValue))
        if (!validation.valid) throw new Error(validation.reason!)
        normalizedValue = grantWorkspaceWorkingDirectory(
          workspace.id,
          String(normalizedValue),
        ).workingDirectory
      }

      const { loadWorkspaceConfig, saveWorkspaceConfig } = await import('@craft-agent/shared/workspaces')
      const config = loadWorkspaceConfig(workspace.rootPath)
      if (!config) throw new Error(`Failed to load workspace config: ${workspaceId}`)

      if (key === 'name') {
        config.name = String(normalizedValue).trim()
      } else {
        config.defaults = config.defaults || {}
        ;(config.defaults as Record<string, unknown>)[key] = normalizedValue
      }

      saveWorkspaceConfig(workspace.rootPath, config)
      if (key === 'name') updateWorkspaceName(workspace.id, config.name)
      deps.platform.logger.info(`Workspace setting updated: ${key} = ${JSON.stringify(normalizedValue)}`)
    })
  })

  // ============================================================
  // User Preferences
  // ============================================================

  // Read user preferences file
  server.handle(RPC_CHANNELS.preferences.READ, async () => {
    const path = getPreferencesPath()
    if (!existsSync(path)) {
      return { content: '{}', exists: false, path }
    }
    return { content: readFileSync(path, 'utf-8'), exists: true, path }
  })

  // Write user preferences file (validates JSON before saving)
  server.handle(RPC_CHANNELS.preferences.WRITE, async (_, content: string) => {
    try {
      JSON.parse(content) // Validate JSON
      const path = getPreferencesPath()
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content, 'utf-8')
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  server.handle(RPC_CHANNELS.userProfile.READ, async () => {
    const path = getUserProfilePath()
    try {
      return { content: readFileSync(path, 'utf-8'), exists: true, path }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return { content: '', exists: false, path }
    }
  })

  server.handle(RPC_CHANNELS.userProfile.WRITE, async (_, content: string) => {
    try {
      saveUserProfileMarkdown(content)
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  server.handle(RPC_CHANNELS.systemInstructions.READ, async () => {
    const path = getSystemInstructionsPath()
    try {
      return { content: readFileSync(path, 'utf-8'), exists: true, path }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return { content: '', exists: false, path }
    }
  })

  server.handle(RPC_CHANNELS.systemInstructions.WRITE, async (_, content: string) => {
    try {
      saveSystemInstructionsMarkdown(content)
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  // ============================================================
  // Session Drafts (persisted input text and authorized attachment refs)
  // ============================================================

  // Get draft for a session (text + attachment refs)
  server.handle(RPC_CHANNELS.drafts.GET, async (_ctx, sessionId: string) => {
    return getSessionDraft(sessionId)
  })

  // Set draft for a session (empty drafts are cleared)
  server.handle(RPC_CHANNELS.drafts.SET, async (ctx, sessionId: string, draft: import('@craft-agent/shared/config').SessionDraft) => {
    if (requiresUserAttachmentAuthorization(ctx, deps) && Array.isArray(draft.attachments)) {
      const attachments = draft.attachments.flatMap(ref => {
        if (!ref) return []
        if (resolveAuthorizedUserAttachment(ref.path)) return [ref]
        // Storage may discard malformed content; never leave an unauthorized disk path behind.
        return ref.content ? [{ ...ref, path: `inline:${ref.name}` }] : []
      })
      if (attachments.length !== draft.attachments.length) {
        deps.platform.logger.warn('[drafts:set] stripped unauthorized attachment paths')
      }
      draft = { ...draft, attachments }
    }
    setSessionDraft(sessionId, draft)
  })

  // Delete draft for a session
  server.handle(RPC_CHANNELS.drafts.DELETE, async (_ctx, sessionId: string) => {
    deleteSessionDraft(sessionId)
  })

  // Get all drafts (for loading on app start)
  server.handle(RPC_CHANNELS.drafts.GET_ALL, async () => {
    return getAllSessionDrafts()
  })

  // Report (once) where an unreadable drafts store was preserved
  server.handle(RPC_CHANNELS.drafts.TAKE_RECOVERY, async () => {
    return takeDraftsRecovery()
  })

  // ============================================================
  // Input Settings
  // ============================================================

  // Get auto-capitalisation setting
  server.handle(RPC_CHANNELS.input.GET_AUTO_CAPITALISATION, async () => {
    const { getAutoCapitalisation } = await import('@craft-agent/shared/config/storage')
    return getAutoCapitalisation()
  })

  // Set auto-capitalisation setting
  server.handle(RPC_CHANNELS.input.SET_AUTO_CAPITALISATION, async (_ctx, enabled: boolean) => {
    const { setAutoCapitalisation } = await import('@craft-agent/shared/config/storage')
    setAutoCapitalisation(enabled)
  })

  // Get send message key setting
  server.handle(RPC_CHANNELS.input.GET_SEND_MESSAGE_KEY, async () => {
    const { getSendMessageKey } = await import('@craft-agent/shared/config/storage')
    return getSendMessageKey()
  })

  // Set send message key setting
  server.handle(RPC_CHANNELS.input.SET_SEND_MESSAGE_KEY, async (_ctx, key: 'enter' | 'cmd-enter') => {
    const { setSendMessageKey } = await import('@craft-agent/shared/config/storage')
    setSendMessageKey(key)
  })

  // Get spell check setting
  server.handle(RPC_CHANNELS.input.GET_SPELL_CHECK, async () => {
    const { getSpellCheck } = await import('@craft-agent/shared/config/storage')
    return getSpellCheck()
  })

  // Set spell check setting
  server.handle(RPC_CHANNELS.input.SET_SPELL_CHECK, async (_ctx, enabled: boolean) => {
    const { setSpellCheck } = await import('@craft-agent/shared/config/storage')
    setSpellCheck(enabled)
  })

  // ============================================================
  // Power Settings
  // ============================================================

  // Get keep awake while running setting
  server.handle(RPC_CHANNELS.power.GET_KEEP_AWAKE, async () => {
    const { getKeepAwakeWhileRunning } = await import('@craft-agent/shared/config/storage')
    return getKeepAwakeWhileRunning()
  })

  // ============================================================
  // Prompt Caching Settings
  // ============================================================

  // Get extended prompt cache (1h TTL) setting
  server.handle(RPC_CHANNELS.caching.GET_EXTENDED_PROMPT_CACHE, async () => {
    const { getExtendedPromptCache } = await import('@craft-agent/shared/config/storage')
    return getExtendedPromptCache()
  })

  // Set extended prompt cache (1h TTL) setting
  server.handle(RPC_CHANNELS.caching.SET_EXTENDED_PROMPT_CACHE, async (_ctx, enabled: boolean) => {
    const { setExtendedPromptCache } = await import('@craft-agent/shared/config/storage')
    setExtendedPromptCache(enabled)
    await refreshProviderSettings()
  })

  // Get 1M context window setting
  server.handle(RPC_CHANNELS.caching.GET_ENABLE_1M_CONTEXT, async () => {
    const { getEnable1MContext } = await import('@craft-agent/shared/config/storage')
    return getEnable1MContext()
  })

  // Set 1M context window setting
  server.handle(RPC_CHANNELS.caching.SET_ENABLE_1M_CONTEXT, async (_ctx, enabled: boolean) => {
    const { setEnable1MContext } = await import('@craft-agent/shared/config/storage')
    setEnable1MContext(enabled)
    await refreshProviderSettings()
  })

  // ============================================================
  // Tools Settings
  // ============================================================

  server.handle(RPC_CHANNELS.tools.GET_BROWSER_TOOL_ENABLED, async () => {
    const { getBrowserToolEnabled } = await import('@craft-agent/shared/config/storage')
    return getBrowserToolEnabled()
  })

  server.handle(RPC_CHANNELS.tools.SET_BROWSER_TOOL_ENABLED, async (_ctx, enabled: boolean) => {
    const { setBrowserToolEnabled } = await import('@craft-agent/shared/config/storage')
    setBrowserToolEnabled(enabled)
  })

  server.handle(RPC_CHANNELS.tools.GET_BROWSER_DIAGNOSTICS_ENABLED, async () => {
    const { getBrowserDiagnosticsEnabled } = await import('@craft-agent/shared/config/storage')
    return getBrowserDiagnosticsEnabled()
  })

  server.handle(RPC_CHANNELS.tools.SET_BROWSER_DIAGNOSTICS_ENABLED, async (_ctx, enabled: boolean) => {
    const { setBrowserDiagnosticsEnabled } = await import('@craft-agent/shared/config/storage')
    setBrowserDiagnosticsEnabled(enabled)
  })

  // ============================================================
  // Network Proxy Settings
  // ============================================================

  server.handle(RPC_CHANNELS.settings.GET_FREE_STORAGE, async () => {
    const { getFreeConversationStorage } = await import('@craft-agent/shared/workspaces')
    const storage = getFreeConversationStorage()
    try {
      await deps.sessionManager.waitForInit(FREE_CONVERSATION_WORKSPACE_ID)
      return storage
    } catch {
      // The disk may already be back online, but the index needs a restart.
      return { ...storage, unavailable: true }
    }
  })
  server.handle(RPC_CHANNELS.settings.SET_FREE_STORAGE, async (_ctx, parent: string | null) => {
    const { scheduleFreeConversationStorage } = await import('@craft-agent/shared/workspaces')
    return scheduleFreeConversationStorage(parent)
  })

  // Get network proxy settings
  server.handle(RPC_CHANNELS.settings.GET_NETWORK_PROXY, async () => {
    const { getNetworkProxySettings } = await import('@craft-agent/shared/config/storage')
    return getNetworkProxySettings()
  })
}
