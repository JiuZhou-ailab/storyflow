// input: Mocked Electron browser primitives and BrowserPaneManager.
// output: Lifecycle, navigation, resource policy, and browser state assertions.
// pos: Unit coverage for Electron main BrowserPaneManager behavior.
/**
 * Tests for BrowserPaneManager.
 *
 * Mocks Electron BrowserWindow and session modules to validate lifecycle,
 * session binding, and navigation behavior.
 */

import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { describe, it, expect, beforeEach, mock, spyOn } from 'bun:test'
import { GuestLifecycle } from '../sidebar-browser'
import { SIDEBAR_COMMAND } from '../../shared/sidebar-browser'
import { setupI18n } from '@craft-agent/shared/i18n'

const createdWindows: any[] = []
const promptPermission = mock(async () => ({ response: 0 }))
let toolbarLoadFailuresRemaining = 0
const mockShellOpenExternal = mock(async () => {})
const mockIpcMainHandle = mock(() => {})
const mockMainLogWarn = mock(() => {})

function createMockWebContents() {
  const listeners: Record<string, Function[]> = {}
  let currentUrl = 'about:blank'
  return {
    mainFrame: { get url() { return currentUrl }, executeJavaScript: mock(async (_code: string) => {}) },
    userAgent: 'Mock Chrome Electron/99.0.0',
    session: {},
    isDestroyed: mock(() => false),
    on: (event: string, cb: Function) => {
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(cb)
    },
    loadURL: mock(async (url: string) => {
      currentUrl = url
      const isToolbarUrl = typeof url === 'string' && url.includes('browser-toolbar.html')
      if (isToolbarUrl && toolbarLoadFailuresRemaining > 0) {
        toolbarLoadFailuresRemaining--
        throw new Error('mock toolbar load failure')
      }
    }),
    loadFile: mock(async (_path: string, _opts?: unknown) => {
      if (toolbarLoadFailuresRemaining > 0) {
        toolbarLoadFailuresRemaining--
        throw new Error('mock toolbar load failure')
      }
    }),
    getTitle: mock(() => 'Test Page'),
    getURL: mock(() => currentUrl),
    canGoBack: mock(() => false),
    canGoForward: mock(() => false),
    goBack: mock(() => {}),
    goForward: mock(() => {}),
    reload: mock(() => {}),
    stop: mock(() => {}),
    isLoading: mock(() => false),
    isLoadingMainFrame: mock(() => false),
    removeListener: mock((event: string, cb: Function) => { listeners[event] = (listeners[event] ?? []).filter(fn => fn !== cb) }),
    setUserAgent: mock(() => {}),
    setBackgroundColor: mock(() => {}),
    ipc: { on: mock(() => {}) },
    capturePage: mock(async () => {
      const img = {
        isEmpty: () => false,
        getSize: () => ({ width: 2400, height: 1800 }),
        resize: (_opts: any) => img,
        toPNG: () => Buffer.from('fake-png'),
        toJPEG: (_quality: number) => Buffer.from('fake-jpeg'),
      }
      return img
    }),
    executeJavaScript: mock(async (expr: string) => eval(expr)),
    focus: mock(() => {}),
    setWindowOpenHandler: mock((_handler: any) => {}),
    send: mock((_channel: string, _payload?: unknown) => {}),
    debugger: {
      attach: mock(() => {}),
      detach: mock(() => {}),
      sendCommand: mock(async () => ({ nodes: [] })),
      on: mock(() => {}),
    },
    _listeners: listeners,
    _emit: (event: string, ...args: any[]) => {
      for (const cb of listeners[event] || []) cb({}, ...args)
    },
  }
}

function createMockBrowserView() {
  const webContents = createMockWebContents()
  return {
    webContents,
    setBounds: mock(() => {}),
    setAutoResize: mock(() => {}),
  }
}

function createMockWindow(opts?: { width?: number; height?: number; minWidth?: number; minHeight?: number }) {
  const listeners: Record<string, Function[]> = {}
  const webContents = createMockWebContents()
  let contentWidth = opts?.width ?? 1200
  let contentHeight = opts?.height ?? 900
  const minWidth = opts?.minWidth ?? 0
  const minHeight = opts?.minHeight ?? 0

  const win = {
    webContents,
    on: (event: string, cb: Function) => {
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(cb)
    },
    once: (event: string, cb: Function) => {
      const wrapped = (...args: any[]) => {
        listeners[event] = (listeners[event] || []).filter(fn => fn !== wrapped)
        cb(...args)
      }
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(wrapped)
    },
    _emit: (event: string, ...args: any[]) => {
      for (const cb of listeners[event] || []) cb(...args)
    },
    isDestroyed: mock(() => false),
    isVisible: mock(() => true),
    isMinimized: mock(() => false),
    restore: mock(() => {}),
    show: mock(() => {}),
    showInactive: mock(() => {}),
    setWindowButtonVisibility: mock((_visible: boolean) => {}),
    hide: mock(() => {
      win._emit('hide')
    }),
    focus: mock(() => {}),
    destroy: mock(() => {
      win._emit('closed')
    }),
    setBrowserView: mock((_view: any) => {}),
    addBrowserView: mock((_view: any) => {}),
    setTopBrowserView: mock((_view: any) => {}),
    getContentSize: mock(() => [contentWidth, contentHeight]),
    setContentSize: mock((width: number, height: number) => {
      contentWidth = Math.max(minWidth, Math.floor(width))
      contentHeight = Math.max(minHeight, Math.floor(height))
    }),
    loadURL: mock(async (_url: string) => {}),
  }
  createdWindows.push(win)
  return win
}

const mockPartition = {
  setPermissionCheckHandler: mock((_handler: Function) => {}),
  setPermissionRequestHandler: mock((_handler: Function) => {}),
  webRequest: {
    onBeforeRequest: mock((_cb: any) => {}),
    onCompleted: mock((_cb: any) => {}),
    onErrorOccurred: mock((_cb: any) => {}),
  },
  on: mock((_event: string, _cb: any) => {}),
}

mock.module('electron', () => ({
  dialog: { showMessageBox: promptPermission },
  app: {
    getPath: mock((name: string) => name === 'downloads' ? '/tmp/mock-downloads' : `/tmp/mock-${name}`),
  },
  BrowserWindow: class MockBrowserWindow {
    webContents: any
    constructor(opts?: any) {
      const win = createMockWindow(opts)
      this.webContents = win.webContents
      Object.assign(this, win)
    }
  },
  BrowserView: class MockBrowserView {
    webContents: any
    constructor(readonly options?: any) {
      const view = createMockBrowserView()
      this.webContents = view.webContents
      Object.assign(this, view)
    }
  },
  ipcMain: {
    handle: mockIpcMainHandle,
  },
  Menu: {
    buildFromTemplate: mock(() => ({
      popup: mock(() => {}),
    })),
  },
  nativeTheme: {
    shouldUseDarkColors: false,
  },
  shell: {
    openExternal: mockShellOpenExternal,
  },
  session: {
    fromPartition: mock(() => mockPartition),
  },
}))

mock.module('../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: mockMainLogWarn, debug: () => {} }
  return {
    mainLog: stubLog,
    sessionLog: stubLog,
    handlerLog: stubLog,
    windowLog: stubLog,
    searchLog: stubLog,
    isDebugMode: false,
    getLogFilePath: () => '/tmp/main.log',
  }
})

mock.module('../browser-cdp', () => ({
  BrowserCDP: class MockBrowserCDP {
    detach = mock(() => {})
    waitForFirstPaint = mock(async () => {})
    captureGuest = mock(async () => Buffer.from('guest-png'))
    getAccessibilitySnapshot = mock(async () => ({
      url: 'https://example.com',
      title: 'Example',
      nodes: [],
    }))
    clickElement = mock(async () => ({
      ref: '@e1',
      box: { x: 0, y: 0, width: 10, height: 10 },
      clickPoint: { x: 5, y: 5 },
    }))
    fillElement = mock(async () => ({
      ref: '@e1',
      box: { x: 0, y: 0, width: 10, height: 10 },
      clickPoint: { x: 5, y: 5 },
    }))
    selectOption = mock(async () => ({
      ref: '@e1',
      box: { x: 0, y: 0, width: 10, height: 10 },
      clickPoint: { x: 5, y: 5 },
    }))
    renderTemporaryOverlay = mock(async () => {})
    clearTemporaryOverlay = mock(async () => {})
    getViewportMetrics = mock(async () => ({ width: 1200, height: 900, dpr: 2, scrollX: 0, scrollY: 0 }))
    getElementGeometry = mock(async () => ({
      ref: '@e1',
      box: { x: 0, y: 0, width: 10, height: 10 },
      clickPoint: { x: 5, y: 5 },
    }))
    getElementGeometryBySelector = mock(async () => ({
      ref: 'selector:div.card',
      box: { x: 5, y: 5, width: 20, height: 20 },
      clickPoint: { x: 15, y: 15 },
    }))
  },
}))

const { BrowserPaneManager } = await import('../browser-pane-manager')

