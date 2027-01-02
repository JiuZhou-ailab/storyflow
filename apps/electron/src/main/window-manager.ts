// input: Electron app/startup lifecycle, workspace IDs, startup sources, saved window URLs, and renderer resources
// output: Managed windows, awaited first-load readiness, and bounded per-window runtime recovery
// pos: Owns desktop app window creation, restoration, and per-window lifecycle wiring

import { BrowserWindow, shell, nativeTheme, Menu, app, screen, dialog } from 'electron'
import { windowLog } from './logger'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { existsSync } from 'fs'
import { release } from 'os'
import { getWindowsBackgroundMaterialEnabled } from '@craft-agent/shared/config/storage'
import { RPC_CHANNELS, type WindowCloseRequestSource } from '../shared/types'
import { WINDOW_STARTUP_SOURCE_PARAM } from '../shared/routes'
import { i18n } from '@craft-agent/shared/i18n'
import type { SavedWindow } from './window-state'
import { classifyMainWindowNavigation } from './main-window-navigation'

// Vite dev server URL for hot reload
const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL
const RENDERER_ENTRY_PATH = join(__dirname, 'renderer/index.html')
const rendererEntryUrl = VITE_DEV_SERVER_URL ?? pathToFileURL(RENDERER_ENTRY_PATH).href
const WINDOW_SCREEN_MARGIN = 64
const RUNTIME_RELOAD_WINDOW_MS = 60_000
const MAX_RUNTIME_RELOADS = 3
// Chromium can stall a frame without dying. Ask only after 10s so a long
// layout or IPC burst does not look like a hang.
const UNRESPONSIVE_PROMPT_MS = 10_000
const DEFAULT_MAIN_WINDOW_SIZE = { width: 1400, height: 900 }
const MIN_WINDOW_SIZE = { width: 800, height: 600 }
// Keep the 14px close button on the rail icons' rendered center line.
const MACOS_TRAFFIC_LIGHT_POSITION = { x: 17, y: 13 }

function resolveInitialWindowSize(): { width: number, height: number } {
  const baseSize = DEFAULT_MAIN_WINDOW_SIZE
  const workAreaSize = screen.getPrimaryDisplay()?.workAreaSize
  if (!workAreaSize?.width || !workAreaSize.height) return baseSize

  const maxWidth = Math.max(MIN_WINDOW_SIZE.width, workAreaSize.width - WINDOW_SCREEN_MARGIN)
  const maxHeight = Math.max(MIN_WINDOW_SIZE.height, workAreaSize.height - WINDOW_SCREEN_MARGIN)
  const scale = Math.min(1, maxWidth / baseSize.width, maxHeight / baseSize.height)

  return {
    width: Math.max(MIN_WINDOW_SIZE.width, Math.round(baseSize.width * scale)),
    height: Math.max(MIN_WINDOW_SIZE.height, Math.round(baseSize.height * scale)),
  }
}

/**
 * Native window color behind the renderer. It shows through during startup, resize
 * and any translucent surface, so it has to be the same surface color the app paints
 * itself — a darker or lighter native tone reads as a black or washed-out window (#729).
 */
function getNativeWindowBackgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? '#14121a' : '#f7f6f2'
}

function watchRendererResponsiveness(
  window: BrowserWindow,
  webContentsId: number,
  isAppQuitting: () => boolean,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const clear = (): void => {
    if (!timer) return
    clearTimeout(timer)
    timer = undefined
  }
  window.webContents.on('unresponsive', () => {
    windowLog.warn(`Window ${webContentsId} renderer unresponsive`)
    if (timer || window.isDestroyed() || isAppQuitting()) return
    timer = setTimeout(() => {
      timer = undefined
      if (window.isDestroyed() || isAppQuitting()) return
      void dialog.showMessageBox(window, {
        type: 'warning',
        message: i18n.t('dialog.windowUnresponsive', { defaultValue: 'This window is not responding.' }),
        buttons: [
          i18n.t('common.wait', { defaultValue: 'Wait' }),
          i18n.t('common.reload', { defaultValue: 'Reload' }),
        ],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      }).then(({ response }) => {
        if (response === 1 && !window.isDestroyed() && !isAppQuitting()) window.webContents.reload()
      }).catch(error => windowLog.error('Failed to show unresponsive dialog', error))
    }, UNRESPONSIVE_PROMPT_MS)
  })
  window.webContents.on('responsive', () => {
    windowLog.info(`Window ${webContentsId} renderer responsive`)
    clear()
  })
  return clear
}

