// input: Electron app lifecycle, user config, workspace state, and local server runtime
// output: Desktop bootstrap, startup-only recovery, domain IPC registration, trusted file grants, windows, and cleanup
// pos: Coordinates the Electron shell around the shared Storyflow server core

import { startShellEnvLoad, whenShellEnvReady } from './shell-env'
import { registerUserFileDialogHandlers } from './file-dialog'

import { app, BrowserWindow, ipcMain, nativeImage, nativeTheme, net, shell, screen } from 'electron'
import { randomUUID } from 'crypto'
import { homedir } from 'os'

// Initialize i18n for main process (menus, dialogs, etc.)
import { setupI18n } from '@craft-agent/shared/i18n'
setupI18n()

import { dirname, join, delimiter } from 'path'
import { existsSync, mkdirSync } from 'fs'
import { FREE_CONVERSATION_WORKSPACE_ID, RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { SessionManager, setSessionPlatform, setSessionRuntimeHooks } from '@craft-agent/server-core/sessions'
import { registerAllRpcHandlers } from './handlers/index'
import { registerShellIpc } from './handlers/shell-ipc'
import { registerClientAuthIpc } from './handlers/client-auth-ipc'
import { registerMarketIpc } from './handlers/market-ipc'
import { registerFeedbackIpc } from './handlers/feedback-ipc'
import { registerDiagnosticBundleIpc } from './handlers/diagnostic-bundle-ipc'
import { registerHostIpc } from './handlers/host-ipc'
import { registerChatGptPlanIpc } from './handlers/chatgpt-plan-ipc'
import { createChatGptPlanService } from './chatgpt-plan'
import { registerCoreRpcHandlers, cleanupSessionFileWatchForClient } from '@craft-agent/server-core/handlers/rpc'
import type { PlatformServices } from '@craft-agent/server-core/runtime'
import { CLIENT_AUTH_IPC_CHANNELS } from '../shared/types'
import { createElectronPlatform } from './platform'
import type { HandlerDeps } from './handlers/handler-deps'
import { bootstrapServer, acquireServerLock, loadServerTls, localServerEndpoint, type ServerInstance } from '@craft-agent/server-core/bootstrap'
import { createMessagingBootstrap, type MessagingBootstrapHandle } from '@craft-agent/messaging-gateway'
import { getCredentialManager } from '@craft-agent/shared/credentials'
import { initModelRefreshService, resolveModelRefreshCredentials, setFetcherPlatform } from '@craft-agent/server-core/model-fetchers'
import { setSearchPlatform, setImageProcessor } from '@craft-agent/server-core/services'
import { createApplicationMenu } from './menu'
import { WindowManager } from './window-manager'
import { loadWindowState, saveWindowState } from './window-state'
import {
  getLlmConnection, loadStoredConfig, restoreStoredConfigBackup, getServerConfig,
  getWorkspaces,
  isManagedLlmConnectionSlug,
  MANAGED_LLM_CONNECTION_SLUG,
  MANAGED_LLM_CONNECTION_SLUGS,
  migrateRemoteServerCredentialsOnStartup,
} from '@craft-agent/shared/config'
import { initializeDocs } from '@craft-agent/shared/docs'
import { initializeReleaseNotes } from '@craft-agent/shared/release-notes'
import { seedDefaultAgentResources } from '@craft-agent/shared/agent-defaults'
import { ensureDefaultPermissions } from '@craft-agent/shared/agent/permissions-config'
import { ensureToolIcons, ensurePresetThemes } from '@craft-agent/shared/config'
import { setBundledAssetsRoot } from '@craft-agent/shared/utils'
import { setPowerShellValidatorRoot } from '@craft-agent/shared/agent'
import { handleDeepLink, parseDeepLink, type DeepLinkTarget } from './deep-link'
import { BrowserPaneManager } from './browser-pane-manager'
import { registerThumbnailScheme, registerThumbnailHandler } from './thumbnail-protocol'
import log, { isDebugMode, mainLog, getLogFilePath, getMessagingGatewayLogFilePath, messagingGatewayLog } from './logger'
import { installDiagnosticLog } from './diagnostic-log'
import { configurePerfTracking, enableDebug, formatPerfMetric } from '@craft-agent/shared/utils'
import {
  isRestorableWindowWorkspace,
  resolvePersistedWindowsAfterClose,
  resolveActivateWindowWorkspaceId,
  resolveStartupWindowWorkspaceId,
  shouldSaveOpenWindowsOnQuit,
  shouldRestoreWorkspaceWindowsOnOrdinaryStartup,
} from './startup-window'
import { registerPiModelResolver } from '@craft-agent/shared/config'
import { getPiModelsForAuthProvider, getAllPiModels } from '@craft-agent/shared/config'
import { initNotificationService, initBadgeIcon, initInstanceBadge, updateBadgeCount } from './notifications'
import {
  checkForUpdatesOnLaunch,
  isUpdating,
  setAutoUpdateEventSink,
  setUpdateInstallPreparation,
  UpdateInstallCancelledError,
} from './auto-update'
import { CONFIG_DIR } from '@craft-agent/shared/config/paths'
import { recordStartupFailure, showStartupRecovery } from './startup-recovery'
import { createQuitCoordinator } from './quit-coordinator'
import type { EventSink } from '@craft-agent/server-core/transport'
import { validateGitBashPath, checkVCRedistInstalled } from '@craft-agent/server-core/services'
import { getStartupRelaunchArgs, OVERRIDE_UNVERIFIED_HOST_OWNER_ARG, shouldCreateWindowsAfterStartup } from './startup-state'
import {
  createClientAuthConfigFromRuntimeEnv,
  createClientAuthService,
  type ClientAuthService,
  type ClientAuthState,
} from './client-auth'
import { classifyModelAccessRefreshFailure } from './client-auth-broker'
import { readClientAuthOverrides } from './client-auth-overrides'
import { createClientAuthSessionStore } from './client-auth-session-store'
import {
  DEFAULT_TOOL_GATEWAY_BASE_URL,
  MODEL_ACCESS_BROKER_TOKEN_ENV,
  MODEL_ACCESS_BROKER_URL_ENV,
  TOOL_BROKER_TOKEN_ENV,
  TOOL_BROKER_URL_ENV,
  startManagedCapabilityBroker,
  type ManagedCapabilityBroker,
} from './managed-capability-broker'
import { resolveElectronRuntimePaths } from './runtime-paths'
import {
  createSkillsMarketCatalogLoader,
  listSkillsFromMarket,
} from './skills-market-client'

// Initialize electron-log for renderer process support
log.initialize()
// main.log stays off in packaged builds; this content-free log is the only record they keep.
if (process.env.CRAFT_DISABLE_FILE_LOG !== '1') {
  installDiagnosticLog(log, join(app.getPath('userData'), 'logs', 'diagnostics.jsonl'), app.getVersion())
}

// Enable debug/perf in dev mode (running from source)
if (isDebugMode) {
  process.env.CRAFT_DEBUG = '1'
  enableDebug()
  configurePerfTracking({
    enabled: true,
    onMetric: metric => {
      mainLog.debug(formatPerfMetric(metric))
    },
  })
}

// Bundle CLI tools: resolve platform-specific uv binary and wrapper scripts.
// These are available to all agent Bash sessions via CRAFT_UV, CRAFT_SCRIPTS env vars
// and PATH prepend. uv auto-downloads Python 3.12 on first use (~5s, then cached).
function configureRuntimePaths(): void {
  // In packaged app: runtime resources are single-rooted at app/dist/resources/.
  // In dev: resources are at __dirname/../resources/ (sibling of dist/)
  const runtimePaths = resolveElectronRuntimePaths({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    dirname: __dirname,
    cwd: process.cwd(),
    platform: process.platform,
    arch: process.arch,
  })

  const bundledUvExists = existsSync(runtimePaths.uvBinary)
  const fallbackUv = bundledUvExists ? null : 'uv'

  // Runtime resolver hints for shared session tools
  process.env.CRAFT_IS_PACKAGED = app.isPackaged ? '1' : '0'
  process.env.CRAFT_RESOURCES_BASE = runtimePaths.resourcesBase
  process.env.CRAFT_APP_ROOT = runtimePaths.appRoot

  process.env.CRAFT_UV = bundledUvExists ? runtimePaths.uvBinary : (fallbackUv ?? runtimePaths.uvBinary)

  // Bun runtime (packaged builds should prefer bundled runtime over PATH)
  if (existsSync(runtimePaths.bunBinary)) {
    process.env.CRAFT_BUN = runtimePaths.bunBinary
  }

  process.env.CRAFT_SCRIPTS = runtimePaths.scriptsDir
  process.env.CRAFT_COMMANDS_ENTRY = runtimePaths.commandsEntry
  process.env.CRAFT_CLI_ENTRY = runtimePaths.cliEntry
  process.env.CRAFT_COMMANDS_DOC_PATH = runtimePaths.commandsDocPath
  process.env.CRAFT_CLI_DOC_PATH = process.env.CRAFT_COMMANDS_DOC_PATH
  process.env.CRAFT_AGENT_VERSION = app.getVersion()
  // Prepend both generic wrappers dir and platform uv dir:
  // - binDir exposes wrapper commands (pdf-tool, docx-tool, ...)
  // - uvPlatformDir exposes raw `uv` for direct shell usage / debugging
  process.env.PATH = `${dirname(runtimePaths.bunBinary)}${delimiter}${runtimePaths.binDir}${delimiter}${runtimePaths.uvPlatformDir}${delimiter}${process.env.PATH}`

  if (!bundledUvExists) {
    mainLog.warn('Bundled uv binary missing, CLI document tools may fail unless uv is available on PATH.', {
      expectedUvPath: runtimePaths.uvBinary,
      usingCraftUv: process.env.CRAFT_UV,
    })
  }

  if (isDebugMode) {
    mainLog.info('CLI tools configured:', {
      uvBinary: process.env.CRAFT_UV,
      binDir: runtimePaths.binDir,
      scriptsDir: runtimePaths.scriptsDir,
      bundledUvExists,
    })
  }
}

// Register Pi model resolver so llm-connections.ts can resolve Pi models
// without importing @earendil-works/pi-ai (which breaks the Vite renderer build)
registerPiModelResolver((piAuthProvider) =>
  piAuthProvider ? getPiModelsForAuthProvider(piAuthProvider) : getAllPiModels()
)

// Custom URL scheme for deeplinks (e.g., craftagents://auth-complete)
// Supports multi-instance dev: CRAFT_DEEPLINK_SCHEME env var (craftagents1, craftagents2, etc.)
const DEEPLINK_SCHEME = process.env.CRAFT_DEEPLINK_SCHEME || 'craftagents'

let windowManager: WindowManager | null = null
let sessionManager: SessionManager | null = null
let clientAuthService: ClientAuthService | null = null
let managedCapabilityBroker: ManagedCapabilityBroker | null = null
let browserPaneManager: BrowserPaneManager | null = null
let moduleSink: EventSink | null = null
let moduleClientResolver: ((webContentsId: number) => string | undefined) | null = null
let embeddedServerStarting: Promise<ServerInstance<SessionManager>> | null = null
let mainStopping = false
let recovering = false
let fatalStartup = false
let mainStartupSucceeded = false
// Host readiness permits window creation; runtime also requires first loads and the full bootstrap.
let mainRuntimeStarted = false
let mainStartupIsHeadless = !!process.env.CRAFT_HEADLESS

// Messaging gateway: the bootstrap handle is created once sessionManager is
// available (inside createHandlerDeps) and populated with the WS publisher
// after bootstrapServer resolves. Both hosts (Electron + standalone) wire
// through createMessagingBootstrap — do not construct MessagingGatewayRegistry
// directly.
let messagingHandle: MessagingBootstrapHandle | null = null

// Store pending deep link if app not ready yet (cold start)
let pendingDeepLink: string | null = process.argv.find(arg => arg.startsWith(`${DEEPLINK_SCHEME}://`)) ?? null

// Register as default protocol client for craftagents:// URLs
// This must be done before app.whenReady() on some platforms
if (process.defaultApp) {
  // Development mode: need to pass the app path
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(DEEPLINK_SCHEME, process.execPath, [process.argv[1]])
  }
} else {
  // Production mode
  app.setAsDefaultProtocolClient(DEEPLINK_SCHEME)
}