describe('BrowserPaneManager', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    toolbarLoadFailuresRemaining = 0
    mockShellOpenExternal.mockClear()
    mockIpcMainHandle.mockClear()
    mockMainLogWarn.mockClear()
    manager = new BrowserPaneManager()
  })

  function setupSidebar() {
    const host = createMockWindow()
    let command!: (event: object, id: number, args: object) => Promise<void>
    const frame = {}
    Object.assign(host.webContents, {
      mainFrame: frame,
      ipc: { handle: (channel: string, fn: typeof command) => { if (channel === SIDEBAR_COMMAND) command = fn } },
    })
    manager.installSidebarBrowser(host as unknown as Electron.BrowserWindow)
    const attach = (id: number) => {
      const page = createMockWebContents()
      Object.assign(page, { id, session: mockPartition, once: page.on, close: () => page._emit('destroyed') })
      host.webContents._emit('did-attach-webview', page)
      return page
    }
    const sync = (id: number, selected: boolean, sessionId = 'a') =>
      command({ senderFrame: frame }, id, { type: 'sync', selected, visible: false, sessionId })
    return { host, attach, sync, command }
  }

  it('guards guest subframes and redirects without blocking embedded web content', () => {
    const { attach } = setupSidebar()
    const page = attach(11)
    const blocked = ['file:///tmp/page', 'CraftAgents://settings', 'mailto:test@example.org', 'custom://external']
    if (process.env.CRAFT_DEEPLINK_SCHEME) blocked.push(process.env.CRAFT_DEEPLINK_SCHEME + '://settings')
    const embedded = ['about:srcdoc', 'blob:https://example.org/id', 'data:text/html,hello']
    for (const name of ['will-frame-navigate', 'will-redirect']) {
      const guard = page._listeners[name]![0]!
      for (const url of blocked) {
        const preventDefault = mock(() => {})
        guard({ url, isMainFrame: false, preventDefault })
        expect(preventDefault).toHaveBeenCalled()
      }
      for (const url of [...embedded, 'about:blank', 'https://example.org', 'http://localhost/']) {
        const preventDefault = mock(() => {})
        guard({ url, isMainFrame: false, preventDefault })
        expect(preventDefault).not.toHaveBeenCalled()
      }
      for (const url of embedded) {
        const preventDefault = mock(() => {})
        guard({ url, isMainFrame: true, preventDefault })
        expect(preventDefault).toHaveBeenCalled()
      }
    }
  })

  it('waits for a frozen guest to resume before dispatching a click', async () => {
    const { attach, sync } = setupSidebar()
    attach(11)
    await sync(11, true)
    const instance = manager.getInstance('sidebar-11')!
    const guest = instance.guest!
    guest.lifecycle.dispose()
    const frozen = Promise.withResolvers<void>()
    const events: string[] = []
    guest.lifecycle = new GuestLifecycle(async state => {
      await Bun.sleep(1)
      events.push(state)
      if (state === 'frozen') frozen.resolve()
    }, error => { throw error }, 10)
    const click = instance.cdp.clickElement.bind(instance.cdp)
    instance.cdp.clickElement = async ref => {
      events.push('click')
      return click(ref)
    }
    try {
      await guest.lifecycle.touch(false)
      await frozen.promise
      await manager.clickElement(instance.id, '@e1')
      expect(events).toEqual(['frozen', 'active', 'click'])
    } finally {
      manager.destroyAll()
    }
  })

  it('routes tools to the selected guest, keeps other sessions separate and never closes the host', async () => {
    const { host, attach, sync, command } = setupSidebar()
    const first = attach(11)
    const second = attach(12)
    await sync(11, true)
    await sync(12, false)
    expect(manager.createForSession('a')).toBe('sidebar-11')
    await sync(11, false)
    await sync(12, true)
    await manager.navigate(manager.createForSession('a'), 'example.com')
    expect(second.loadURL).toHaveBeenCalledWith('https://example.com')
    expect(first.loadURL).not.toHaveBeenCalled()

    const popup = second.setWindowOpenHandler.mock.calls[0]![0]
    expect(popup({ url: 'https://example.com/details' })).toEqual({ action: 'deny' })
    expect(host.webContents.send).toHaveBeenCalledWith('sidebar-browser:event', 12,
      { type: 'popup', url: 'https://example.com/details' })
    host.webContents.send.mockClear()
    for (const url of ['file:///tmp/page', 'about:blank', 'javascript:void(0)', 'craftagents://settings']) {
      expect(popup({ url })).toEqual({ action: 'deny' })
    }
    expect(host.webContents.send).not.toHaveBeenCalled()

    second.executeJavaScript.mockResolvedValueOnce(true)
    expect((await manager.screenshot('sidebar-12')).imageBuffer.toString()).toBe('guest-png')
    expect(second.capturePage).not.toHaveBeenCalled()
    expect(host.webContents.send).toHaveBeenLastCalledWith('sidebar-browser:event', 12, { type: 'capture', active: false })

    expect(() => manager.bindSession('sidebar-11', 'b')).toThrow('different session')
    await expect(sync(12, true, 'b')).rejects.toThrow('Invalid sidebar session')
    await expect(sync(99, true)).rejects.toThrow('Unknown sidebar tab')
    await expect(command({}, 12, { type: 'detach' })).rejects.toThrow('Unknown sidebar tab')
    await expect(manager.navigate('sidebar-12', 'file:///tmp/page')).rejects.toThrow('Unsupported')
    manager.unbindAllForSession('a')
    expect(manager.getBoundForSession('b')).toBeNull()
    expect(manager.createForSession('a')).toBe('sidebar-12')
    expect(manager.getBrowserWindows()).toEqual([])
    manager.hide('sidebar-12')
    manager.destroyAll()
    expect(host.hide).not.toHaveBeenCalled()
    expect(host.destroy).not.toHaveBeenCalled()
    expect(manager.listInstances()).toEqual([])
  })

  it('reports failed sidebar loads but not stopped or replaced ones, while tools still see both', async () => {
    const { host, attach, sync, command } = setupSidebar()
    const page = attach(11)
    await sync(11, true)
    const failWith = (errno: number) => Object.assign(new Error(`load (${errno})`), { errno })
    const run = (action: object) => command({ senderFrame: host.webContents.mainFrame }, 11, action)

    page.loadURL.mockRejectedValueOnce(failWith(-3))
    await expect(manager.navigate('sidebar-11', 'https://example.com')).rejects.toThrow('load (-3)')

    const navigate = spyOn(manager, 'navigate')
    const open = { type: 'navigate', url: 'https://example.com' }
    // A blocked redirect also ends in ERR_FAILED (-2) without did-fail-load, so opening here must report it.
    for (const [action, errno, reported] of [
      [open, -3, false], [open, -2, true], [open, -102, true],
      [{ type: 'detach' }, -3, false], [{ type: 'detach' }, -2, false], [{ type: 'detach' }, -102, true],
    ] as const) {
      navigate.mockRejectedValueOnce(failWith(errno))
      const result = await run(action).then(() => null, (error: Error) => error.message)
      expect(result, `${action.type} ${errno}`).toBe(reported ? `load (${errno})` : null)
    }
    manager.destroyAll()
  })

  it('creates and lists instances', () => {
    const id = manager.createInstance('test-1')
    const list = manager.listInstances()
    expect(id).toBe('test-1')
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe('test-1')
    expect(list[0].agentControlActive).toBe(false)
  })

  it('is idempotent when explicit ID already exists', () => {
    const first = manager.createInstance('same-id')
    const second = manager.createInstance('same-id')
    expect(first).toBe('same-id')
    expect(second).toBe('same-id')
    expect(manager.listInstances()).toHaveLength(1)
  })

  it('cleans up hidden blank manual instances before creating above the soft resource budget', () => {
    for (let index = 0; index < 7; index += 1) {
      manager.createInstance(`budget-${index}`)
    }

    const ids = manager.listInstances().map((info) => info.id)
    expect(ids).not.toContain('budget-0')
    expect(ids).toContain('budget-6')
    expect(manager.listInstances()).toHaveLength(6)
    expect(mockMainLogWarn).not.toHaveBeenCalledWith(expect.stringContaining('creating instance above soft limit'))
  })

  it('keeps session-owned instances when creating above the soft resource budget', () => {
    for (let index = 0; index < 6; index += 1) {
      manager.createInstance(`budget-session-${index}`, {
        ownerType: 'session',
        ownerSessionId: `session-${index}`,
      })
    }

    manager.createInstance('budget-session-overflow')

    expect(manager.listInstances().map((info) => info.id)).toContain('budget-session-0')
    expect(manager.listInstances()).toHaveLength(7)
    expect(mockMainLogWarn).toHaveBeenCalledWith(expect.stringContaining('creating instance above soft limit'))
  })

  it('keeps visible instances when creating above the soft resource budget', () => {
    for (let index = 0; index < 6; index += 1) {
      const id = `budget-visible-${index}`
      manager.createInstance(id)
      const instance = (manager as any).instances.get(id)
      instance.toolbarReady = true
      manager.focus(id)
    }

    manager.createInstance('budget-visible-overflow')

    expect(manager.listInstances().map((info) => info.id)).toContain('budget-visible-0')
    expect(manager.listInstances()).toHaveLength(7)
    expect(mockMainLogWarn).toHaveBeenCalledWith(expect.stringContaining('creating instance above soft limit'))
  })

  it('keeps real navigated instances when creating above the soft resource budget', async () => {
    for (let index = 0; index < 6; index += 1) {
      const id = `budget-real-url-${index}`
      manager.createInstance(id)
      await manager.navigate(id, `https://example.com/${index}`)
      const instance = (manager as any).instances.get(id)
      instance.pageView.webContents._emit('did-navigate', `https://example.com/${index}`)
    }

    manager.createInstance('budget-real-url-overflow')

    expect(manager.listInstances().map((info) => info.id)).toContain('budget-real-url-0')
    expect(manager.listInstances()).toHaveLength(7)
    expect(mockMainLogWarn).toHaveBeenCalledWith(expect.stringContaining('creating instance above soft limit'))
  })

  it('allows http(s) popups with shared browser partition', () => {
    manager.createInstance('popup-allow')
    const instance = (manager as any).instances.get('popup-allow')
    const openHandler = instance.pageView.webContents.setWindowOpenHandler.mock.calls[0][0]

    const result = openHandler({
      url: 'https://accounts.google.com/o/oauth2/v2/auth',
      disposition: 'new-popup',
      frameName: 'oauth-popup',
    })

    expect(result.action).toBe('allow')
    expect(result.overrideBrowserWindowOptions?.webPreferences?.partition).toBe('persist:browser-pane')
    expect(result.overrideBrowserWindowOptions?.webPreferences?.nodeIntegration).toBe(false)
    expect(result.overrideBrowserWindowOptions?.webPreferences?.contextIsolation).toBe(true)
  })

  it('only accepts the loaded empty-state page, including its launch hash', async () => {
    manager.createInstance('empty')
    const wc = (manager as any).instances.get('empty').pageView.webContents
    const empty = wc.loadFile.mock.calls.length
      ? pathToFileURL(wc.loadFile.mock.calls[0][0]).href
      : wc.loadURL.mock.calls[0][0]
    for (const url of ['https://example.com/browser-empty-state.html', empty + '?other', empty + '.other']) {
      wc.getURL = () => url + '#launch=route=settings'
      expect((await manager.handleEmptyStateLaunchFromRenderer(wc.id, { route: 'settings' })).handled).toBe(false)
      expect(await (manager as any).maybeHandleEmptyStateLaunch((manager as any).instances.get('empty'), wc.getURL())).toBe(false)
    }
    expect(mockShellOpenExternal).not.toHaveBeenCalled()
    wc.getURL = () => empty + '#launch=route=settings'
    expect((await manager.handleEmptyStateLaunchFromRenderer(wc.id, { route: 'settings' })).handled).toBe(true)
  })

  it('guards page, popup and redirect navigation while retaining HTTPS', async () => {
    manager.createInstance('guard')
    const page = (manager as any).instances.get('guard').pageView.webContents
    const popup = createMockWindow()
    page._emit('did-create-window', popup, { url: 'https://example.com' })
    for (const wc of [page, popup.webContents]) {
      for (const url of ['CraftAgents://settings', 'file:///tmp/page.html']) {
        for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
          const preventDefault = mock(() => {})
          wc._listeners[name][0]({ url, preventDefault })
          expect(preventDefault).toHaveBeenCalled()
        }
        expect(wc.setWindowOpenHandler.mock.calls[0][0]({ url }).action).toBe('deny')
        await expect(manager.navigate('guard', url)).rejects.toThrow('Blocked')
      }
      const preventDefault = mock(() => {})
      wc._listeners['will-navigate'][0]({ url: 'https://example.com', preventDefault })
      expect(preventDefault).not.toHaveBeenCalled()
      expect(wc.setWindowOpenHandler.mock.calls[0][0]({ url: 'https://example.com' }).action).toBe('allow')
    }
    expect(mockShellOpenExternal).not.toHaveBeenCalled()
  })

  it('checks all upload paths against the bound session before sending any to CDP', async () => {
    const { attach, sync } = setupSidebar()
    attach(41)
    await sync(41, true, 'session-a')
    const id = manager.createForSession('session-a')
    const instance = (manager as any).instances.get(id)
    const send = instance.cdp.setFileInputFiles = mock(async () => ({}))
    const file = join(__dirname, 'browser-pane-manager.isolated.ts')
    manager.setUploadDirsResolver(sid => sid === 'session-a' ? [__dirname] : [])
    for (const outside of [join(__dirname, '../browser-pane-manager.ts'), homedir(), tmpdir()]) {
      await expect(manager.uploadFile(id, '@e1', [file, outside])).rejects.toThrow('Access denied')
    }
    expect(send).not.toHaveBeenCalled()
    await manager.uploadFile(id, '@e1', [file])
    expect(send).toHaveBeenCalledWith('@e1', [file])
    expect(() => manager.bindSession(id, 'session-b')).toThrow('different session')
    manager.unbindSession(id)
    await expect(manager.uploadFile(id, '@e1', [file])).rejects.toThrow('bound workspace')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('denies app deep-link popups without forwarding them', async () => {
    manager.createInstance('popup-deeplink')
    const instance = (manager as any).instances.get('popup-deeplink')
    const openHandler = instance.pageView.webContents.setWindowOpenHandler.mock.calls[0][0]

    const result = openHandler({
      url: 'craftagents://settings',
      disposition: 'new-popup',
      frameName: '',
    })

    expect(result).toEqual({ action: 'deny' })
    await Bun.sleep(0)
    expect(mockShellOpenExternal).not.toHaveBeenCalled()
  })

  it('destroys child popups when parent instance is destroyed', () => {
    manager.createInstance('popup-parent')
    const instance = (manager as any).instances.get('popup-parent')

    const popupWindow = createMockWindow({ width: 520, height: 720 })
    instance.pageView.webContents._emit('did-create-window', popupWindow, { url: 'https://accounts.google.com/signin' })

    expect((manager as any).popupWindowsByParentInstanceId.get('popup-parent')?.size).toBe(1)

    manager.destroyInstance('popup-parent')

    expect(popupWindow.destroy).toHaveBeenCalledTimes(1)
    expect((manager as any).popupWindowsByParentInstanceId.has('popup-parent')).toBe(false)
  })

  it('destroys instances', () => {
    manager.createInstance('d1')
    manager.destroyInstance('d1')
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('destroys instance via toolbar destroy IPC handler', async () => {
    manager.createInstance('d-ipc-destroy')
    manager.registerToolbarIpc()

    const destroyRegistration = (
      mockIpcMainHandle.mock.calls as unknown as Array<[
        string,
        (_event: unknown, instanceId: string) => Promise<void>,
      ]>
    ).find(([channel]) => channel === 'browser-toolbar:destroy')

    expect(destroyRegistration).toBeTruthy()
    if (!destroyRegistration) throw new Error('Expected browser-toolbar:destroy IPC registration')

    const [, destroyHandler] = destroyRegistration
    const instance = (manager as any).instances.get('d-ipc-destroy')
    const toolbar = instance.toolbarView
    const prefs = toolbar.options.webPreferences
    expect(prefs.sandbox).toBe(true)
    expect(prefs.session).toBeUndefined()
    expect(prefs.partition).toBe('browser-pane-toolbar')
    const sender = toolbar.webContents
    await destroyHandler({ sender: instance.pageView.webContents, senderFrame: sender.mainFrame }, instance.id)
    await destroyHandler({ sender, senderFrame: {} }, instance.id)
    const { attach, sync } = setupSidebar()
    const guest = attach(11)
    await sync(11, true)
    await destroyHandler({ sender, senderFrame: sender.mainFrame }, 'sidebar-11')
    expect(manager.getInstance('sidebar-11')).toBeDefined()
    guest._emit('destroyed')
    expect(manager.listInstances()).toHaveLength(1)
    await destroyHandler({ sender, senderFrame: sender.mainFrame }, instance.id)

    expect(manager.listInstances()).toHaveLength(0)
  })

  it('emits removed callback exactly once when destroy triggers closed', () => {
    const removed: string[] = []
    manager.onRemoved((id) => removed.push(id))

    manager.createInstance('d-removed-once')
    manager.destroyInstance('d-removed-once')

    expect(removed).toEqual(['d-removed-once'])
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('ignores late state events after instance was removed', () => {
    const states: string[] = []
    manager.onStateChange((info) => states.push(info.id))

    manager.createInstance('d-late-state')
    const instance = (manager as any).instances.get('d-late-state')
    states.length = 0

    manager.destroyInstance('d-late-state')
    const countAfterDestroy = states.length

    instance.window._emit('hide')
    instance.window._emit('show')

    expect(states.length).toBe(countAfterDestroy)
  })

  async function permissions() {
    mockPartition.setPermissionCheckHandler.mockClear()
    mockPartition.setPermissionRequestHandler.mockClear()
    const { host, attach, command } = setupSidebar()
    host.webContents._emit('will-attach-webview', {}, { src: 'about:blank', partition: 'persist:browser-pane' })
    expect(mockPartition.setPermissionRequestHandler).toHaveBeenCalledTimes(1)
    const guest = attach(42)
    const sync = (selected: boolean, visible: boolean) => command({ senderFrame: host.webContents.mainFrame },
      42, { type: 'sync', sessionId: 'a', selected, visible })
    await sync(true, true)
    manager.createInstance('permissions')
    expect(mockPartition.setPermissionRequestHandler).toHaveBeenCalledTimes(1)
    expect(mockPartition.setPermissionCheckHandler).toHaveBeenCalledTimes(1)
    const check = mockPartition.setPermissionCheckHandler.mock.calls[0]![0]!
    const request = mockPartition.setPermissionRequestHandler.mock.calls[0]![0]!
    const url = 'https://meet.example/room?private=1'
    promptPermission.mockClear()
    return {
      host, sync,
      standaloneRequest: () => new Promise<boolean>(resolve => {
        const page = manager.getInstance('permissions')!.pageView.webContents
        request(page, 'notifications', resolve, { requestingUrl: url, isMainFrame: true })
      }),
      check: (permission: string, mediaType?: string, origin = url, isMainFrame = true) =>
        check(guest, permission, origin, { mediaType, isMainFrame }),
      request: (permission: string, mediaTypes?: string[], requestingUrl = url, isMainFrame = true) =>
        new Promise<boolean>(resolve => request(guest, permission, resolve, { requestingUrl, mediaTypes, isMainFrame })),
    }
  }

  it('denies sensitive and unknown permissions on both paths without a prompt', async () => {
    const { check, request } = await permissions()
    for (const name of ['clipboard-read', 'geolocation', 'idle-detection', 'window-management', 'unknown']) {
      expect(check(name)).toBe(false)
      expect(await request(name)).toBe(false)
    }
    for (const name of ['clipboard-sanitized-write', 'fullscreen', 'pointerLock']) {
      expect(check(name)).toBe(true)
      expect(await request(name)).toBe(true)
    }
    expect(promptPermission).not.toHaveBeenCalled()
  })

  it('shares a single notification decision by origin and remembers refusal', async () => {
    const { check, request, host } = await permissions()
    expect(check('notifications')).toBe(false)
    const first = request('notifications', undefined, 'https://meet.example/guest')
    expect(promptPermission).toHaveBeenCalledWith(host, expect.objectContaining({
      detail: 'https://meet.example', cancelId: 0, defaultId: 0,
    }))
    expect(await Promise.all([first, request('notifications')])).toEqual([false, false])
    expect(await request('notifications')).toBe(false)
    expect(promptPermission).toHaveBeenCalledTimes(1)
    promptPermission.mockResolvedValueOnce({ response: 1 })
    expect(await request('notifications', undefined, 'https://meet.example:8443')).toBe(true)
    expect(check('notifications', undefined, 'https://meet.example:8443/path')).toBe(true)
    expect(check('notifications')).toBe(false)
    expect(promptPermission).toHaveBeenCalledTimes(2)
  })

  it('requires a visible standalone page for prompts and shares its decision with the sidebar', async () => {
    const { standaloneRequest, request } = await permissions()
    expect(await standaloneRequest()).toBe(false)
    expect(promptPermission).not.toHaveBeenCalled()
    const owner = manager.getInstance('permissions')!.window
    createdWindows[1]._emit('show')
    promptPermission.mockResolvedValueOnce({ response: 1 })
    expect(await Promise.all([standaloneRequest(), request('notifications')])).toEqual([true, true])
    expect(promptPermission).toHaveBeenCalledWith(owner, expect.anything())
    expect(promptPermission).toHaveBeenCalledTimes(1)
  })

  it('denies subframes before and after a top-level grant on both paths', async () => {
    const { check, request } = await permissions()
    for (const permission of ['notifications', 'media']) {
      const devices = permission === 'media' ? ['audio'] : undefined
      expect(await request(permission, devices, undefined, false)).toBe(false)
      promptPermission.mockResolvedValueOnce({ response: 1 })
      expect(await request(permission, devices)).toBe(true)
      expect(check(permission, devices?.[0])).toBe(true)
      expect(check(permission, devices?.[0], undefined, false)).toBe(false)
      expect(await request(permission, devices, undefined, false)).toBe(false)
    }
    expect(promptPermission).toHaveBeenCalledTimes(2)
  })

  it('drops unrelated prompts while busy without remembering a refusal', async () => {
    const { request } = await permissions()
    const other = 'https://other.example'
    const first = request('notifications')
    const competing = request('notifications', undefined, other)
    const camera = request('media', ['video'])
    expect(await Promise.all([first, competing, camera])).toEqual([false, false, false])
    expect(promptPermission).toHaveBeenCalledTimes(1)
    promptPermission.mockResolvedValueOnce({ response: 1 })
    expect(await request('notifications', undefined, other)).toBe(true)
    expect(promptPermission).toHaveBeenCalledTimes(2)
  })

  it('allows retry after a hidden owner, collapsed sidebar or unselected tab becomes visible', async () => {
    const { host, request, sync } = await permissions()
    host.isVisible.mockReturnValueOnce(false)
    expect(await request('notifications')).toBe(false)
    host.isMinimized.mockReturnValueOnce(true)
    expect(await request('notifications')).toBe(false)
    await sync(false, true)
    expect(await request('notifications')).toBe(false)
    await sync(true, false)
    expect(await request('notifications')).toBe(false)
    expect(promptPermission).not.toHaveBeenCalled()
    await sync(true, true)
    promptPermission.mockResolvedValueOnce({ response: 1 })
    expect(await request('notifications')).toBe(true)
  })

  it('keeps device choices separate and never upgrades a refusal with a combined request', async () => {
    const { check, request } = await permissions()
    promptPermission.mockResolvedValueOnce({ response: 1 })
    const audio = request('media', ['audio'])
    expect(check('media', 'audio')).toBe(false)
    const both = request('media', ['audio', 'video'])
    expect(await audio).toBe(true)
    expect(await both).toBe(false)
    expect(check('media', 'audio')).toBe(true)
    expect(check('media', 'video')).toBe(false)
    expect(check('media', 'unknown')).toBe(false)
    expect(check('notifications')).toBe(false)
    expect(await request('media', ['video'])).toBe(false)
    expect(await request('media', ['video', 'audio'])).toBe(false)
    expect(promptPermission).toHaveBeenCalledTimes(2)
  })

  it('asks once for both devices and reuses the answer for either device', async () => {
    const { request } = await permissions()
    promptPermission.mockResolvedValueOnce({ response: 1 })
    expect(await request('media', ['audio', 'video'])).toBe(true)
    expect(await request('media', ['video'])).toBe(true)
    expect(await request('media', ['audio'])).toBe(true)
    expect(promptPermission).toHaveBeenCalledTimes(1)
  })

  it('fails closed on invalid origins, ambiguous media and dialog errors', async () => {
    const { request } = await permissions()
    for (const url of ['invalid', 'file:///tmp/test', 'data:text/plain,hello']) {
      expect(await request('notifications', undefined, url)).toBe(false)
    }
    expect(await request('media')).toBe(false)
    expect(await request('media', ['screen'])).toBe(false)
    expect(promptPermission).not.toHaveBeenCalled()
    promptPermission.mockRejectedValueOnce(new Error('closed'))
    expect(await request('notifications')).toBe(false)
    expect(await request('notifications')).toBe(false)
    expect(promptPermission).toHaveBeenCalledTimes(1)
  })

  it('binds and unbinds sessions', () => {
    manager.createInstance('b1')
    manager.bindSession('b1', 'session-abc')
    expect(manager.listInstances()[0].boundSessionId).toBe('session-abc')
    expect(manager.listInstances()[0].ownerType).toBe('session')

    manager.unbindSession('b1')
    expect(manager.listInstances()[0].boundSessionId).toBeNull()
    expect(manager.listInstances()[0].ownerType).toBe('manual')
  })

  it('createForSession returns canonical sidebar instance', async () => {
    const { attach, sync } = setupSidebar()
    attach(42)
    await sync(42, true, 'sess-1')
    const id1 = manager.createForSession('sess-1')
    const id2 = manager.createForSession('sess-1')
    const info = manager.listInstances()[0]

    expect(id1).toBe(id2)
    expect(info.ownerType).toBe('session')
    expect(info.ownerSessionId).toBe('sess-1')
    expect(manager.listInstances()).toHaveLength(1)
  })

  it('refuses to create an independent window when the sidebar guest is unavailable', () => {
    expect(() => manager.createForSession('sidebar-required')).toThrow(/sidebar/i)
    expect(createdWindows).toHaveLength(0)
  })

  it('getOrCreateForSession requests a sidebar guest without creating a window', () => {
    const id1 = manager.getOrCreateForSession('sess-1')
    const id2 = manager.getOrCreateForSession('sess-1')
    expect(id1).toBe(id2)
    expect(id1).toBe('sidebar-pending-sess-1')
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('waitForSessionInstance requests the sidebar guest before waiting', async () => {
    const states: any[] = []
    manager.onStateChange(info => states.push(info))
    const pending = manager.waitForSessionInstance('wait-session', { timeoutMs: 20 })
    expect(states).toContainEqual(expect.objectContaining({
      id: 'sidebar-pending-wait-session',
      boundSessionId: 'wait-session',
      agentControlActive: true,
    }))
    await expect(pending).rejects.toThrow('sidebar browser')
    expect(createdWindows).toHaveLength(0)
  })

  describe('stand-in page shown until the sidebar page exists', () => {
    const standIn = 'sidebar-pending-sess-stand-in'
    function requestPage() {
      const states: Array<{ id: string; surface?: string; agentControlActive: boolean }> = []
      const removed: string[] = []
      manager.onStateChange(info => states.push(info))
      manager.onRemoved(id => removed.push(id))
      manager.getOrCreateForSession('sess-stand-in')
      manager.setAgentControl('sess-stand-in', { displayName: 'Navigate' })
      expect(states.at(-1)).toMatchObject({ id: standIn, surface: 'sidebar', agentControlActive: true })
      expect(removed).toEqual([])
      return { states, removed }
    }

    it('is withdrawn when the real page takes over', async () => {
      const { attach, sync } = setupSidebar()
      const { states, removed } = requestPage()
      attach(71)
      await sync(71, true, 'sess-stand-in')
      expect(removed).toEqual([standIn])
      expect(states.at(-1)).toMatchObject({ id: 'sidebar-71', surface: 'sidebar', agentControlActive: true })
      await sync(71, true, 'sess-stand-in')
      expect(removed).toEqual([standIn])
    })

    it('is withdrawn when the page never opens, and a later request sends it again', async () => {
      const { states, removed } = requestPage()
      const first = manager.waitForSessionInstance('sess-stand-in', { timeoutMs: 10 })
      const second = manager.waitForSessionInstance('sess-stand-in', { timeoutMs: 40 })
      await expect(first).rejects.toThrow('sidebar browser')
      expect(removed).toEqual([])
      await expect(second).rejects.toThrow('sidebar browser')
      expect(removed).toEqual([standIn])
      states.length = 0
      manager.getOrCreateForSession('sess-stand-in')
      expect(states).toContainEqual(expect.objectContaining({ id: standIn, agentControlActive: true }))
    })

    it('is withdrawn when the turn ends or is stopped first', async () => {
      const { removed } = requestPage()
      await manager.clearVisualsForSession('sess-stand-in')
      expect(removed).toEqual([standIn])
    })

    it('is withdrawn at Stop, which also ends the wait for the page', async () => {
      const { attach, sync } = setupSidebar()
      const { states, removed } = requestPage()
      const waiting = manager.waitForSessionInstance('sess-stand-in')
      manager.markAgentControlStopping('sess-stand-in')
      await expect(waiting).rejects.toThrow('sidebar browser')
      expect(removed).toEqual([standIn])
      attach(73)
      await sync(73, true, 'sess-stand-in')
      expect(states.at(-1)).toMatchObject({ id: 'sidebar-73', agentControlActive: false })
    })

    it('is withdrawn when the conversation is deleted, without leaving AI control behind', async () => {
      const { attach, sync } = setupSidebar()
      const { states, removed } = requestPage()
      manager.destroyForSession('sess-stand-in')
      expect(removed).toEqual([standIn])
      attach(72)
      await sync(72, true, 'sess-stand-in')
      expect(states.at(-1)).toMatchObject({ id: 'sidebar-72', agentControlActive: false })
    })
  })

  it('does not classify ordinary password text or links as a security challenge', async () => {
    const { attach, sync } = setupSidebar()
    const page = attach(61)
    await sync(61, true, 'ordinary-page')
    const instance = manager.getInstance('sidebar-61')!
    page.executeJavaScript.mockResolvedValueOnce([])
    instance.cdp.getAccessibilitySnapshot = mock(async () => ({
      url: 'https://example.com/article',
      title: 'Password recovery guide',
      nodes: [
        { ref: '@e1', role: 'link', name: 'Forgot password?' },
        { ref: '@e2', role: 'staticText', name: 'This article explains password managers and verification codes.' },
        { ref: '@e3', role: 'button', name: 'Read more' },
      ],
    }))
    const result = await manager.detectSecurityChallenge('sidebar-61')
    expect(result.detected).toBe(false)
    expect(result.signals).toEqual([])
  })

  it('createForSession never reuses an independent manual window', () => {
    manager.createInstance('manual-1')

    expect(() => manager.createForSession('sess-reuse')).toThrow(/sidebar/i)
    const info = manager.listInstances()[0]
    expect(info.id).toBe('manual-1')
    expect(info.ownerType).toBe('manual')
    expect(manager.listInstances()).toHaveLength(1)
  })

  it('navigate normalizes hostnames to https', async () => {
    manager.createInstance('nav-1')
    await manager.navigate('nav-1', 'example.com')
    const instance = (manager as any).instances.get('nav-1')
    expect(instance.pageView.webContents.loadURL).toHaveBeenCalledWith('https://example.com')
  })

  it.each([
    ['localhost', 'http://localhost'],
    ['localhost:3000', 'http://localhost:3000'],
    ['LOCALHOST:3000/a?b=1#c', 'http://LOCALHOST:3000/a?b=1#c'],
    ['127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['127.0.0.1:8080?draft=1', 'http://127.0.0.1:8080?draft=1'],
    ['[::1]', 'http://[::1]'],
    ['[::1]:5173/index.html', 'http://[::1]:5173/index.html'],
    // An explicit scheme always wins.
    ['https://localhost:3000', 'https://localhost:3000'],
    ['https://127.0.0.1', 'https://127.0.0.1'],
    // Everything else keeps https or search.
    ['example.com:8080/path', 'https://example.com:8080/path'],
    ['192.168.1.10:3000', 'https://192.168.1.10:3000'],
    ['localhost.example.com', 'https://localhost.example.com'],
    ['127.0.0.1.example.com', 'https://127.0.0.1.example.com'],
    ['http://example.com', 'http://example.com'],
    ['localhost not working', 'https://duckduckgo.com/?q=localhost%20not%20working'],
  ])('navigate opens %s as %s', async (typed, opened) => {
    manager.createInstance('nav-local')
    await manager.navigate('nav-local', typed)
    expect((manager as any).instances.get('nav-local').pageView.webContents.loadURL).toHaveBeenLastCalledWith(opened)
  })

  it('navigate treats plain text as search query', async () => {
    manager.createInstance('nav-2')
    await manager.navigate('nav-2', 'craft agents browser tools')
    const instance = (manager as any).instances.get('nav-2')
    expect(instance.pageView.webContents.loadURL).toHaveBeenCalledWith(
      'https://duckduckgo.com/?q=craft%20agents%20browser%20tools'
    )
  })

  it('clears navigation timeout timer on success', async () => {
    manager.createInstance('nav-timeout')

    const originalClearTimeout = globalThis.clearTimeout
    const clearTimeoutSpy = mock((handle: Parameters<typeof clearTimeout>[0]) => originalClearTimeout(handle))
    ;(globalThis as any).clearTimeout = clearTimeoutSpy

    try {
      await manager.navigate('nav-timeout', 'https://example.com')
      expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(0)
    } finally {
      ;(globalThis as any).clearTimeout = originalClearTimeout
    }
  })

  it('focus brings the instance window to front', () => {
    manager.createInstance('f1')
    manager.focus('f1')

    const instance = (manager as any).instances.get('f1')
    instance.toolbarView.webContents.getURL = mock(() => 'file:///renderer/browser-toolbar.html')
    instance.toolbarView.webContents._emit('did-finish-load')

    expect(instance.window.show).toHaveBeenCalled()
    expect(instance.window.focus).toHaveBeenCalled()
  })

  it('dedupes repeated focus calls before ready-to-show', () => {
    manager.createInstance('f2')

    manager.focus('f2')
    manager.focus('f2')
    manager.focus('f2')

    const instance = (manager as any).instances.get('f2')
    instance.toolbarView.webContents.getURL = mock(() => 'file:///renderer/browser-toolbar.html')
    instance.toolbarView.webContents._emit('did-finish-load')

    expect(instance.window.show.mock.calls.length).toBe(1)
    expect(instance.window.focus.mock.calls.length).toBe(1)
  })

  it('cancels deferred pre-ready focus when hide happens first', () => {
    manager.createInstance('f-hide-race')

    manager.focus('f-hide-race')
    manager.hide('f-hide-race')

    const instance = (manager as any).instances.get('f-hide-race')
    const showCallsBeforeReady = instance.window.show.mock.calls.length
    const focusCallsBeforeReady = instance.window.focus.mock.calls.length

    instance.window._emit('ready-to-show')

    expect(instance.window.show.mock.calls.length).toBe(showCallsBeforeReady)
    expect(instance.window.focus.mock.calls.length).toBe(focusCallsBeforeReady)
  })

  it('user close hides window and keeps instance alive', () => {
    manager.createInstance('h1')
    const instance = (manager as any).instances.get('h1')

    const closeEvent = { preventDefault: mock(() => {}) }
    instance.window._emit('close', closeEvent)

    expect(closeEvent.preventDefault).toHaveBeenCalled()
    expect(instance.window.hide).toHaveBeenCalled()
    expect(manager.listInstances()).toHaveLength(1)
    expect(manager.listInstances()[0].isVisible).toBe(false)
  })

  it('does not intercept close when destroy is explicit', () => {
    manager.createInstance('h-explicit-destroy')
    const instance = (manager as any).instances.get('h-explicit-destroy')

    ;(manager as any).destroyingIds.add('h-explicit-destroy')

    const closeEvent = { preventDefault: mock(() => {}) }
    instance.window._emit('close', closeEvent)

    expect(closeEvent.preventDefault).not.toHaveBeenCalled()
    expect(instance.window.hide).not.toHaveBeenCalled()
  })

  it('still destroys instance when cleanup throws', () => {
    manager.createInstance('destroy-cleanup-throw')
    const instance = (manager as any).instances.get('destroy-cleanup-throw')

    ;(manager as any).updateNativeOverlayState = () => {
      throw new Error('mock overlay cleanup failure')
    }

    expect(() => manager.destroyInstance('destroy-cleanup-throw')).not.toThrow()
    expect(instance.window.destroy).toHaveBeenCalledTimes(1)
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('emits removed callback when window closes', () => {
    const removed: string[] = []
    manager.onRemoved((id) => removed.push(id))
    manager.createInstance('r1')

    const instance = (manager as any).instances.get('r1')
    instance.window._emit('closed')

    expect(removed).toEqual(['r1'])
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('retries toolbar load and recovers', async () => {
    toolbarLoadFailuresRemaining = 1
    manager.createInstance('retry-toolbar')

    await Bun.sleep(1400)

    const instance = (manager as any).instances.get('retry-toolbar')
    const fileAttempts = instance.toolbarView.webContents.loadFile.mock.calls.length
    const toolbarUrlAttempts = instance.toolbarView.webContents.loadURL.mock.calls
      .filter((args: [string]) => args[0]?.includes('browser-toolbar.html')).length
    const totalAttempts = fileAttempts + toolbarUrlAttempts

    expect(totalAttempts).toBe(2)
    expect(instance.toolbarView.webContents.loadURL).not.toHaveBeenCalledWith(expect.stringContaining('data:text/html'))
  })

  it('loads toolbar fallback page after retry exhaustion', async () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('fallback-toolbar')

    await Bun.sleep(3200)

    const instance = (manager as any).instances.get('fallback-toolbar')
    const fileAttempts = instance.toolbarView.webContents.loadFile.mock.calls.length
    const toolbarUrlAttempts = instance.toolbarView.webContents.loadURL.mock.calls
      .filter((args: [string]) => args[0]?.includes('browser-toolbar.html')).length
    const totalAttempts = fileAttempts + toolbarUrlAttempts

    expect(totalAttempts).toBe(5)
    expect(instance.toolbarView.webContents.loadURL).toHaveBeenCalledWith(expect.stringContaining('data:text/html'))
  })

  it('captures and filters console entries', () => {
    manager.createInstance('console-1')
    const instance = (manager as any).instances.get('console-1')

    instance.pageView.webContents._emit('console-message', 2, 'warn message')
    instance.pageView.webContents._emit('console-message', 3, 'error message')

    const allEntries = manager.getConsoleLogs('console-1', { level: 'all', limit: 10 })
    expect(allEntries).toHaveLength(2)

    const warnEntries = manager.getConsoleLogs('console-1', { level: 'warn', limit: 10 })
    expect(warnEntries).toHaveLength(1)
    expect(warnEntries[0].message).toBe('warn message')
  })

  it('applies observer theme signal and skips regular console logging for it', () => {
    manager.createInstance('theme-signal')
    const instance = (manager as any).instances.get('theme-signal')
    instance.themeObserverToken = 'tok-1'

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-1:#123456')

    expect(manager.listInstances().find(i => i.id === 'theme-signal')?.themeColor).toBe('#123456')
    expect(manager.getConsoleLogs('theme-signal', { level: 'all', limit: 10 })).toHaveLength(0)
  })

  it('dedupes repeated observer theme signals', () => {
    manager.createInstance('theme-dedupe')
    const instance = (manager as any).instances.get('theme-dedupe')
    instance.themeObserverToken = 'tok-2'

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-2:#445566')
    const sendCallsAfterFirst = instance.window.webContents.send.mock.calls.length

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-2:#445566')
    const sendCallsAfterSecond = instance.window.webContents.send.mock.calls.length

    expect(sendCallsAfterSecond).toBe(sendCallsAfterFirst)
  })

  it('ignores observer theme signals from stale token', () => {
    manager.createInstance('theme-stale-token')
    const instance = (manager as any).instances.get('theme-stale-token')
    instance.themeObserverToken = 'tok-current'
    instance.themeColor = '#aaaaaa'

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-old:#bbccdd')

    expect(manager.listInstances().find(i => i.id === 'theme-stale-token')?.themeColor).toBe('#aaaaaa')
  })

  it('clears theme on explicit null sentinel signal', () => {
    manager.createInstance('theme-null')
    const instance = (manager as any).instances.get('theme-null')
    instance.themeObserverToken = 'tok-null'

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-null:#223344')
    expect(manager.listInstances().find(i => i.id === 'theme-null')?.themeColor).toBe('#223344')

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-null:__NULL__')
    expect(manager.listInstances().find(i => i.id === 'theme-null')?.themeColor).toBeNull()
  })

  it('replays toolbar state with theme color when window is shown', () => {
    manager.createInstance('theme-show-replay')
    const instance = (manager as any).instances.get('theme-show-replay')

    instance.currentUrl = 'https://example.com'
    instance.title = 'Example'
    instance.canGoBack = true
    instance.canGoForward = false
    instance.themeColor = '#123456'

    const sendsBeforeShow = instance.toolbarView.webContents.send.mock.calls.length
    instance.window._emit('show')

    const sendCallsAfterShow = instance.toolbarView.webContents.send.mock.calls.slice(sendsBeforeShow)
    expect(sendCallsAfterShow).toContainEqual([
      'browser-toolbar:state-update',
      {
        url: 'https://example.com',
        title: 'Example',
        isLoading: false,
        canGoBack: true,
        canGoForward: false,
        themeColor: '#123456',
        language: 'en',
      },
    ])
  })

  it('replays full toolbar state when toolbar renderer finishes loading', () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('toolbar-finish-load-replay')
    const instance = (manager as any).instances.get('toolbar-finish-load-replay')

    instance.currentUrl = 'https://craft.do'
    instance.title = 'Craft'
    instance.isLoading = true
    instance.canGoBack = true
    instance.canGoForward = true
    instance.themeColor = '#654321'

    instance.toolbarView.webContents.getURL = mock(() => 'http://localhost:5173/browser-toolbar.html?instanceId=toolbar-finish-load-replay')

    const sendsBeforeFinishLoad = instance.toolbarView.webContents.send.mock.calls.length
    instance.toolbarView.webContents._emit('did-finish-load')

    const sendCallsAfterFinishLoad = instance.toolbarView.webContents.send.mock.calls.slice(sendsBeforeFinishLoad)
    expect(sendCallsAfterFinishLoad).toContainEqual([
      'browser-toolbar:state-update',
      {
        url: 'https://craft.do',
        title: 'Craft',
        isLoading: true,
        canGoBack: true,
        canGoForward: true,
        themeColor: '#654321',
        language: 'en',
      },
    ])
  })

  it('sends a language change to open toolbars', async () => {
    const i18n = setupI18n()
    manager.registerToolbarIpc()
    manager.createInstance('toolbar-language')
    const { send } = (manager as any).instances.get('toolbar-language').toolbarView.webContents
    send.mockClear()

    try {
      await i18n.changeLanguage('zh-Hans')
      expect(send).toHaveBeenLastCalledWith('browser-toolbar:state-update', expect.objectContaining({ language: 'zh-Hans' }))
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('sends the language to an open blank page, but not to a website', async () => {
    const i18n = setupI18n()
    manager.registerToolbarIpc()
    manager.createInstance('blank-language')
    const page = (manager as any).instances.get('blank-language').pageView.webContents
    const empty = page.loadFile.mock.calls.length
      ? pathToFileURL(page.loadFile.mock.calls[0][0]).href
      : page.loadURL.mock.calls[0][0]
    const { executeJavaScript } = page.mainFrame

    try {
      await page.loadURL(empty)
      page._emit('dom-ready')
      expect(executeJavaScript).toHaveBeenLastCalledWith('window.setAppLanguage?.("en")')
      await i18n.changeLanguage('zh-Hans')
      expect(executeJavaScript).toHaveBeenLastCalledWith('window.setAppLanguage?.("zh-Hans")')

      executeJavaScript.mockClear()
      await page.loadURL('https://example.com/browser-empty-state.html')
      page._emit('dom-ready')
      await i18n.changeLanguage('de')
      expect(executeJavaScript).not.toHaveBeenCalled()

      // Electron throws when the page has crashed. The app must still change its language.
      page.mainFrame = { get url() { throw new Error('Render frame was disposed before WebFrameMain could be accessed') } }
      await i18n.changeLanguage('ja')
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('does not mark toolbar ready for about:blank did-finish-load', () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('toolbar-ignore-about-blank')
    const instance = (manager as any).instances.get('toolbar-ignore-about-blank')

    instance.toolbarView.webContents.getURL = mock(() => 'about:blank')
    instance.toolbarView.webContents._emit('did-finish-load')

    expect(instance.toolbarReady).toBe(false)
  })

  it('marks toolbar ready for fallback data page did-finish-load', () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('toolbar-fallback-ready')
    const instance = (manager as any).instances.get('toolbar-fallback-ready')

    instance.toolbarView.webContents.getURL = mock(() => 'data:text/html;charset=UTF-8,%3Chtml%3E%3C%2Fhtml%3E')
    instance.toolbarView.webContents._emit('did-finish-load')

    expect(instance.toolbarReady).toBe(true)
  })

  it('keeps focus deferred until a valid toolbar document loads', () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('toolbar-focus-guard')
    const instance = (manager as any).instances.get('toolbar-focus-guard')

    manager.focus('toolbar-focus-guard')
    expect(instance.pendingShowOnReady).toBe(true)
    expect(instance.window.show).toHaveBeenCalledTimes(0)

    instance.toolbarView.webContents.getURL = mock(() => 'about:blank')
    instance.toolbarView.webContents._emit('did-finish-load')
    expect(instance.window.show).toHaveBeenCalledTimes(0)

    instance.toolbarView.webContents.getURL = mock(() => 'file:///mock/renderer/browser-toolbar.html')
    instance.toolbarView.webContents._emit('did-finish-load')

    expect(instance.toolbarReady).toBe(true)
    expect(instance.window.show).toHaveBeenCalledTimes(1)
    expect(instance.window.focus).toHaveBeenCalledTimes(1)
  })

  it('runs early theme extraction shortly after navigation', async () => {
    manager.createInstance('theme-early')
    const instance = (manager as any).instances.get('theme-early')
    instance.pageView.webContents.getURL = () => 'https://example.com'
    instance.pageView.webContents.executeJavaScript = mock(async () => '#0f1e2d')

    instance.pageView.webContents._emit('did-navigate', 'https://example.com')

    await Bun.sleep(140)

    expect(manager.listInstances().find(i => i.id === 'theme-early')?.themeColor).toBe('#0f1e2d')
  })

  it('clears pending in-page theme timer on full navigation', async () => {
    manager.createInstance('theme-timer-clear')
    const instance = (manager as any).instances.get('theme-timer-clear')

    instance.pageView.webContents._emit('did-navigate-in-page', 'https://example.com/route-a')
    await Bun.sleep(0)
    expect(instance.inPageThemeTimer).not.toBeNull()

    instance.pageView.webContents._emit('did-navigate', 'https://example.com/full-nav')
    expect(instance.inPageThemeTimer).toBeNull()
  })

  it('throws when screenshot capture returns empty NativeImage', async () => {
    manager.createInstance('screenshot-empty-image')
    const instance = (manager as any).instances.get('screenshot-empty-image')
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
      resize: function() { return this },
      toPNG: () => Buffer.from('ignored'),
      toJPEG: () => Buffer.from('ignored'),
    }))

    await expect(manager.screenshot('screenshot-empty-image')).rejects.toThrow('Failed to capture screenshot: empty image buffer')
  })

  it('throws when screenshot capture returns empty PNG buffer', async () => {
    manager.createInstance('screenshot-empty-png')
    const instance = (manager as any).instances.get('screenshot-empty-png')
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 2400, height: 1800 }),
      resize: function() { return this },
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
    }))

    await expect(manager.screenshot('screenshot-empty-png')).rejects.toThrow('Failed to capture screenshot: empty image buffer')
  })

  it('recovers screenshot via non-disruptive inactive reveal and restores hidden state', async () => {
    manager.createInstance('screenshot-rescue-success')
    const instance = (manager as any).instances.get('screenshot-rescue-success')

    let captureCalls = 0
    instance.pageView.webContents.capturePage = mock(async () => {
      captureCalls += 1
      if (captureCalls <= 3) {
        return {
          isEmpty: () => true,
          getSize: () => ({ width: 0, height: 0 }),
          resize: function() { return this },
          toPNG: () => Buffer.alloc(0),
          toJPEG: () => Buffer.alloc(0),
        }
      }

      const img = {
        isEmpty: () => false,
        getSize: () => ({ width: 2400, height: 1800 }),
        resize: () => img,
        toPNG: () => Buffer.from('rescued-png'),
        toJPEG: (_q: number) => Buffer.from('rescued-jpeg'),
      }
      return img
    })

    const result = await manager.screenshot('screenshot-rescue-success', { includeMetadata: true })

    expect(result.imageBuffer.toString()).toBe('rescued-png')
    expect(instance.window.showInactive).toHaveBeenCalledTimes(1)
    expect(instance.window.focus).not.toHaveBeenCalled()
    expect(instance.window.hide).toHaveBeenCalled()
    expect(result.metadata?.warnings?.some((w: string) => w.includes('temporary inactive reveal'))).toBe(true)
  })

  it('throws when region screenshot capture returns empty NativeImage', async () => {
    manager.createInstance('region-empty-image')
    const instance = (manager as any).instances.get('region-empty-image')
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
      resize: function() { return this },
      toPNG: () => Buffer.from('ignored'),
      toJPEG: () => Buffer.from('ignored'),
    }))

    await expect(manager.screenshotRegion('region-empty-image', { x: 10, y: 20, width: 120, height: 80 })).rejects.toThrow(
      'Failed to capture region screenshot: empty image buffer'
    )
  })

  it('throws when region screenshot capture returns empty PNG buffer', async () => {
    manager.createInstance('region-empty-png')
    const instance = (manager as any).instances.get('region-empty-png')
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 2400, height: 1800 }),
      resize: function() { return this },
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
    }))

    await expect(manager.screenshotRegion('region-empty-png', { x: 10, y: 20, width: 120, height: 80 })).rejects.toThrow(
      'Failed to capture region screenshot: empty image buffer'
    )
  })

  it('captures screenshot region from ref target', async () => {
    manager.createInstance('region-ref')
    const result = await manager.screenshotRegion('region-ref', { ref: '@e1' })

    expect(result.imageBuffer).toBeInstanceOf(Buffer)
    expect(result.metadata?.targetMode).toBe('ref')
  })

  it('captures screenshot region from selector target', async () => {
    manager.createInstance('region-selector')
    const result = await manager.screenshotRegion('region-selector', { selector: 'div.card', padding: 4 })

    expect(result.imageBuffer).toBeInstanceOf(Buffer)
    expect(result.metadata?.targetMode).toBe('selector')
  })

  it('throws for ambiguous screenshot region target modes', async () => {
    manager.createInstance('region-ambiguous')

    await expect(
      manager.screenshotRegion('region-ambiguous', { ref: '@e1', selector: 'div.card' })
    ).rejects.toThrow('Region screenshot target is ambiguous')
  })

  it('throws when selector target cannot be resolved', async () => {
    manager.createInstance('region-selector-missing')
    const instance = (manager as any).instances.get('region-selector-missing')
    instance.cdp.getElementGeometryBySelector = mock(async () => {
      throw new Error('No element found for selector "div.missing"')
    })

    await expect(
      manager.screenshotRegion('region-selector-missing', { selector: 'div.missing' })
    ).rejects.toThrow('No element found for selector "div.missing"')
  })

  it('throws when resolved region is outside viewport', async () => {
    manager.createInstance('region-oob')

    await expect(
      manager.screenshotRegion('region-oob', { x: 5000, y: 5000, width: 100, height: 100 })
    ).rejects.toThrow('Resolved screenshot region is outside the current viewport')
  })

  it('resizes browser window viewport and returns effective applied size', () => {
    manager.createInstance('resize-1')
    const resized = manager.windowResize('resize-1', 1280, 720)

    const instance = (manager as any).instances.get('resize-1')
    expect(instance.window.setContentSize).toHaveBeenCalledWith(1280, 768)
    expect(resized).toEqual({ width: 1280, height: 720 })
  })

  it('returns effective viewport size when min window constraints apply', () => {
    manager.createInstance('resize-min')
    const resized = manager.windowResize('resize-min', 200, 200)

    // BrowserWindow minHeight is 500, toolbar is 48, so effective viewport height is 452.
    expect(resized).toEqual({ width: 700, height: 452 })
  })

  describe('agent control overlay', () => {
    it('setAgentControl activates native overlay on bound instance', async () => {
      manager.createInstance('ac-1')
      manager.bindSession('ac-1', 'sess-1')

      manager.setAgentControl('sess-1', { displayName: 'Navigate Page', intent: 'Loading example.com' })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-1')
      expect(instance.agentControl).toEqual({
        active: true,
        sessionId: 'sess-1',
        displayName: 'Navigate Page',
        intent: 'Loading example.com',
      })
      expect(instance.nativeOverlayView.webContents.executeJavaScript).toHaveBeenCalled()
      expect(instance.nativeOverlayView.webContents.focus).not.toHaveBeenCalled()
      expect(manager.listInstances().find(i => i.id === 'ac-1')?.agentControlActive).toBe(true)
    })

    it('keeps native overlay visible for active session control', async () => {
      manager.createInstance('ac-idle')
      manager.bindSession('ac-idle', 'sess-idle')

      manager.setAgentControl('sess-idle', {
        displayName: 'Browser',
        intent: 'Session controls this window',
      })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-idle')
      expect(instance.nativeOverlayView.setBounds).toHaveBeenCalledWith({ x: 0, y: 48, width: 1200, height: 852 })
      expect(instance.nativeOverlayView.webContents.focus).not.toHaveBeenCalled()
      expect(manager.listInstances().find(i => i.id === 'ac-idle')?.agentControlActive).toBe(true)
    })

    it('emits state change when agent control is set and cleared', () => {
      const stateEvents: any[] = []
      manager.onStateChange((info) => stateEvents.push(info))

      manager.createInstance('ac-state')
      manager.bindSession('ac-state', 'sess-state')

      manager.setAgentControl('sess-state', { displayName: 'Browser Snapshot' })
      manager.clearAgentControl('sess-state')

      const acStateEvents = stateEvents.filter((event) => event.id === 'ac-state')
      expect(acStateEvents.some((event) => event.agentControlActive === true)).toBe(true)
      expect(acStateEvents.some((event) => event.agentControlActive === false)).toBe(true)
    })

    it('reapplies native overlay after did-stop-loading while control is active', async () => {
      manager.createInstance('ac-reapply')
      manager.bindSession('ac-reapply', 'sess-reapply')

      manager.setAgentControl('sess-reapply', { displayName: 'Navigate Page', intent: 'Loading example.com' })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-reapply')
      const callCountAfterSet = instance.nativeOverlayView.webContents.executeJavaScript.mock.calls.length

      instance.pageView.webContents._emit('did-stop-loading')
      await Promise.resolve()

      expect(instance.nativeOverlayView.webContents.executeJavaScript.mock.calls.length).toBeGreaterThan(callCountAfterSet)
    })

    it('reapplies native overlay after hide/show while control is active', async () => {
      manager.createInstance('ac-show-reapply')
      manager.bindSession('ac-show-reapply', 'sess-show-reapply')

      manager.setAgentControl('sess-show-reapply', { displayName: 'Click Button', intent: 'Clicking submit' })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-show-reapply')
      const callCountAfterSet = instance.nativeOverlayView.webContents.executeJavaScript.mock.calls.length

      instance.window._emit('hide')
      instance.window._emit('show')
      await Promise.resolve()

      expect(instance.nativeOverlayView.webContents.executeJavaScript.mock.calls.length).toBeGreaterThan(callCountAfterSet)
    })

    it('setAgentControl uses fallback label when no intent', async () => {
      manager.createInstance('ac-2')
      manager.bindSession('ac-2', 'sess-2')

      manager.setAgentControl('sess-2', { displayName: 'Browser Snapshot' })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-2')
      const calls = instance.nativeOverlayView.webContents.executeJavaScript.mock.calls
      expect(calls.length).toBeGreaterThan(0)
      expect(String(calls[calls.length - 1][0])).toContain('Browser Snapshot')
    })

    it('setAgentControl uses default label when no metadata', async () => {
      manager.createInstance('ac-3')
      manager.bindSession('ac-3', 'sess-3')

      manager.setAgentControl('sess-3', {})
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-3')
      const calls = instance.nativeOverlayView.webContents.executeJavaScript.mock.calls
      expect(calls.length).toBeGreaterThan(0)
      expect(String(calls[calls.length - 1][0])).toContain('Agent is working…')
    })

    it('clearAgentControl dismisses native overlay', () => {
      manager.createInstance('ac-4')
      manager.bindSession('ac-4', 'sess-4')

      manager.setAgentControl('sess-4', { displayName: 'Click Button', intent: 'Clicking submit' })
      manager.clearAgentControl('sess-4')

      const instance = (manager as any).instances.get('ac-4')
      expect(instance.agentControl).toBeNull()
      expect(instance.nativeOverlayView.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 0, height: 0 })
    })

    it('clearAgentControl is a no-op when not active', () => {
      manager.createInstance('ac-5')
      manager.bindSession('ac-5', 'sess-5')

      manager.clearAgentControl('sess-5')

      const instance = (manager as any).instances.get('ac-5')
      expect(instance.nativeOverlayView.webContents.executeJavaScript).not.toHaveBeenCalled()
    })

    it('clearVisualsForSession resets agent control state', async () => {
      manager.createInstance('ac-6')
      manager.bindSession('ac-6', 'sess-6')

      manager.setAgentControl('sess-6', { displayName: 'Fill Input', intent: 'Typing email' })
      await manager.clearVisualsForSession('sess-6')

      const instance = (manager as any).instances.get('ac-6')
      expect(instance.agentControl).toBeNull()
      expect(instance.nativeOverlayView.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 0, height: 0 })
    })

    it('keeps human takeover active when the agent turn finishes', async () => {
      const { attach, sync } = setupSidebar()
      attach(31)
      await sync(31, true, 'sess-takeover')
      await manager.setHumanTakeover('sess-takeover', true)
      await manager.clearVisualsForSession('sess-takeover')
      expect(manager.isHumanTakeoverActive('sess-takeover')).toBe(true)
      await manager.setHumanTakeover('sess-takeover', false)
      expect(manager.isHumanTakeoverActive('sess-takeover')).toBe(false)
    })

    it('setAgentControl ignores unbound sessions', () => {
      manager.createInstance('ac-7')

      manager.setAgentControl('nonexistent-session', { displayName: 'Test' })

      const instance = (manager as any).instances.get('ac-7')
      expect(instance.agentControl).toBeNull()
      expect(instance.nativeOverlayView.webContents.executeJavaScript).not.toHaveBeenCalled()
    })

    it('navigate does not trigger overlay by itself', async () => {
      manager.createInstance('ac-8')
      manager.bindSession('ac-8', 'sess-8')

      await manager.navigate('ac-8', 'https://example.com')

      const instance = (manager as any).instances.get('ac-8')
      expect(instance.agentControl).toBeNull()
      expect(instance.nativeOverlayView.webContents.executeJavaScript).not.toHaveBeenCalled()
    })
  })

  it('clears takeover through the handler when the owned webpage is destroyed', async () => {
    const { attach, sync } = setupSidebar()
    attach(32)
    await sync(32, true, 'sess-close-takeover')
    const changes: Array<{ sessionId: string; active: boolean; options?: { resume?: boolean } }> = []
    manager.setHumanTakeoverHandler((sessionId, active, options) => {
      changes.push({ sessionId, active, options })
    })
    await manager.setHumanTakeover('sess-close-takeover', true)
    manager.destroyInstance('sidebar-32')
    expect(changes).toEqual([
      { sessionId: 'sess-close-takeover', active: true, options: undefined },
      { sessionId: 'sess-close-takeover', active: false, options: { resume: false } },
    ])
    expect(manager.isHumanTakeoverActive('sess-close-takeover')).toBe(false)
    attach(33)
    await sync(33, true, 'sess-close-takeover')
    await manager.setHumanTakeover('sess-close-takeover', true)
    expect(manager.isHumanTakeoverActive('sess-close-takeover')).toBe(true)
    expect(changes.filter(change => change.active)).toHaveLength(2)
  })

  describe('separate window AI switched to', () => {
    it('comes before the sidebar page and never requests one, until the turn lets go of it', async () => {
      const states: Array<{ id: string }> = []
      manager.onStateChange(info => states.push(info))
      manager.createInstance('own-window')
      manager.bindSession('own-window', 'sess-own')
      manager.setAgentControl('sess-own', {})
      expect(manager.getOrCreateForSession('sess-own')).toBe('own-window')
      expect(await manager.waitForSessionInstance('sess-own')).toBe('own-window')
      expect(states.every(state => state.id === 'own-window')).toBe(true)

      const { attach, sync } = setupSidebar()
      attach(81)
      await sync(81, true, 'sess-own')
      expect(await manager.waitForSessionInstance('sess-own')).toBe('own-window')
      manager.unbindAllForSession('sess-own')
      expect(await manager.waitForSessionInstance('sess-own')).toBe('sidebar-81')
    })

    it('is given back by the end of the turn, because it has no button for that', async () => {
      manager.createInstance('own-window')
      manager.bindSession('own-window', 'sess-own')
      await manager.setHumanTakeover('sess-own', true, { awaitingUser: true })
      expect(manager.isHumanTakeoverActive('sess-own')).toBe(true)
      manager.unbindAllForSession('sess-own')
      expect(manager.isHumanTakeoverActive('sess-own')).toBe(false)
    })
  })

  describe('separate window closed while AI uses it', () => {
    const sessionId = 'sess-closed'
    const target = (opening = false) => manager.waitForSessionInstance(sessionId, { opening, timeoutMs: 20 })
    const pages: string[] = []

    beforeEach(() => {
      pages.length = 0
      manager.onStateChange(info => pages.push(info.id))
      manager.createInstance('own-window')
      manager.bindSession('own-window', sessionId)
    })
    const closeAsUser = () => {
      (manager.getInstance('own-window')!.window as any)._emit('closed')
      pages.length = 0
    }
    /** What a turn does before each command that acts on a page. */
    const startCommand = () => {
      manager.getOrCreateForSession(sessionId)
      manager.setAgentControl(sessionId, {})
    }

    it('tells every command so and opens no other page', async () => {
      closeAsUser()
      for (let i = 0; i < 3; i++) {
        startCommand()
        await expect(target()).rejects.toThrow('closed by the user')
      }
      expect(pages).toEqual([])
    })

    it('does not leave an overlay for a sidebar the user opens after a rejected command', async () => {
      closeAsUser()
      startCommand()
      await expect(target()).rejects.toThrow('closed by the user')
      expect((manager as any).pendingAgentControls.get(sessionId)).toBeUndefined()

      const { attach, sync } = setupSidebar()
      attach(81)
      await sync(81, true, sessionId)
      expect(manager.getInstance('sidebar-81')!.agentControl).toBeNull()
    })

    it('drops an unapplied overlay when the turn is stopped', () => {
      manager.unbindAllForSession(sessionId)
      manager.destroyInstance('own-window')
      manager.setAgentControl(sessionId, {})
      expect((manager as any).pendingAgentControls.get(sessionId)).toBeDefined()
      manager.markAgentControlStopping(sessionId)
      expect((manager as any).pendingAgentControls.get(sessionId)).toBeUndefined()
    })

    it('drops an unapplied overlay when the turn ends', async () => {
      manager.unbindAllForSession(sessionId)
      manager.destroyInstance('own-window')
      manager.setAgentControl(sessionId, {})
      expect((manager as any).pendingAgentControls.get(sessionId)).toBeDefined()
      await manager.clearVisualsForSession(sessionId)
      expect((manager as any).pendingAgentControls.get(sessionId)).toBeUndefined()
    })

    it('drops an unapplied overlay when the user takes over', async () => {
      manager.unbindAllForSession(sessionId)
      manager.destroyInstance('own-window')
      manager.setAgentControl(sessionId, {})
      expect((manager as any).pendingAgentControls.get(sessionId)).toBeDefined()
      await manager.setHumanTakeover(sessionId, true)
      expect((manager as any).pendingAgentControls.get(sessionId)).toBeUndefined()
    })

    it('drops an unapplied overlay when control is released', () => {
      manager.unbindAllForSession(sessionId)
      manager.destroyInstance('own-window')
      manager.setAgentControl(sessionId, {})
      expect((manager as any).pendingAgentControls.get(sessionId)).toBeDefined()
      manager.clearAgentControl(sessionId)
      expect((manager as any).pendingAgentControls.get(sessionId)).toBeUndefined()
    })

    it('does not move on to a sidebar page the user has open', async () => {
      const { attach, sync } = setupSidebar()
      attach(82)
      await sync(82, true, sessionId)
      closeAsUser()
      startCommand()
      await expect(target()).rejects.toThrow('closed by the user')
      expect(manager.getInstance('sidebar-82')!.agentControl).toBeNull()
      expect(await target(true)).toBe('sidebar-82')
      expect(await target()).toBe('sidebar-82')
    })

    it('opens the sidebar page only once AI knows', async () => {
      closeAsUser()
      await expect(target(true)).rejects.toThrow('closed by the user')
      expect(pages).toEqual([])
      const opened = target(true)
      expect(pages).toEqual([`sidebar-pending-${sessionId}`])
      const { attach, sync } = setupSidebar()
      attach(83)
      await sync(83, true, sessionId)
      expect(await opened).toBe('sidebar-83')
    })

    it('applies the first control overlay when AI opens the sidebar after the close notice', async () => {
      closeAsUser()
      await expect(target()).rejects.toThrow('closed by the user')
      const opening = target(true)
      manager.getOrCreateForSession(sessionId)
      manager.setAgentControl(sessionId, { displayName: 'Navigate', intent: 'Opening a page' })
      expect((manager as any).pendingAgentControls.get(sessionId)).toMatchObject({ active: true, sessionId })

      const { attach, sync } = setupSidebar()
      attach(84)
      await sync(84, true, sessionId)

      expect(await opening).toBe('sidebar-84')
      expect(manager.getInstance('sidebar-84')?.agentControl).toMatchObject({
        active: true,
        sessionId,
        displayName: 'Navigate',
        intent: 'Opening a page',
      })
    })

    it('is over when AI focuses another window or the turn ends', async () => {
      closeAsUser()
      await expect(target()).rejects.toThrow('closed by the user')
      manager.unbindAllForSession(sessionId)
      manager.createInstance('other-window')
      manager.bindSession('other-window', sessionId)
      expect(await target()).toBe('other-window')
      manager.unbindAllForSession(sessionId)
      startCommand()
      expect(pages).toContain(`sidebar-pending-${sessionId}`)
    })

    it('does not count windows AI has let go of, or a deleted session', async () => {
      manager.unbindSession('own-window')
      manager.destroyInstance('own-window')
      startCommand()
      expect(pages).toContain(`sidebar-pending-${sessionId}`)

      manager.createInstance('own-window')
      manager.bindSession('own-window', sessionId)
      manager.destroyForSession(sessionId)
      pages.length = 0
      startCommand()
      expect(pages).toContain(`sidebar-pending-${sessionId}`)
    })
  })

  it('keeps an address opened while the empty page of a new window was still loading', async () => {
    for (const [errno, blank] of [[-3, false], [-6, true]] as const) {
      const load = spyOn(manager as any, 'loadEmptyStatePage').mockRejectedValue(Object.assign(new Error('empty page'), { errno }))
      const id = manager.createInstance()
      await Bun.sleep(0)
      load.mockRestore()
      const { loadURL } = manager.getInstance(id)!.pageView.webContents as any
      expect(loadURL.mock.calls.some((call: unknown[]) => call[0] === 'about:blank')).toBe(blank)
    }
  })

  describe('navigate while another page is loading', () => {
    async function overlap() {
      const id = manager.createInstance(undefined, { skipEmptyState: true })
      const page = manager.getInstance(id)!.pageView.webContents as any
      page.isLoading.mockReturnValue(true)
      page._emit('did-frame-navigate', 'https://old.test/', 200, 'OK', true, 1, 1)
      let settled = false
      const navigated = manager.navigate(id, 'https://new.test/').finally(() => { settled = true })
      navigated.catch(() => {})
      await Bun.sleep(0)
      page._emit('did-start-navigation', 'https://new.test/', false, true)
      page._emit('did-frame-finish-load', true, 1, 1)
      await Bun.sleep(5)
      return { page, navigated, settled: () => settled }
    }

    it('waits for the new address, not for the page that was still loading', async () => {
      const { page, navigated, settled } = await overlap()
      expect(settled()).toBe(false)
      page._emit('did-frame-navigate', 'https://new.test/', 200, 'OK', true, 1, 2)
      page._emit('did-frame-finish-load', true, 1, 2)
      await navigated
      expect(settled()).toBe(true)
    })

    it('still gives up after 30 seconds', async () => {
      const real = globalThis.setTimeout
      const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => real(fn, ms === 30_000 ? 20 : ms)) as typeof setTimeout)
      try {
        const { navigated } = await overlap()
        await expect(navigated).rejects.toThrow('timed out after 30s')
      } finally {
        timers.mockRestore()
      }
    })
  })

  describe('Stop during a browser step', () => {
    async function controlled() {
      const sidebar = setupSidebar()
      const page = sidebar.attach(91)
      await sidebar.sync(91, true, 'sess-stop')
      manager.setAgentControl('sess-stop', { displayName: 'Browser' })
      const events = () => sidebar.host.webContents.send.mock.calls
        .map((call: unknown[]) => call[2] as { type: string; active?: boolean; stopping?: boolean }).filter(event => event.type === 'control')
      return { page, events, stop: new AbortController() }
    }

    it('ends waits, downloads and click navigation at once', async () => {
      const { stop } = await controlled()
      const steps = [
        manager.waitFor('sidebar-91', { kind: 'url', value: 'never', timeoutMs: 20_000 }, stop.signal),
        manager.getDownloads('sidebar-91', { action: 'wait', timeoutMs: 20_000 }, stop.signal),
        manager.clickElement('sidebar-91', '@e1', { waitFor: 'navigation', timeoutMs: 20_000 }, stop.signal),
      ]
      const ended = Promise.allSettled(steps)
      await Bun.sleep(20)
      const stoppedAt = Date.now()
      stop.abort()
      expect((await ended).map(step => step.status === 'rejected' && step.reason.name)).toEqual(Array(3).fill('AbortError'))
      expect(Date.now() - stoppedAt).toBeLessThan(1_000)
    })

    it('stops the load it started, and starts none afterwards', async () => {
      const { page, stop } = await controlled()
      const load = Promise.withResolvers<void>()
      page.loadURL.mockImplementationOnce(() => load.promise)
      page.stop.mockImplementationOnce(() => load.reject(new Error('stopped')))
      const step = manager.navigate('sidebar-91', 'https://example.com', stop.signal)
      await Bun.sleep(0)
      stop.abort()
      await expect(step).rejects.toThrow('stopped')
      await expect(manager.navigate('sidebar-91', 'https://example.com', stop.signal)).rejects.toThrow('aborted')
      expect(page.loadURL).toHaveBeenCalledTimes(1)
    })

    it('says that it is stopping, releases scripts held back by loading, and unlocks once the turn ends', async () => {
      const { page, events } = await controlled()
      page.isLoadingMainFrame.mockReturnValueOnce(true)
      manager.markAgentControlStopping('sess-stop')
      expect(page.stop).toHaveBeenCalledTimes(1)
      expect(manager.listInstances()[0]).toMatchObject({ agentControlActive: true, agentControlStopping: true })
      await manager.clearVisualsForSession('sess-stop')
      expect(events()).toEqual([
        { type: 'control', active: true },
        { type: 'control', active: true, stopping: true },
        { type: 'control', active: false },
      ])
    })

    it('leaves a page alone that the user has taken over or that has finished loading', async () => {
      const { page, events } = await controlled()
      manager.markAgentControlStopping('sess-stop')
      await manager.setHumanTakeover('sess-stop', true)
      page.isLoadingMainFrame.mockReturnValue(true)
      const sent = events().length
      manager.markAgentControlStopping('sess-stop')
      expect(page.stop).not.toHaveBeenCalled()
      expect(events()).toHaveLength(sent)
    })

    it('says so in a separate window too', async () => {
      manager.createInstance('stop-window')
      manager.bindSession('stop-window', 'sess-stop-window')
      await Promise.resolve()
      manager.setAgentControl('sess-stop-window', { displayName: 'Browser' })
      manager.markAgentControlStopping('sess-stop-window')
      const overlay = (manager as any).instances.get('stop-window').nativeOverlayView.webContents
      expect(String(overlay.executeJavaScript.mock.calls.at(-1)[0])).toContain('Stopping')
    })
  })

  describe('return waiting for the interrupted command', () => {
    async function returnWhileBusy(sessionId: string) {
      const sidebar = setupSidebar()
      const changes: Array<{ active: boolean; options?: { resume?: boolean } }> = []
      manager.setHumanTakeoverHandler((_sessionId, active, options) => {
        changes.push({ active, options })
        if (!active && options?.resume !== false) manager.setTakeoverReturnPending(sessionId, true)
      })
      sidebar.attach(41)
      sidebar.attach(42)
      await sidebar.sync(41, true, sessionId)
      await sidebar.sync(42, false, sessionId)
      await manager.setHumanTakeover(sessionId, true)
      await manager.setHumanTakeover(sessionId, false)
      changes.length = 0
      const pendingEvents = () => sidebar.host.webContents.send.mock.calls
        .filter((call: unknown[]) => (call[2] as { type?: string })?.type === 'return-pending')
        .map((call: unknown[]) => [call[1], (call[2] as { active: boolean }).active])
      // Every mounted tab syncs in tab order, so the newly selected one may report first or last.
      const switchTo = async (id: number) => {
        for (const tab of [41, 42]) await sidebar.sync(tab, tab === id, sessionId)
      }
      return { changes, pendingEvents, switchTo, sync: sidebar.sync }
    }

    it('shows the wait only on the page the AI will continue on', async () => {
      const { pendingEvents } = await returnWhileBusy('sess-wait')
      expect(pendingEvents()).toEqual([[41, true]])
      manager.setTakeoverReturnPending('sess-wait', false)
      expect(pendingEvents()).toEqual([[41, true], [41, false]])
    })

    it('withdraws the return when that page closes, but not when another tab closes', async () => {
      const { changes } = await returnWhileBusy('sess-wait-close')
      manager.destroyInstance('sidebar-42')
      expect(changes).toEqual([])
      manager.destroyInstance('sidebar-41')
      expect(changes).toEqual([{ active: false, options: { resume: false } }])
    })

    it('follows a tab switch, and withdraws the return when the newly selected page closes', async () => {
      const { changes, pendingEvents, switchTo, sync } = await returnWhileBusy('sess-wait-switch')
      await switchTo(42)
      expect(await manager.waitForSessionInstance('sess-wait-switch')).toBe('sidebar-42')
      expect(pendingEvents()).toEqual([[41, true], [41, false], [42, true]])
      // Closing a tab selects its neighbour, which can report before the closed page is destroyed.
      await sync(41, true, 'sess-wait-switch')
      manager.destroyInstance('sidebar-42')
      expect(changes).toEqual([{ active: false, options: { resume: false } }])
    })

    it('keeps the return when the page the user switched away from closes', async () => {
      const { changes, pendingEvents, switchTo } = await returnWhileBusy('sess-wait-background')
      await switchTo(42)
      await switchTo(41)
      await switchTo(42)
      manager.destroyInstance('sidebar-41')
      expect(changes).toEqual([])
      expect(pendingEvents().at(-1)).toEqual([42, true])
      expect(await manager.waitForSessionInstance('sess-wait-background')).toBe('sidebar-42')
    })

    it('also withdraws a return made after the turn has stopped and unbound the page', async () => {
      const { changes } = await returnWhileBusy('sess-wait-unbound')
      manager.setTakeoverReturnPending('sess-wait-unbound', false)
      manager.unbindAllForSession('sess-wait-unbound')
      manager.setTakeoverReturnPending('sess-wait-unbound', true)
      manager.destroyInstance('sidebar-41')
      expect(changes).toEqual([{ active: false, options: { resume: false } }])
    })

    it('ends the wait when the user takes over again', async () => {
      const { pendingEvents } = await returnWhileBusy('sess-wait-again')
      await manager.setHumanTakeover('sess-wait-again', true)
      expect(pendingEvents()).toEqual([[41, true], [41, false]])
      expect(manager.isHumanTakeoverActive('sess-wait-again')).toBe(true)
    })
  })

  describe('failed interaction tracking', () => {
    it('clickElement records failed lastAction on error', async () => {
      manager.createInstance('fail-click')
      const instance = (manager as any).instances.get('fail-click')
      instance.cdp.clickElement = mock(async () => { throw new Error('click failed') })

      await expect(manager.clickElement('fail-click', '@e1')).rejects.toThrow('click failed')

      expect(instance.lastAction).toMatchObject({
        tool: 'browser_click',
        ref: '@e1',
        status: 'failed',
      })
    })

    it('fillElement records failed lastAction on error', async () => {
      manager.createInstance('fail-fill')
      const instance = (manager as any).instances.get('fail-fill')
      instance.cdp.fillElement = mock(async () => { throw new Error('fill failed') })

      await expect(manager.fillElement('fail-fill', '@e2', 'hello')).rejects.toThrow('fill failed')

      expect(instance.lastAction).toMatchObject({
        tool: 'browser_fill',
        ref: '@e2',
        status: 'failed',
      })
    })

    it('selectOption records failed lastAction on error', async () => {
      manager.createInstance('fail-select')
      const instance = (manager as any).instances.get('fail-select')
      instance.cdp.selectOption = mock(async () => { throw new Error('select failed') })

      await expect(manager.selectOption('fail-select', '@e3', 'opt-1')).rejects.toThrow('select failed')

      expect(instance.lastAction).toMatchObject({
        tool: 'browser_select',
        ref: '@e3',
        status: 'failed',
      })
    })
  })
})