/**
 * Get the appropriate background material for Windows transparency effects
 * - Windows 11 (build 22000+): Mica effect
 * - Windows 10 1809+ (build 17763+): Acrylic effect
 * - Older versions: No transparency
 */
function getWindowsBackgroundMaterial(): 'mica' | 'acrylic' | undefined {
  if (process.platform !== 'win32' || !getWindowsBackgroundMaterialEnabled()) return undefined

  // os.release() returns "10.0.xxxxx" where xxxxx is the build number
  const buildNumber = parseInt(release().split('.')[2] || '0', 10)

  if (buildNumber >= 22000) {
    windowLog.info('Windows 11 detected (build ' + buildNumber + '), using Mica')
    return 'mica'
  } else if (buildNumber >= 17763) {
    windowLog.info('Windows 10 1809+ detected (build ' + buildNumber + '), using Acrylic')
    return 'acrylic'
  }

  windowLog.info('Older Windows detected (build ' + buildNumber + '), no transparency')
  return undefined
}


interface ManagedWindow {
  window: BrowserWindow
  workspaceId: string
}

export interface CreateWindowOptions {
  /** The workspace to open (empty string for onboarding) */
  workspaceId: string
  /** Deep link URL to navigate to after window loads (without ?window= param) */
  initialDeepLink?: string
  /** Classify automatic Session creation when a deep link opens the window. */
  startupSource?: 'external'
  /** Full URL to restore from saved state (preserves route/query params) */
  restoreUrl?: string
}

export class WindowManager {
  installSidebarBrowser?: (window: BrowserWindow) => void
  constructor(private readonly onLoadFailure: (error: Error) => void = () => {
    dialog.showErrorBox(i18n.t('startup.title'), i18n.t('startup.reason.renderer'))
  }, private readonly hasRuntimeStarted: () => boolean = () => false) {}

  private windows: Map<number, ManagedWindow> = new Map()  // webContents.id → ManagedWindow
  private firstLoads = new WeakMap<BrowserWindow, Promise<void>>()
  private pendingCloseTimeouts: Map<number, NodeJS.Timeout> = new Map()  // Fallback timeouts for window close
  private eventSink: ((channel: string, target: import('@craft-agent/shared/protocol').PushTarget, ...args: any[]) => void) | null = null
  private clientResolver: ((wcId: number) => string | undefined) | null = null
  private keyboardCloseIntents: Set<number> = new Set()  // webContents.id flagged by Cmd/Ctrl+W before close
  private keyboardCloseIntentTimeouts: Map<number, NodeJS.Timeout> = new Map()  // Auto-clear stale keyboard-close intents
  private isAppQuitting = false  // Skip layered close interception during app quit
  private beforeWindowDestroyed: ((closingWindow: SavedWindow, remainingWindows: SavedWindow[]) => void) | null = null

  async waitForInitialLoads(): Promise<void> {
    await Promise.all([...this.windows.values()].map(({ window }) => this.firstLoads.get(window)))
  }

  setBeforeWindowDestroyed(
    handler: (closingWindow: SavedWindow, remainingWindows: SavedWindow[]) => void,
  ): void {
    this.beforeWindowDestroyed = handler
  }

  private toSavedWindow(managed: ManagedWindow): SavedWindow {
    const url = managed.window.webContents.getURL()
    return {
      type: 'main',
      workspaceId: managed.workspaceId,
      bounds: managed.window.getBounds(),
      ...(url && { url }),
    }
  }

  /**
   * Set the event sink and client resolver for pushing events via the RPC server
   * instead of webContents.send. Called after server creation.
   */
  setRpcEventSink(
    sink: (channel: string, target: import('@craft-agent/shared/protocol').PushTarget, ...args: any[]) => void,
    resolver: (wcId: number) => string | undefined
  ): void {
    this.eventSink = sink
    this.clientResolver = resolver
  }

  /** Return current RPC event sink, if transport has been initialized. */
  getRpcEventSink(): ((channel: string, target: import('@craft-agent/shared/protocol').PushTarget, ...args: any[]) => void) | null {
    return this.eventSink
  }

  /** Resolve a window's current clientId from transport handshake state. */
  getClientIdForWindow(webContentsId: number): string | undefined {
    return this.clientResolver?.(webContentsId)
  }