// Apply network proxy settings early (Node-level only — Electron sessions require app.whenReady)
import { applyConfiguredProxySettings } from './network-proxy'

// Register thumbnail:// custom protocol for file preview thumbnails in the sidebar.
// Must happen before app.whenReady() — Electron requires early scheme registration.
registerThumbnailScheme()

// Handle deeplink on macOS (when app is already running)
app.on('open-url', (event, url) => {
  event.preventDefault()
  mainLog.info('Received deeplink:', url)

  if (windowManager && mainStartupSucceeded) {
    handleDeepLink(url, windowManager, moduleSink ?? undefined, moduleClientResolver ?? undefined).catch(err => {
      mainLog.error('Failed to handle deep link:', err)
    })
  } else {
    // App not ready - store for later
    pendingDeepLink = url
  }
})

// Handle deeplink on Windows/Linux (single instance check)
const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  // stderr, not mainLog: the logger may not be ready and the process exits at once.
  console.error('[storyflow] Another instance holds the single-instance lock; handing off and exiting.')
  app.quit()
} else {
  app.on('second-instance', (_event, commandLine, _workingDirectory) => {
    // Someone tried to run a second instance, we should focus our window.
    // On Windows/Linux, the deeplink is in commandLine
    const url = commandLine.find(arg => arg.startsWith(`${DEEPLINK_SCHEME}://`))
    if (url && windowManager && mainStartupSucceeded) {
      mainLog.info('Received deeplink from second instance:', url)
      handleDeepLink(url, windowManager, moduleSink ?? undefined, moduleClientResolver ?? undefined).catch(err => {
        mainLog.error('Failed to handle deep link:', err)
      })
    } else if (url) {
      pendingDeepLink = url
    } else if (windowManager) {
      // No deep link - just focus the first window
      const windows = windowManager.getAllWindows()
      if (windows.length > 0) {
        const win = windows[0].window
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
    }
  })
}

// Helper to create initial windows on startup
async function createInitialWindows(deepLink: DeepLinkTarget | null = null): Promise<BrowserWindow | undefined> {
  if (!windowManager) return

  // Load saved window state
  const savedState = loadWindowState()
  const workspaces = getWorkspaces()
  const isRestorable = (workspaceId: string) => isRestorableWindowWorkspace(
    workspaceId,
    workspaces,
    id => Boolean(getCredentialManager().peekRemoteServerToken(id)),
  )

  if (savedState?.windows.length && shouldRestoreWorkspaceWindowsOnOrdinaryStartup({ savedWindowCount: savedState.windows.length })) {
    const restored = savedState.windows.filter(saved => isRestorable(saved.workspaceId))
    const targetWorkspaceId = deepLink?.workspaceId ?? savedState.lastFocusedWorkspaceId
    const targetWindow = deepLink && !deepLink.windowMode
      ? restored.find(saved => saved.workspaceId === targetWorkspaceId)
        ?? (deepLink.workspaceId ? undefined : restored[0])
      : undefined
    let deepLinkWindow: BrowserWindow | undefined

    for (const saved of restored) {
      mainLog.info(`Restoring window: workspaceId=${saved.workspaceId}, url=${saved.url ?? 'none'}`)
      const win = windowManager.createWindow({
        workspaceId: saved.workspaceId,
        restoreUrl: saved.url,
        startupSource: saved === targetWindow ? 'external' : undefined,
      })
      if (saved === targetWindow) deepLinkWindow = win
      const visible = screen.getAllDisplays().some(({ workArea }) =>
        saved.bounds.x + saved.bounds.width > workArea.x && saved.bounds.x < workArea.x + workArea.width
        && saved.bounds.y >= workArea.y && saved.bounds.y < workArea.y + workArea.height - 32)
      if (visible) win.setBounds(saved.bounds)
      else win.center()
    }

    if (restored.length > 0) {
      mainLog.info(`Restored ${restored.length} window(s) from saved state`)
      await windowManager.waitForInitialLoads()
      return deepLinkWindow
    }
  }

  const requestedWorkspaceId = deepLink?.workspaceId
  const startupWorkspaceId = requestedWorkspaceId && isRestorable(requestedWorkspaceId)
    ? requestedWorkspaceId
    : resolveStartupWindowWorkspaceId(workspaces)
  const opensDeepLink = deepLink && (!requestedWorkspaceId || startupWorkspaceId === requestedWorkspaceId)
  const win = windowManager.createWindow({ workspaceId: startupWorkspaceId, startupSource: opensDeepLink ? 'external' : undefined })
  mainLog.info(startupWorkspaceId
    ? `Created startup window for workspace: ${startupWorkspaceId}`
    : 'Created project hub window without a workspace')
  await windowManager.waitForInitialLoads()
  return opensDeepLink ? win : undefined
}

async function recoverStartup(error: unknown, stage: string): Promise<void> {
  if (mainRuntimeStarted) {
    recordStartupFailure(error, stage)
    return
  }
  if (recovering || mainStopping) return
  recovering = true
  mainStartupSucceeded = false
  fatalStartup = true
  // Stop accepting work while the independent recovery dialog awaits a choice.
  const preparation = quitCoordinator.prepare()
  try {
    if (!mainStartupIsHeadless) {
      const choice = await showStartupRecovery(error, stage)
      if (choice.restart) {
        app.relaunch({ args: getStartupRelaunchArgs(process.argv, choice) })
        fatalStartup = false
      }
    } else recordStartupFailure(error, stage)
  } finally {
    await preparation
    app.exit(fatalStartup ? 1 : 0)
  }
}

app.whenReady().then(async () => {
  if (!gotTheLock) return
  try {
  configureRuntimePaths()
  {
    mkdirSync(CONFIG_DIR, { recursive: true })
    await acquireServerLock(mainLog, { overrideUnverifiedOwner: process.argv.includes(OVERRIDE_UNVERIFIED_HOST_OWNER_ARG) })
    const backup = process.argv.find(arg => arg.startsWith('--restore-config-backup='))?.split('=').slice(1).join('=')
    if (backup) restoreStoredConfigBackup(backup)
    loadStoredConfig()
  }

  // Export packaged state as env var so logger.ts (and headless Bun) don't need 'electron'
  process.env.CRAFT_IS_PACKAGED = app.isPackaged ? 'true' : 'false'

  // Register bundled assets root so all seeding functions can find their files
  // (docs, permissions, themes, tool-icons resolve via getBundledAssetsDir)
  setBundledAssetsRoot(__dirname)

  // Register PowerShell validator root so it can find the bundled parser script
  // (Windows only: validates PowerShell commands in Explore mode using AST analysis)
  setPowerShellValidatorRoot(join(__dirname, 'resources'))

  // Initialize bundled docs
  try { initializeDocs() } catch (error) { recordStartupFailure(error, 'optional-docs') }

  // Initialize bundled release notes
  try { initializeReleaseNotes() } catch (error) { recordStartupFailure(error, 'optional-release-notes') }

  // Seed product-wide Skills and Sources. Domain Skills remain explicit project installs.
  seedDefaultAgentResources()

  // Ensure default permissions file exists (copies bundled default.json on first run)
  ensureDefaultPermissions()

  // Seed tool icons to ~/.craft-agent/tool-icons/ (copies bundled SVGs on first run)
  try { ensureToolIcons() } catch (error) { recordStartupFailure(error, 'optional-icons') }

  // Seed preset themes to ~/.craft-agent/themes/ (copies bundled theme JSONs on first run)
  try { ensurePresetThemes() } catch (error) { recordStartupFailure(error, 'optional-themes') }

  // Register thumbnail:// protocol handler (scheme was registered earlier, before app.whenReady)
  registerThumbnailHandler()

  // Re-apply proxy settings now that Electron sessions are available
  // (first call before app.whenReady only configured Node-level proxy)
  await applyConfiguredProxySettings()

  // Keep the update plane independent from server bootstrap. A broken user-data
  // migration must not prevent Storyflow from discovering its repair release.
  if (app.isPackaged) {
    checkForUpdatesOnLaunch().catch(err => {
      mainLog.error('[auto-update] Launch check failed:', err)
    })
  } else {
    mainLog.info('[auto-update] Skipping auto-update in dev mode')
  }

  // Application menu is created after windowManager initialization (see below)

  // Set dock icon on macOS (required for dev mode, bundled apps use Info.plist)
  if (process.platform === 'darwin' && app.dock) {
    // In packaged app, resources are at dist/resources/ (same level as __dirname)
    // In dev, resources are at ../resources/ (sibling of dist/)
    const dockIconPath = [
      join(__dirname, 'resources/icon.png'),
      join(__dirname, '../resources/icon.png'),
    ].find(p => existsSync(p))

    if (dockIconPath) {
      app.dock.setIcon(dockIconPath)
      // Initialize badge icon for canvas-based badge overlay
      initBadgeIcon(dockIconPath)
    }

    // Multi-instance dev: show instance number badge on dock icon
    // CRAFT_INSTANCE_NUMBER is set by detect-instance.sh for numbered folders
    const instanceNum = process.env.CRAFT_INSTANCE_NUMBER
    if (instanceNum) {
      const num = parseInt(instanceNum, 10)
      if (!isNaN(num) && num > 0) {
        initInstanceBadge(num)
      }
    }
  }

    if (!process.env.CRAFT_SERVER_URL) {
      await migrateRemoteServerCredentialsOnStartup()
    }

    // Initialize window manager
    windowManager = new WindowManager(error => { void recoverStartup(error, 'window') }, () => mainRuntimeStarted)
    windowManager.setBeforeWindowDestroyed((closingWindow, remainingWindows) => {
      const windows = resolvePersistedWindowsAfterClose(remainingWindows, closingWindow)
      saveWindowState({ windows, lastFocusedWorkspaceId: windows[0]?.workspaceId })
    })

    // Create the application menu (needs windowManager for New Window action)
    createApplicationMenu(windowManager)

    // When CRAFT_SERVER_URL is set, this Electron instance is a thin client —
    // it only creates windows whose preload connects to the remote server.
    // Skip server-side initialization (SessionManager, model refresh, platform injection).
    const isClientOnly = !!process.env.CRAFT_SERVER_URL
    const isHeadless = !!process.env.CRAFT_HEADLESS
    mainStartupIsHeadless = isHeadless

    if (isClientOnly) {
      mainLog.info(`Client-only mode: CRAFT_SERVER_URL=${process.env.CRAFT_SERVER_URL} (server initialization skipped)`)
    }

    // Initialize notification service (always — triggered by server push events)
    initNotificationService(windowManager)

    // Initialize browser pane manager (always — even in headless, for deps wiring)
    browserPaneManager = new BrowserPaneManager()
    browserPaneManager.setWindowManager(windowManager)
    windowManager.installSidebarBrowser = window => browserPaneManager!.installSidebarBrowser(window)
    browserPaneManager.registerToolbarIpc()

    // Build real PlatformServices from Electron APIs
    const platform: PlatformServices = createElectronPlatform({
      app,
      nativeImage,
      shell,
      nativeTheme,
      logger: log,
      isDebugMode,
      getLogFilePath,
    })

    registerShellIpc({ windowManager, log: mainLog })

    registerUserFileDialogHandlers(!isClientOnly && !getServerConfig().enabled)

    const clientAuthOverrides = readClientAuthOverrides(app.getPath('userData'))
    const clientAuthOverrideKeys = Object.keys(clientAuthOverrides.values)
    if (clientAuthOverrideKeys.length > 0) {
      mainLog.info(`[client-auth] Applying overrides from ${clientAuthOverrides.filePath}: ${clientAuthOverrideKeys.join(', ')}`)
    }
    const clientAuthSessionStore = createClientAuthSessionStore()
    const initialClientAuthSession = await clientAuthSessionStore.load(error => {
      mainLog.warn('[client-auth] Failed to restore the saved session. Continuing startup without it.', error)
    })
    const broadcastClientAuthState = (nextState: ClientAuthState) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
          window.webContents.send(CLIENT_AUTH_IPC_CHANNELS.STATE_CHANGED, nextState)
        }
      }
    }
    const clientAuthConfig = createClientAuthConfigFromRuntimeEnv({
      ...process.env,
      ...clientAuthOverrides.values,
    })
    const managedModelAccessConfigured = Boolean(
      clientAuthConfig.authBrokerUrl ?? clientAuthConfig.feishuBrokerAuth?.brokerUrl,
    )
    const revokeManagedModelRuntimes = async (): Promise<void> => {
      if (!sessionManager) return
      await Promise.all(
        MANAGED_LLM_CONNECTION_SLUGS.map(slug =>
          sessionManager!.disposeConnectionRuntimes(slug)
        ),
      )
    }
    let modelRefreshService: ReturnType<typeof initModelRefreshService> | null = null
    const skillsMarketCatalog = createSkillsMarketCatalogLoader(async () => listSkillsFromMarket({
      token: await getSkillsMarketToken(),
      fetchImpl: (url, init) => net.fetch(url instanceof URL ? url.toString() : url, init),
    }))
    const authService = createClientAuthService(clientAuthConfig, {
      initialSession: initialClientAuthSession,
      sessionStore: clientAuthSessionStore,
      openExternal: (url) => shell.openExternal(url).then(() => undefined),
      onAuthChange: (change) => {
        skillsMarketCatalog.invalidate()
        broadcastClientAuthState(change.state)
        if (change.session && modelRefreshService) {
          for (const slug of MANAGED_LLM_CONNECTION_SLUGS) {
            void modelRefreshService.refreshAfterCredentialChange(slug).catch(error => {
              mainLog.warn(`[client-auth] Failed to refresh managed model catalog ${slug}:`, error)
            })
          }
        }
        if (!change.session) {
          void revokeManagedModelRuntimes().catch(error => {
            mainLog.warn('[client-auth] Failed to revoke managed model runtimes:', error)
          })
        }
      },
    })
    clientAuthService = authService
    const initialClientAuthState = authService.getState()
    if (initialClientAuthState.required) {
      mainLog.info(`[client-auth] Required (${initialClientAuthState.configured ? 'configured' : 'not configured'})`)
    }

    registerClientAuthIpc(authService)
    const getSkillsMarketToken = async (): Promise<string | undefined> => {
      return authService.getState().authenticated
        ? authService.issueSkillsMarketAccessToken()
        : undefined
    }
    const marketFetch = (url: string | URL | Request, init?: RequestInit) =>
      net.fetch(url instanceof URL ? url.toString() : url, init)
    registerMarketIpc({
      catalog: skillsMarketCatalog,
      authService,
      getToken: getSkillsMarketToken,
      fetchImpl: marketFetch,
    })
    registerFeedbackIpc({
      fetch: (url, init) => net.fetch(url, init),
    })
    registerDiagnosticBundleIpc({ getSessionManager: () => sessionManager })

    let scheduleDeferredRuntime: (() => void) | null = null

    if (!isClientOnly) {
      // Restore persisted Git Bash path on Windows (must happen before any SDK subprocess spawn)
      if (process.platform === 'win32') {
        const { getGitBashPath, clearGitBashPath } = await import('@craft-agent/shared/config')
        const gitBashPath = getGitBashPath()
        if (gitBashPath) {
          const validation = await validateGitBashPath(gitBashPath)
          if (validation.valid) {
            process.env.CLAUDE_CODE_GIT_BASH_PATH = validation.path
          } else {
            clearGitBashPath()
            delete process.env.CLAUDE_CODE_GIT_BASH_PATH
            mainLog.warn(`Cleared invalid persisted Git Bash path: ${gitBashPath}`)
          }
        }
      }

      // Check for VC++ Redistributable on Windows (required by onnxruntime / markitdown).
      // Without it, document conversion tools (PDF, PPTX, DOCX, XLSX) crash with DLL errors.
      // Sets env var so renderer can show an actionable toast with install button.
      if (process.platform === 'win32') {
        const vcCheck = checkVCRedistInstalled()
        if (!vcCheck.installed) {
          mainLog.warn('[vcredist]', vcCheck.message)
          process.env.CRAFT_VCREDIST_MISSING = '1'
          if (vcCheck.downloadUrl) {
            process.env.CRAFT_VCREDIST_URL = vcCheck.downloadUrl
          }
        } else if (isDebugMode) {
          mainLog.info('[vcredist]', vcCheck.message)
        }
      }

      // Pre-import power manager (async import needed for applyPlatformToSubsystems)
      const { onSessionStarted, onSessionStopped } = await import('./power-manager')

      // Client ID tracking for Electron IPC bridge (webContentsId → clientId)
      const clientMap = new Map<number, string>()
      const resolveClientId = (wcId: number) => clientMap.get(wcId)

      // Read embedded server config (Server settings page)
      const embeddedServerConfig = getServerConfig()
      const serverModeEnabled = embeddedServerConfig.enabled && !isClientOnly
      const managedConnection = getLlmConnection(MANAGED_LLM_CONNECTION_SLUG)

      if (!serverModeEnabled && !isClientOnly && managedModelAccessConfigured && managedConnection?.baseUrl) {
        try {
          managedCapabilityBroker = await startManagedCapabilityBroker({
            modelGatewayBaseUrl: managedConnection.baseUrl,
            toolGatewayBaseUrl: process.env.STORYFLOW_TOOL_GATEWAY_URL ?? DEFAULT_TOOL_GATEWAY_BASE_URL,
            isAuthenticated: () => authService.getState().authenticated,
            ensureModelAccessToken: (options) => authService.ensureModelAccessToken(options),
            ensureToolAccessToken: (options) => authService.ensureToolAccessToken(options),
          })
          Object.assign(process.env, managedCapabilityBroker.env)
        } catch (error) {
          mainLog.warn('[managed-capability] Failed to start local capability broker:', error)
        }
      }

      // Derive host/port/token from server config (or env overrides)
      const serverToken = serverModeEnabled && embeddedServerConfig.token
        ? embeddedServerConfig.token
        : randomUUID()
      const rpcHost = process.env.CRAFT_RPC_HOST
        ?? (serverModeEnabled ? '0.0.0.0' : '127.0.0.1')
      const rpcPort = process.env.CRAFT_RPC_PORT
        ? parseInt(process.env.CRAFT_RPC_PORT, 10)
        : (serverModeEnabled ? embeddedServerConfig.port : 0)

      const chatGptPlan = !serverModeEnabled && !isHeadless && ['127.0.0.1', 'localhost', '::1'].includes(rpcHost)
        ? createChatGptPlanService(url => shell.openExternal(url)) : undefined
      const desktopToken = chatGptPlan ? randomUUID() : undefined
      platform.getChatGptPlanAccessToken = chatGptPlan?.getAccessToken

      const tls = serverModeEnabled ? loadServerTls(
        process.env.CRAFT_RPC_TLS_CERT ?? embeddedServerConfig.tlsCertPath,
        process.env.CRAFT_RPC_TLS_KEY ?? embeddedServerConfig.tlsKeyPath,
        process.env.CRAFT_RPC_TLS_CA,
      ) : undefined
      // Validate local certificate identity before opening the listener.
      localServerEndpoint(rpcHost, rpcPort, tls)

      if (serverModeEnabled) {
        mainLog.info(`[server-mode] Enabled — binding ${rpcHost}:${rpcPort}${tls ? ' (TLS)' : ''}`)
      }

      // Bootstrap the WS RPC server via shared bootstrap function.
      embeddedServerStarting = bootstrapServer<SessionManager, HandlerDeps>({
        serverToken,
        desktopToken,
        reuseServerLock: true,
        rpcHost,
        rpcPort,
        tls,
        bundledAssetsRoot: __dirname,
        serverId: 'local',
        serverVersion: app.getVersion(),
        platformFactory: () => platform,
        applyPlatformToSubsystems: (p) => {
          setFetcherPlatform(p)
          setSessionPlatform(p)
          setSessionRuntimeHooks({
            updateBadgeCount,
            onSessionStarted,
            onSessionStopped,
            ensureManagedModelAccessToken: async (forceRefresh) => {
              if (serverModeEnabled) {
                throw new Error('Default AI access is unavailable while shared server mode is enabled')
              }
              try {
                return await authService.ensureModelAccessToken({ force: forceRefresh === true })
              } catch (error) {
                throw classifyModelAccessRefreshFailure(error, authService.getState().authenticated)
              }
            },
            whenSubprocessEnvReady: whenShellEnvReady,
          })
          setSearchPlatform(p)
          setImageProcessor(p.imageProcessor)
        },
        createSessionManager: () => {
          const sm = new SessionManager()
          sm.setBrowserPaneManager(browserPaneManager!)
          return sm
        },
        createHandlerDeps: ({ sessionManager: sm, platform: p, oauthFlowStore: ofs }) => {
          // The messaging handle is built here because it needs sessionManager.
          // The WS publisher is attached after bootstrapServer resolves (via
          // handle.setPublisher) because wsServer isn't available yet.
          messagingHandle = createMessagingBootstrap({
            sessionManager: sm,
            credentialManager: getCredentialManager(),
            getMessagingDir: (wsId: string) =>
              join(homedir(), '.craft-agent', 'workspaces', wsId, 'messaging'),
            getLegacyMessagingDir: (wsId: string) => {
              const ws = getWorkspaces().find((w) => w.id === wsId)
              return ws ? join(ws.rootPath, 'messaging') : undefined
            },
            // Route messaging diagnostics through the dedicated messaging log
            // at ~/.craft-agent/logs/messaging-gateway.log.
            logger: messagingGatewayLog,
            // WhatsApp worker runs under Electron's embedded Node via
            // ELECTRON_RUN_AS_NODE (WhatsAppAdapter defaults nodeBin to
            // process.execPath). In dev we resolve worker.cjs from the
            // monorepo; in packaged builds it's shipped via extraResources
            // (see apps/electron/electron-builder.yml).
            whatsapp: {
              workerEntry: app.isPackaged
                ? join(process.resourcesPath, 'messaging-whatsapp-worker', 'worker.cjs')
                : join(process.cwd(), 'packages', 'messaging-whatsapp-worker', 'dist', 'worker.cjs'),
              pairingMode: 'qr',
            },
          })
          return {
            sessionManager: sm,
            platform: p,
            windowManager: windowManager ?? undefined,
            browserPaneManager: browserPaneManager ?? undefined,
            oauthFlowStore: ofs,
            messagingRegistry: messagingHandle.registry,
            managedModelAccessAvailable: !serverModeEnabled && managedModelAccessConfigured,
          }
        },
        // Headless: register only core handlers (no GUI handlers for browser, settings, etc.)
        // GUI: register all handlers (core + GUI)
        registerAllRpcHandlers: isHeadless
          ? (server, deps, serverCtx) => registerCoreRpcHandlers(server, deps, serverCtx)
          : registerAllRpcHandlers,
        setSessionEventSink: (sm, sink) => sm.setEventSink(sink),
        initializeSessionManager: async (sm) => {
          // Finder/Dock shell discovery exists for Agent subprocesses, not for
          // rendering or editing workspace files, so keep it in runtime phase 2.
          // It is started, not awaited: an interactive login shell costs ~1-2s of
          // the user's dotfiles, and session discovery needs nothing from it.
          // Agent creation awaits it via the whenSubprocessEnvReady hook.
          startShellEnvLoad()
          await sm.initialize()
          await sm.waitForInit(FREE_CONVERSATION_WORKSPACE_ID).catch(error => {
            recordStartupFailure(error, 'free-conversation-storage')
          })
        },
        cleanupSessionManager: async (sm, requestsDrained) => {
          await Promise.all([sm.shutdown(requestsDrained), messagingHandle?.dispose()])
        },
        deferRuntimeInitialization: !isHeadless,
        initModelRefreshService: () => {
          modelRefreshService = initModelRefreshService(async (connection) => {
            if (
              connection.managed === true
              && connection.source === 'builtin'
              && isManagedLlmConnectionSlug(connection.slug)
            ) {
              if (serverModeEnabled) return {}
              const result = await authService.ensureModelAccessToken()
              return { apiKey: result.token }
            }
            const { getCredentialManager } = await import('@craft-agent/shared/credentials')
            return resolveModelRefreshCredentials(connection, getCredentialManager())
          })
          return modelRefreshService
        },
        onClientConnected: ({ clientId, webContentsId }) => {
          if (webContentsId != null) clientMap.set(webContentsId, clientId)
        },
        cleanupClientResources: (clientId) => {
          for (const [wcId, cId] of clientMap) {
            if (cId === clientId) { clientMap.delete(wcId); break }
          }
          cleanupSessionFileWatchForClient(clientId)
        },
      })

      const instance = await embeddedServerStarting
      if (mainStopping) { await instance.stop(); return }

      // Capture module-level references for before-quit cleanup and deep-link handlers
      sessionManager = instance.sessionManager
      moduleSink = instance.wsServer.push.bind(instance.wsServer)
      moduleClientResolver = resolveClientId

      const initializeMessagingGateway = async (): Promise<void> => {
        // The messaging registry depends on initialized sessions and automations,
        // so it belongs to the deferred runtime phase rather than shell startup.
        try {
          if (mainStopping) return
          if (!messagingHandle) {
            throw new Error('Messaging handle was not constructed in createHandlerDeps')
          }

          messagingHandle.setPublisher(instance.wsServer.push.bind(instance.wsServer))

          // Skip remote-owned workspaces — messaging runs on the remote server.
          const localWorkspaceIds = getWorkspaces()
            .filter((ws) => !ws.remoteServer)
            .map((ws) => ws.id)
          await messagingHandle.initializeWorkspaces(localWorkspaceIds)

          // Compose fan-out event sink: RPC push + messaging gateway dispatch.
          // Always install — this lets workspaces enable messaging at runtime
          // without a process restart.
          const baseSink = instance.wsServer.push.bind(instance.wsServer)
          instance.sessionManager.setEventSink(messagingHandle.wrapSink(baseSink))
          if (messagingHandle.registry.size > 0) {
            mainLog.info(`[messaging] Fan-out sink active for ${messagingHandle.registry.size} workspace(s)`)
          }
        } catch (err) {
          mainLog.error('[messaging] Gateway initialization failed:', err)
        }
      }

      if (isHeadless) {
        // bootstrapServer remains eager for headless hosts, preserving the
        // guarantee that connection details are printed only after runtime init.
        await initializeMessagingGateway()
      } else {
        let runtimeStartRequested = false
        const startRuntime = (): void => {
          if (runtimeStartRequested || mainStopping) return
          runtimeStartRequested = true
          void instance.startRuntime()
            .then(initializeMessagingGateway)
            .catch((err) => {
              mainLog.error('[runtime] Background initialization failed:', err)
              recordStartupFailure(err, 'agent-runtime')
              // Workspace readiness gates report the scoped failure; keep the safe file shell alive.
            })
        }

        let runtimeFallback: ReturnType<typeof setTimeout> | null = null
        ipcMain.once('renderer:shell-interactive', () => {
          if (runtimeFallback) clearTimeout(runtimeFallback)
          setImmediate(startRuntime)
        })

        // ready-to-show can fire for the static HTML shell before React is
        // interactive. The renderer owns the real product-readiness signal;
        // this fallback only recovers Agent availability after renderer failure.
        const scheduleRuntimeFallback = (): void => {
          if (runtimeStartRequested || mainStopping) return
          runtimeFallback = setTimeout(startRuntime, 30_000)
        }

        scheduleDeferredRuntime = scheduleRuntimeFallback
      }

      registerHostIpc({
        sessionManager: instance.sessionManager,
        getWorkspaceId: (webContentsId) => windowManager?.getWorkspaceForWindow(webContentsId),
        endpoint: () => localServerEndpoint(instance.host, instance.port, tls),
        token: instance.token,
        desktopToken,
      })
      registerChatGptPlanIpc({
        service: chatGptPlan,
        workspaceForWindow: webContentsId => windowManager?.getWorkspaceForWindow(webContentsId),
        stopConnection: slug => instance.sessionManager.disposeConnectionRuntimes(slug),
      })

      // Server config RPC handlers (LOCAL_ONLY — Electron-specific)
      const runningServerState = {
        host: rpcHost,
        port: instance.port,
        tls: !!tls,
        token: serverToken,
        enabled: serverModeEnabled,
      }

      instance.wsServer.handle(RPC_CHANNELS.settings.GET_SERVER_CONFIG, async () => {
        const { getServerConfig: getConfig } = await import('@craft-agent/shared/config')
        return getConfig()
      })

      instance.wsServer.handle(RPC_CHANNELS.settings.SET_SERVER_CONFIG, async (_ctx: unknown, config: unknown) => {
        const { setServerConfig: setConfig } = await import('@craft-agent/shared/config')
        const cfg = config as import('@craft-agent/shared/config/server-config').ServerConfig
        // Validate port range
        if (cfg.port < 1024 || cfg.port > 65535) {
          throw new Error(`Port must be between 1024 and 65535, got ${cfg.port}`)
        }
        // Validate cert/key files exist if provided
        if (cfg.tlsCertPath && !existsSync(cfg.tlsCertPath)) {
          throw new Error(`Certificate file not found: ${cfg.tlsCertPath}`)
        }
        if (cfg.tlsKeyPath && !existsSync(cfg.tlsKeyPath)) {
          throw new Error(`Private key file not found: ${cfg.tlsKeyPath}`)
        }
        setConfig(cfg)
      })

      instance.wsServer.handle(RPC_CHANNELS.settings.GET_SERVER_STATUS, async () => {
        const { getServerConfig: getConfig } = await import('@craft-agent/shared/config')
        const saved = getConfig()
        const protocol = runningServerState.tls ? 'wss' : 'ws'

        // Determine display host (LAN IP if bound to 0.0.0.0)
        let displayHost = runningServerState.host
        if (displayHost === '0.0.0.0' || displayHost === '::') {
          const os = await import('os')
          const nets = os.networkInterfaces()
          for (const name of Object.keys(nets)) {
            for (const net of nets[name] ?? []) {
              if (net.family === 'IPv4' && !net.internal) {
                displayHost = net.address
                break
              }
            }
            if (displayHost !== '0.0.0.0' && displayHost !== '::') break
          }
        }

        // Only compare port/tls/token when at least one side has server mode enabled.
        // When both are disabled, the running port is random — comparing it to the
        // saved default (9100) would always produce a false "restart required" banner.
        const needsRestart = saved.enabled !== runningServerState.enabled
          || ((saved.enabled || runningServerState.enabled) && (
            saved.port !== runningServerState.port
            || (!!saved.tlsCertPath) !== runningServerState.tls
            || (saved.token ?? '') !== runningServerState.token
          ))

        return {
          running: true,
          host: runningServerState.host,
          port: runningServerState.port,
          tls: runningServerState.tls,
          url: `${protocol}://${displayHost}:${runningServerState.port}`,
          token: runningServerState.token,
          needsRestart,
          insecureWarning: isInsecureBind,
        }
      })

      // TLS enforcement — warn when server mode binds to a network address without TLS
      // Mirrors the hard guard in packages/server/src/index.ts but warns instead of blocking,
      // since the user explicitly enabled server mode via UI (may be on a trusted LAN).
      const isInsecureBind = serverModeEnabled && !tls
        && !['127.0.0.1', 'localhost', '::1'].includes(rpcHost)
      if (isInsecureBind) {
        mainLog.warn(
          '[server-mode] WARNING: Listening on a network address without TLS. ' +
          'Auth tokens will be sent in cleartext. ' +
          'Configure TLS certificates in Settings > Server.'
        )
      }

      // Wire EventSink to Electron-specific services
      // Must happen BEFORE createInitialWindows() so event handlers use WS from the start
      windowManager.setRpcEventSink(moduleSink!, resolveClientId)
      const { setMenuEventSink } = await import('./menu')
      setMenuEventSink(moduleSink!, resolveClientId)
      const { setNotificationEventSink } = await import('./notifications')
      setNotificationEventSink(moduleSink!, resolveClientId)

      // Headless: print the RPC URL
      if (isHeadless) {
        console.log(`CRAFT_SERVER_URL=${instance.protocol}://${instance.host}:${instance.port}`)
      }
    }

    // Create initial windows (restores from saved state or opens first workspace)
    // In headless mode the server runs without any UI — skip window creation.
    const startupDeepLink = pendingDeepLink
    let startupDeepLinkWindow: BrowserWindow | undefined
    mainStartupSucceeded = true
    if (shouldCreateWindowsAfterStartup({
      initSucceeded: mainStartupSucceeded,
      isHeadless,
    })) {
      startupDeepLinkWindow = await createInitialWindows(startupDeepLink ? parseDeepLink(startupDeepLink) : null)
    }
    if (mainStopping) return
    scheduleDeferredRuntime?.()

    // Run credential health check at startup to detect issues early
    // (corruption, machine migration, missing credentials for default connection)
    // Skip in thin-client mode — credentials are managed by the remote server.
    if (!isClientOnly) {
      try {
        const { getCredentialManager } = await import('@craft-agent/shared/credentials')
        const credentialManager = getCredentialManager()
        const health = await credentialManager.checkHealth()
        if (!health.healthy) {
          mainLog.warn('Credential health check failed:', health.issues)
          // Issues will be displayed in Settings → AI when user navigates there
        }
      } catch (err) {
        mainLog.error('Credential health check error:', err)
      }
    }

    // Initialize power manager (loads setting, must happen after config is available)
    // Non-critical — powerSaveBlocker may not work on headless/xvfb setups
    try {
      const { initPowerManager } = await import('./power-manager')
      if (mainStopping) return
      await initPowerManager()
    } catch (err) {
      mainLog.warn('[power] Power manager init failed (non-critical):', err instanceof Error ? err.message : err)
    }

    // The launch check starts before server bootstrap; connect renderer events once available.
    if (mainStopping) return
    if (moduleSink) setAutoUpdateEventSink(moduleSink)

    // Process pending deep link from cold start
    if (pendingDeepLink) {
      mainLog.info('Processing pending deep link:', pendingDeepLink)
      await handleDeepLink(
        pendingDeepLink, windowManager, moduleSink ?? undefined, moduleClientResolver ?? undefined, undefined,
        pendingDeepLink === startupDeepLink ? startupDeepLinkWindow : undefined,
      )
      pendingDeepLink = null
    }

    mainLog.info('Desktop shell initialized successfully')
    if (isDebugMode) {
      mainLog.info('Debug mode enabled - logs at:', getLogFilePath())
    }
    mainLog.info('Messaging gateway log path:', getMessagingGatewayLogFilePath())
  } catch (error) {
    mainStartupSucceeded = false
    mainLog.error('Failed to initialize app:', error instanceof Error ? error.message : error, (error as any)?.stack)
    await recoverStartup(error, 'host-bootstrap')
    return
  }
  if (mainStopping || recovering) return
  mainRuntimeStarted = true

  // macOS: Re-create window when dock icon is clicked
  app.on('activate', () => {
    if (
      BrowserWindow.getAllWindows().length === 0
      && windowManager
      && shouldCreateWindowsAfterStartup({
        initSucceeded: mainStartupSucceeded,
        isHeadless: mainStartupIsHeadless,
      })
    ) {
      const workspaces = getWorkspaces()
      windowManager.createWindow({ workspaceId: resolveActivateWindowWorkspaceId(workspaces) })
    }
  })
})