  /** Push an event to a specific window via the RPC event sink. Falls back to webContents.send. */
  private pushToWindow(window: BrowserWindow, channel: string, ...args: any[]): void {
    if (this.eventSink && this.clientResolver) {
      const clientId = this.clientResolver(window.webContents.id)
      if (clientId) {
        this.eventSink(channel, { to: 'client', clientId }, ...args)
        return
      }
    }
    // Fallback: direct webContents.send (used before WS handshake completes)
    if (!window.isDestroyed() && !window.webContents.isDestroyed() && window.webContents.mainFrame) {
      window.webContents.send(channel, ...args)
    }
  }

  /**
   * Create a new window for a workspace
   * @param options - Window creation options
   */
  createWindow(options: CreateWindowOptions): BrowserWindow {
    const { workspaceId, initialDeepLink, restoreUrl, startupSource } = options

    // Load platform-specific app icon
    // Packaged macOS windows reuse the bundle icon installed by electron-builder.
    // Other packaged resources are at dist/resources/ (same level as __dirname)
    // In dev, resources are at ../resources/ (sibling of dist/)
    const getIconPath = () => {
      const iconName = process.platform === 'darwin' ? 'icon.icns'
        : process.platform === 'win32' ? 'icon.ico'
        : 'icon.png'
      return [
        ...(app.isPackaged && process.platform === 'darwin' ? [join(process.resourcesPath, iconName)] : []),
        join(__dirname, 'resources', iconName),
        join(__dirname, '../resources', iconName),
      ].find(p => existsSync(p)) ?? join(__dirname, '../resources', iconName)
    }

    const iconPath = getIconPath()
    const iconExists = existsSync(iconPath)

    if (!iconExists) {
      windowLog.warn('App icon not found at:', iconPath)
    }

    const { width: windowWidth, height: windowHeight } = resolveInitialWindowSize()

    // Platform-specific window options
    const isMac = process.platform === 'darwin'
    const isWindows = process.platform === 'win32'
    const windowsBackgroundMaterial = getWindowsBackgroundMaterial()

    const window = new BrowserWindow({
      width: windowWidth,
      height: windowHeight,
      minWidth: MIN_WINDOW_SIZE.width,
      minHeight: MIN_WINDOW_SIZE.height,
      show: false, // Don't show until ready-to-show event (faster perceived startup)
      backgroundColor: getNativeWindowBackgroundColor(),
      title: '',
      icon: iconExists ? iconPath : undefined,
      // macOS-specific: hidden title bar with inset traffic lights
      ...(isMac && {
        titleBarStyle: 'hiddenInset',
        trafficLightPosition: MACOS_TRAFFIC_LIGHT_POSITION,
        hasShadow: true,
        vibrancy: 'under-window',
        visualEffectState: 'active',
      }),
      // Windows: native frame with optional Mica/Acrylic (Windows 10/11)
      ...(isWindows && {
        frame: true, // Keep native frame for better UX
        autoHideMenuBar: true, // Menu is null on Windows, this is just for safety
        // Note: Don't use transparent:true with backgroundMaterial - it hides the window frame
        ...(windowsBackgroundMaterial && {
          backgroundMaterial: windowsBackgroundMaterial,
        }),
      }),
      // Linux: use native frame
      ...(!isMac && !isWindows && {
        frame: true,
        autoHideMenuBar: true,
      }),
      webPreferences: {
        preload: join(__dirname, 'bootstrap-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        webviewTag: !!this.installSidebarBrowser
      }
    })

    this.installSidebarBrowser?.(window)
    window.webContents.setZoomFactor(1)

    // Show window when first paint is ready (faster perceived startup)
    window.once('ready-to-show', () => {
      window.show()
    })

    // Open external links in default browser
    window.webContents.setWindowOpenHandler((details) => {
      if (classifyMainWindowNavigation(details.url, rendererEntryUrl) === 'external') shell.openExternal(details.url)
      else windowLog.warn(`Blocked main window open of ${details.url}`)
      return { action: 'deny' }
    })

    // Handle external navigation attempts from renderer WebContents
    window.webContents.on('will-navigate', (event, url) => {
      const navigation = classifyMainWindowNavigation(url, rendererEntryUrl)
      if (navigation === 'allow') return
      event.preventDefault()
      if (navigation === 'external') shell.openExternal(url)
      else windowLog.warn(`Blocked main window navigation to ${url}`)
    })

    // Enable right-click context menu in development
    if (!app.isPackaged) {
      window.webContents.on('context-menu', (_event, params) => {
        Menu.buildFromTemplate([
          { label: 'Inspect Element', click: () => window.webContents.inspectElement(params.x, params.y) },
          { type: 'separator' },
          { label: 'Cut', role: 'cut', enabled: params.editFlags.canCut },
          { label: 'Copy', role: 'copy', enabled: params.editFlags.canCopy },
          { label: 'Paste', role: 'paste', enabled: params.editFlags.canPaste },
        ]).popup()
      })
    }

    // Store the window mapping BEFORE loadURL — bootstrap preload uses
    // __get-workspace-id (via sendSync) which reads this map during eval.
    const webContentsId = window.webContents.id
    this.windows.set(webContentsId, { window, workspaceId })

    let resolveFirstLoad!: () => void
    let rejectFirstLoad!: (error: Error) => void
    const firstLoad = new Promise<void>((resolve, reject) => {
      resolveFirstLoad = resolve
      rejectFirstLoad = reject
    })
    this.firstLoads.set(window, firstLoad)
    // onLoadFailure owns recovery even when no startup caller is awaiting this window.
    void firstLoad.catch(() => {})
    let failed = false
    let firstLoadSucceeded = false
    let retry: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    let runtimeFailures: number[] = []
    const query: Record<string, string> = { workspaceId }
    if (restoreUrl) {
      try { new URL(restoreUrl).searchParams.forEach((value, key) => { query[key] = value }) }
      catch { /* Invalid saved navigation falls back to the current workspace. */ }
    }
    delete query[WINDOW_STARTUP_SOURCE_PARAM]
    if (startupSource) query[WINDOW_STARTUP_SOURCE_PARAM] = startupSource
    const fail = (code: string): void => {
      if (failed || window.isDestroyed() || this.isAppQuitting) return
      if (firstLoadSucceeded && this.hasRuntimeStarted()) {
        if (retry) return
        windowLog.error(`Window ${webContentsId} renderer failure: ${code}`)
        const now = Date.now()
        runtimeFailures = runtimeFailures.filter(time => now - time < RUNTIME_RELOAD_WINDOW_MS)
        if (runtimeFailures.length >= MAX_RUNTIME_RELOADS) {
          failed = true
          window.show()
          void dialog.showMessageBox(window, {
            type: 'error', message: i18n.t('startup.reason.renderer'),
            buttons: [i18n.t('common.ok')], noLink: true,
          }).catch(error => windowLog.error('Failed to show renderer error', error))
          return
        }
        runtimeFailures.push(now)
        retry = setTimeout(() => {
          retry = undefined
          if (!window.isDestroyed() && !this.isAppQuitting) window.webContents.reload()
        }, 1000)
        return
      }
      failed = true
      if (retry) clearTimeout(retry)
      window.show()
      const error = Object.assign(new Error('Application renderer unavailable'), { code })
      rejectFirstLoad(error)
      this.onLoadFailure(error)
    }
    const load = (): void => {
      if (failed || window.isDestroyed() || this.isAppQuitting) return
      const loading = VITE_DEV_SERVER_URL
        ? window.loadURL(`${VITE_DEV_SERVER_URL}?${new URLSearchParams(query)}`)
        : window.loadFile(RENDERER_ENTRY_PATH, { query })
      // did-fail-load owns retry decisions; always consume the load rejection.
      void loading.catch((error: { code?: string; errno?: number }) => {
        if (error.code === 'ERR_ABORTED' || error.errno === -3) return
        if (!retry) fail('RENDERER_LOAD')
      })
    }
    window.webContents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (!isMainFrame || code === -3 || failed || window.isDestroyed() || this.isAppQuitting) return
      if ((!firstLoadSucceeded || !this.hasRuntimeStarted()) && VITE_DEV_SERVER_URL && attempts++ < 5) {
        if (retry) clearTimeout(retry)
        retry = setTimeout(() => { retry = undefined; load() }, 1000)
      } else fail('RENDERER_LOAD')
    })
    window.webContents.on('preload-error', () => fail('PRELOAD'))
    window.webContents.on('render-process-gone', () => fail('RENDERER_CRASH'))
    const clearUnresponsive = watchRendererResponsiveness(window, webContentsId, () => this.isAppQuitting)
    window.webContents.on('did-finish-load', () => {
      if (failed) return
      firstLoadSucceeded = true
      resolveFirstLoad()
    })
    window.once('closed', () => {
      if (retry) clearTimeout(retry)
      clearUnresponsive()
      rejectFirstLoad(Object.assign(new Error('Window closed before its first load'), { code: 'RENDERER_LOAD' }))
    })
    load()