app.on('window-all-closed', () => {
  if (process.env.CRAFT_HEADLESS) return  // headless server stays alive
  // On macOS, apps typically stay active until explicitly quit
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

/**
 * Cleanup steps are independent: one failing step must not skip the rest, and
 * none of them may block exit. Ordering only encodes data dependencies
 * (window state before session flush, lock release last).
 */
async function runQuitStep(name: string, step: () => void | Promise<void>): Promise<void> {
  try {
    await step()
  } catch (error) {
    mainLog.warn(`[quit] ${name} failed:`, error instanceof Error ? error.message : error)
  }
}

const quitCoordinator = createQuitCoordinator({
  isUpdating,
  prepare: async () => {
    mainStopping = true
    // Ensure Cmd+Q/app quit bypasses layered window close interception (Cmd+W behavior).
    windowManager?.setAppQuitting(true)

    await runQuitStep('window-state', () => {
      if (!windowManager) return
      // Get full window states (includes bounds, type, and query)
      const windows = windowManager.getWindowStates()
      // Get the focused window's workspace as last focused
      const focusedWindow = BrowserWindow.getFocusedWindow()
      let lastFocusedWorkspaceId: string | undefined
      if (focusedWindow) {
        lastFocusedWorkspaceId = windowManager.getWorkspaceForWindow(focusedWindow.webContents.id) ?? undefined
      }

      if (shouldSaveOpenWindowsOnQuit(windows.length)) {
        saveWindowState({ windows, lastFocusedWorkspaceId })
        mainLog.info('Saved window state:', windows.length, 'windows')
      } else {
        mainLog.info('Preserved last closed window state for next launch')
      }
    })

    if (embeddedServerStarting) await runQuitStep('host-stop', async () => { await (await embeddedServerStarting!).stop() })
    else if (sessionManager) {
      await runQuitStep('session-flush', () => sessionManager!.flushAllSessions())
      await runQuitStep('session-cleanup', () => sessionManager!.cleanup())
    }

    await runQuitStep('capability-broker', async () => {
      await managedCapabilityBroker?.close()
      managedCapabilityBroker = null
      delete process.env[MODEL_ACCESS_BROKER_URL_ENV]
      delete process.env[MODEL_ACCESS_BROKER_TOKEN_ENV]
      delete process.env[TOOL_BROKER_URL_ENV]
      delete process.env[TOOL_BROKER_TOKEN_ENV]
    })
    await runQuitStep('client-auth', () => {
      clientAuthService?.dispose()
      clientAuthService = null
    })
    await runQuitStep('browser-panes', () => browserPaneManager?.destroyAll())
    // Stop messaging gateways so the WhatsApp worker subprocess exits cleanly.
    await runQuitStep('messaging', () => messagingHandle?.dispose())
    await runQuitStep('power-manager', async () => {
      const { cleanup: cleanupPowerManager } = await import('./power-manager')
      cleanupPowerManager()
    })
  },
  onPrepareIncomplete: (reason, error) => {
    mainLog.warn(`[quit] cleanup ${reason}; exiting anyway`, error instanceof Error ? error.message : error ?? '')
  },
  exit: (code) => {
    // A timed-out writer retains ownership until this process actually exits.
    // app.exit still emits quit, preserving electron-updater's install-on-quit hook.
    app.exit(fatalStartup ? 1 : code)
  },
})

// The updater must finish the same cleanup before it takes ownership of the
// native quit flow. The coordinator makes this idempotent across all exit paths.
// A hung renderer never answers executeJavaScript. Keep waiting while an open
// leave prompt stays responsive to liveness probes, and allow exit if a probe
// times out or the renderer dies so quit cannot stick.
const DOCUMENT_LEAVE_TIMEOUT_MS = 3_000
const DOCUMENT_LEAVE_PROBE_INTERVAL_MS = 1_000
const DOCUMENT_LEAVE_CHECK_SCRIPT = 'window.requestDocumentLeave ? window.requestDocumentLeave() : true'
const DOCUMENT_LEAVE_PROBE_SCRIPT = 'typeof window.requestDocumentLeave === "function"'

type DocumentLeaveWebContents = {
  isDestroyed(): boolean
  executeJavaScript(code: string): Promise<unknown>
}

function checkWindowDocumentLeave(
  webContents: DocumentLeaveWebContents,
  timeoutMs = DOCUMENT_LEAVE_TIMEOUT_MS,
  probeIntervalMs = DOCUMENT_LEAVE_PROBE_INTERVAL_MS,
): Promise<boolean | 'timeout'> {
  return new Promise(resolve => {
    let finished = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const finish = (outcome: boolean | 'timeout') => {
      if (finished) return
      finished = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      resolve(outcome)
    }

    const scheduleTimer = (ms: number, onElapsed: () => void) => {
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        if (!finished) onElapsed()
      }, ms)
    }

    const runProbe = (deadlineMs: number) => {
      if (finished) return
      if (webContents.isDestroyed()) {
        finish('timeout')
        return
      }
      scheduleTimer(deadlineMs, () => finish('timeout'))
      Promise.resolve()
        .then(() => webContents.executeJavaScript(DOCUMENT_LEAVE_PROBE_SCRIPT))
        .then(
          alive => {
            if (finished) return
            if (alive === true) {
              scheduleTimer(Math.min(probeIntervalMs, timeoutMs), () => runProbe(timeoutMs))
            } else {
              // The dialog host unmounted while the leave check was still pending;
              // give any in-flight cancellation a brief chance to settle, then unblock.
              scheduleTimer(Math.min(50, timeoutMs), () => finish('timeout'))
            }
          },
          () => finish('timeout'),
        )
    }

    const initialDelay = Math.min(Math.floor(timeoutMs / 2), probeIntervalMs)
    const firstProbeDeadline = Math.max(1, timeoutMs - initialDelay)
    scheduleTimer(initialDelay, () => runProbe(firstProbeDeadline))

    Promise.resolve()
      .then(() => webContents.executeJavaScript(DOCUMENT_LEAVE_CHECK_SCRIPT))
      .then(
        value => finish(Boolean(value)),
        () => finish('timeout'),
      )
  })
}