    // If an initial deep link was provided, navigate to it after the window is ready
    if (initialDeepLink) {
      window.once('ready-to-show', () => {
        // Import parseDeepLink dynamically to avoid circular dependency
        import('./deep-link').then(({ parseDeepLink }) => {
          const target = parseDeepLink(initialDeepLink)
          if (target && (target.view || target.action)) {
            // Wait a bit for React to mount and register IPC listeners
            setTimeout(() => {
              this.pushToWindow(window, RPC_CHANNELS.deeplink.NAVIGATE, {
                view: target.view,
                action: target.action,
                actionParams: target.actionParams,
              })
            }, 100)
          }
        })
      })
    }

    // Listen for system theme changes and notify this window's renderer. The native
    // color follows too: it is the base under the app-painted surface, so leaving it on
    // the old appearance makes the light/dark switch look unfinished (#729).
    const themeHandler = () => {
      const dark = nativeTheme.shouldUseDarkColors
      if (!window.isDestroyed()) window.setBackgroundColor(getNativeWindowBackgroundColor())
      this.pushToWindow(window, RPC_CHANNELS.theme.SYSTEM_CHANGED, dark)
    }
    nativeTheme.on('updated', themeHandler)

    // Handle focus/blur to broadcast window focus state
    window.on('focus', () => {
      this.pushToWindow(window, RPC_CHANNELS.window.FOCUS_STATE, true)
    })
    window.on('blur', () => {
      this.pushToWindow(window, RPC_CHANNELS.window.FOCUS_STATE, false)
    })

    // Detect Cmd/Ctrl+W before close events so renderer can distinguish close source.
    // Intent is short-lived to avoid stale classification.
    window.webContents.on('before-input-event', (_event, input) => {
      if (!input || input.type !== 'keyDown') return
      const key = input.key?.toLowerCase?.()
      if (key !== 'w') return

      const isCloseShortcut = process.platform === 'darwin'
        ? !!input.meta
        : !!input.control

      if (!isCloseShortcut) return

      const wcId = window.webContents.id
      this.keyboardCloseIntents.add(wcId)
      const existingTimeout = this.keyboardCloseIntentTimeouts.get(wcId)
      if (existingTimeout) clearTimeout(existingTimeout)

      this.keyboardCloseIntentTimeouts.set(wcId, setTimeout(() => {
        this.keyboardCloseIntentTimeouts.delete(wcId)
        this.keyboardCloseIntents.delete(wcId)
      }, 500))
    })

    // Handle window close request (traffic-light button, menu close, Cmd/Ctrl+W)
    // and send source metadata so renderer can decide layered dismiss vs direct close.
    window.on('close', (event) => {
      // During app quit, bypass layered close behavior and allow native close flow.
      // This preserves expected Cmd+Q semantics (quit app instead of closing overlays/panels first).
      if (this.isAppQuitting) {
        return
      }

      // Check if renderer is ready (mainFrame exists) - if not, allow close directly
      if (!window.webContents.isDestroyed() && window.webContents.mainFrame) {
        event.preventDefault()
        const wcId = window.webContents.id
        let source: WindowCloseRequestSource = 'window-button'
        if (this.keyboardCloseIntents.has(wcId)) {
          source = 'keyboard-shortcut'
          this.keyboardCloseIntents.delete(wcId)
          const keyboardIntentTimeout = this.keyboardCloseIntentTimeouts.get(wcId)
          if (keyboardIntentTimeout) {
            clearTimeout(keyboardIntentTimeout)
            this.keyboardCloseIntentTimeouts.delete(wcId)
          }
        }

        // Send close request to renderer - it will either close a modal/panel or confirm close.
        this.pushToWindow(window, RPC_CHANNELS.window.CLOSE_REQUESTED, { source })

        // Fallback timeout: if IPC fails (e.g., on Hyprland/Wayland), force close after 3s.
        // Reset timeout on each attempt so active users closing modals aren't interrupted.
        const existingTimeout = this.pendingCloseTimeouts.get(wcId)
        if (existingTimeout) clearTimeout(existingTimeout)

        this.pendingCloseTimeouts.set(wcId, setTimeout(() => {
          this.pendingCloseTimeouts.delete(wcId)
          if (!window.isDestroyed()) this.forceCloseWindow(wcId)
        }, 3000))
      }
      // If renderer not ready, allow default close behavior
    })