async function allowDocumentExit(): Promise<boolean> {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    const webContents = win.webContents
    if (webContents.isDestroyed() || webContents.isLoading()) continue
    const allowed = await checkWindowDocumentLeave(webContents)
    if (allowed === 'timeout') {
      mainLog.warn('Document leave check timed out; allowing exit')
      continue
    }
    if (!allowed) return false
  }
  return true
}
setUpdateInstallPreparation(async () => {
  if (!await allowDocumentExit()) throw new UpdateInstallCancelledError('Update cancelled: unsaved document')
  await quitCoordinator.prepare()
})

let checkingDocumentQuit = false
app.on('before-quit', async (event) => {
  if (!isUpdating()) {
    event.preventDefault()
    if (checkingDocumentQuit) return
    checkingDocumentQuit = true
    try {
      if (!await allowDocumentExit()) return
      await quitCoordinator.handleBeforeQuit(event)
    } catch (error) { mainLog.error('Document quit check failed', error) }
    finally { checkingDocumentQuit = false }
    return
  }
  if (isUpdating()) {
    mainLog.info('Update in progress, letting electron-updater handle quit')
  }
  await quitCoordinator.handleBeforeQuit(event)
})

// GPU death is logged only. Flipping --disable-gpu from a crash races the next
// launch and hides a driver bug behind a permanent software renderer.
app.on('child-process-gone', (_event, details) => {
  if (details.type !== 'GPU') return
  mainLog.error(`[process] GPU process gone (${details.reason})`)
})

process.on('uncaughtException', (error) => {
  mainLog.error('Uncaught exception:', error)
  if (!mainRuntimeStarted) void recoverStartup(error, 'uncaught-exception')
})

process.on('unhandledRejection', (reason, promise) => {
  mainLog.error('Unhandled rejection at:', promise, 'reason:', reason)
  if (!mainRuntimeStarted) void recoverStartup(reason, 'unhandled-startup-rejection')
  else recordStartupFailure(reason, 'unhandled-rejection')
})