    // Handle window closed - clean up theme listener and internal state
    window.on('closed', () => {
      // Clean up any pending close timeout to prevent memory leaks
      const timeout = this.pendingCloseTimeouts.get(webContentsId)
      if (timeout) {
        clearTimeout(timeout)
        this.pendingCloseTimeouts.delete(webContentsId)
      }

      // Clean up short-lived keyboard-close intent tracking.
      const keyboardIntentTimeout = this.keyboardCloseIntentTimeouts.get(webContentsId)
      if (keyboardIntentTimeout) {
        clearTimeout(keyboardIntentTimeout)
        this.keyboardCloseIntentTimeouts.delete(webContentsId)
      }
      this.keyboardCloseIntents.delete(webContentsId)

      nativeTheme.removeListener('updated', themeHandler)
      this.windows.delete(webContentsId)
      windowLog.info(`Window closed for workspace ${workspaceId}`)
    })

    windowLog.info(`Created window for workspace ${workspaceId}`)
    return window
  }

  /**
   * Get window by webContents.id (used by IPC handlers instead of BrowserWindow.fromId)
   */
  getWindowByWebContentsId(wcId: number): BrowserWindow | null {
    const managed = this.windows.get(wcId)
    return managed?.window ?? null
  }

  /**
   * Get window by workspace ID (returns first match - for backwards compatibility)
   */
  getWindowByWorkspace(workspaceId: string): BrowserWindow | null {
    for (const managed of this.windows.values()) {
      if (managed.workspaceId === workspaceId && !managed.window.isDestroyed()) {
        return managed.window
      }
    }
    return null
  }

  /**
   * Get ALL windows for a workspace (main window + tab content windows)
   * Used for broadcasting events to all windows showing the same workspace
   */
  getAllWindowsForWorkspace(workspaceId: string): BrowserWindow[] {
    const windows: BrowserWindow[] = []
    for (const managed of this.windows.values()) {
      if (managed.workspaceId === workspaceId && !managed.window.isDestroyed()) {
        windows.push(managed.window)
      }
    }
    // Debug: log registered workspaces when lookup fails
    if (windows.length === 0 && this.windows.size > 0) {
      const registered = Array.from(this.windows.values()).map(m => m.workspaceId)
      windowLog.warn(`No windows for workspace '${workspaceId}', have: [${registered.join(', ')}]`)
    }
    return windows
  }

  /**
   * Get workspace ID for a window (by webContents.id)
   */
  getWorkspaceForWindow(webContentsId: number): string | null {
    const managed = this.windows.get(webContentsId)
    return managed?.workspaceId ?? null
  }

  /**
   * Mark whether the app is in quit flow.
   * When true, window close events bypass layered close interception.
   */
  setAppQuitting(isQuitting: boolean): void {
    this.isAppQuitting = isQuitting
  }

  /**
   * Close window by webContents.id (triggers close event which may be intercepted)
   */
  closeWindow(webContentsId: number): void {
    const managed = this.windows.get(webContentsId)
    if (managed && !managed.window.isDestroyed()) {
      managed.window.close()
    }
  }

  /**
   * Force close window by webContents.id (bypasses close event interception).
   * Used when renderer confirms the close action (no modals to close).
   */
  forceCloseWindow(webContentsId: number): void {
    // Clear any pending close timeout since renderer confirmed
    const timeout = this.pendingCloseTimeouts.get(webContentsId)
    if (timeout) {
      clearTimeout(timeout)
      this.pendingCloseTimeouts.delete(webContentsId)
    }

    const managed = this.windows.get(webContentsId)
    if (managed && !managed.window.isDestroyed()) {
      this.beforeWindowDestroyed?.(
        this.toSavedWindow(managed),
        Array.from(this.windows.entries())
          .filter(([id, candidate]) => id !== webContentsId && !candidate.window.isDestroyed())
          .map(([, candidate]) => this.toSavedWindow(candidate)),
      )
      managed.window.destroy()
    }
  }

  /**
   * Cancel a pending close request (renderer handled it by closing a modal/panel).
   * Clears the fallback timeout so the window stays open.
   */
  cancelPendingClose(webContentsId: number): void {
    const timeout = this.pendingCloseTimeouts.get(webContentsId)
    if (timeout) {
      clearTimeout(timeout)
      this.pendingCloseTimeouts.delete(webContentsId)
    }
  }

  /**
   * Close window for a specific workspace
   */
  closeWindowForWorkspace(workspaceId: string): void {
    const window = this.getWindowByWorkspace(workspaceId)
    if (window && !window.isDestroyed()) {
      window.close()
    }
  }

  /**
   * Update the workspace ID for an existing window (for in-window switching)
   * @param webContentsId - The webContents.id of the window
   * @param workspaceId - The new workspace ID
   * @returns true if window was found and updated, false otherwise
   */
  updateWindowWorkspace(webContentsId: number, workspaceId: string): boolean {
    const managed = this.windows.get(webContentsId)
    if (managed) {
      const oldWorkspaceId = managed.workspaceId
      managed.workspaceId = workspaceId
      windowLog.info(`Updated window ${webContentsId} from workspace ${oldWorkspaceId} to ${workspaceId}`)
      return true
    }
    // Window not found - log for debugging
    windowLog.warn(`Cannot update workspace for unknown window ${webContentsId}, registered: [${Array.from(this.windows.keys()).join(', ')}]`)
    return false
  }

  /**
   * Register an existing window with a workspace ID
   * Used for re-registration when window mapping is lost (e.g., after refresh)
   * @param window - The BrowserWindow to register
   * @param workspaceId - The workspace ID to associate with
   */
  registerWindow(window: BrowserWindow, workspaceId: string): void {
    const webContentsId = window.webContents.id
    this.windows.set(webContentsId, { window, workspaceId })
    windowLog.info(`Registered window ${webContentsId} for workspace ${workspaceId}`)
  }

  /**
   * Get all managed windows
   */
  getAllWindows(): ManagedWindow[] {
    return Array.from(this.windows.values()).filter(m => !m.window.isDestroyed())
  }

  /**
   * Focus existing window for workspace or create new one
   */
  focusOrCreateWindow(workspaceId: string, startupSource?: CreateWindowOptions['startupSource']): BrowserWindow {
    const existing = this.getWindowByWorkspace(workspaceId)
    if (existing) {
      if (existing.isMinimized()) {
        existing.restore()
      }
      existing.focus()
      return existing
    }
    return this.createWindow({ workspaceId, startupSource })
  }

  /**
   * Get window states for persistence.
   * Used by window-state.ts to save/restore windows
   */
  getWindowStates(): SavedWindow[] {
    return this.getAllWindows().map(managed => this.toSavedWindow(managed))
  }

  /**
   * Check if any windows are open
   */
  hasWindows(): boolean {
    return this.getAllWindows().length > 0
  }

  /**
   * Get the currently focused window
   */
  getFocusedWindow(): BrowserWindow | null {
    const focused = BrowserWindow.getFocusedWindow()
    if (focused && !focused.isDestroyed()) {
      return focused
    }
    return null
  }

  /**
   * Get the last active window (most recently used)
   * Falls back to any available window if none focused
   */
  getLastActiveWindow(): BrowserWindow | null {
    // First try focused window
    const focused = this.getFocusedWindow()
    if (focused) {
      return focused
    }

    // Fall back to any available window
    const allWindows = this.getAllWindows()
    if (allWindows.length > 0) {
      return allWindows[0].window
    }

    return null
  }

  /**
   * Show or hide macOS traffic light buttons (close/minimize/maximize).
   * Used to hide them when fullscreen overlays are open to prevent accidental clicks.
   * No-op on non-macOS platforms.
   */
  setTrafficLightsVisible(webContentsId: number, visible: boolean): void {
    if (process.platform !== 'darwin') return

    const managed = this.windows.get(webContentsId)
    if (managed && !managed.window.isDestroyed()) {
      managed.window.setWindowButtonVisibility(visible)
      // Re-apply custom traffic light position after showing buttons
      // setWindowButtonVisibility can reset position to default, so we need
      // to restore the custom position using the modern setWindowButtonPosition API
      if (visible) {
        managed.window.setWindowButtonPosition(MACOS_TRAFFIC_LIGHT_POSITION)
      }
    }
  }
}
