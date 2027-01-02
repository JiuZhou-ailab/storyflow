import { describe, expect, it, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { WINDOW_STARTUP_SOURCE_PARAM } from '../../../../shared/routes'
import type { SessionCreationSource } from '../../../../shared/types'

const app = readFileSync(new URL('../../../App.tsx', import.meta.url), 'utf8')
const rail = readFileSync(new URL('../ActivityRail.tsx', import.meta.url), 'utf8')
const rows = readFileSync(new URL('../ActivityRailRows.tsx', import.meta.url), 'utf8')
const shell = readFileSync(new URL('../AppShell.tsx', import.meta.url), 'utf8')

// Execute the actual callbacks without mounting the desktop's native providers.
function callback(source: string, name: string, context: Record<string, unknown>): (...args: any[]) => Promise<any> {
  const file = ts.createSourceFile('test.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let expression = ''
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === name && node.initializer) {
      expression = (ts.isCallExpression(node.initializer) ? node.initializer.arguments[0]! : node.initializer).getText(file)
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) expression = node.getText(file).replace('export ', '')
    ts.forEachChild(node, visit)
  }
  visit(file)
  if (!expression) throw new Error(`Missing callback: ${name}`)
  const js = ts.transpileModule(`const result = ${expression}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function(...Object.keys(context), `${js}; return result`)(...Object.values(context))
}
function deferred<T = any>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
function cell<T>(initial: T) {
  let value = initial
  return { get: () => value, set: (next: T | ((previous: T) => T)) => { value = typeof next === 'function' ? (next as (previous: T) => T)(value) : next } }
}
function activation(api: Record<string, unknown> = {}) {
  const runtime = cell<any>(null), error = cell<any>(null), opening = cell<any>(null), state = cell('project-hub')
  const load = mock(async (_workspaceId: string, _generation: number) => [])
  const switched = mock(async (_id: string) => {})
  const context = {
    window: { electronAPI: { resolveRuntimeWorkspace: async (id: string) => ({ id }), switchWorkspace: switched, ...api } },
    workspaceActivationRequestRef: { current: 0 },
    workspaceSelectionGenerationRef: { current: 0 }, workspaceOpenTargetRef: { current: null as { id: string; route?: string } | null },
    workspaceSwitchInFlightRef: { current: null as string | null }, lastLoadedSessionsWorkspaceRef: { current: null },
    loadSessionsInFlightRef: { current: null as symbol | null },
    hydrationSourceRef: { current: undefined as SessionCreationSource | undefined },
    pendingCreatedWorkspaceRef: { current: null },
    setOpeningWorkspace: opening.set, setWorkspaceOpenError: error.set, setStartupError() {},
    requestDocumentLeave: async () => true, withTimeout: (promise: Promise<any>) => promise,
    WORKSPACE_SWITCH_RPC_TIMEOUT_MS: 5000, FREE_CONVERSATION_WORKSPACE_ID: 'free', windowWorkspaceId: null,
    setRuntimeWorkspace: runtime.set, setWindowWorkspaceId() {}, setActiveProjectId() {}, setPendingReadyRoute() {},
    setAppState: state.set, setSessionsLoaded() {}, setSessionLoadError() {}, setSession() {},
    setPendingPermissions() {}, setPendingCredentials() {}, setPendingUserQuestions() {}, setSessionOptions() {},
    store: { set() {} }, sourcesAtom: '', skillsAtom: '', sessionMetadataReadyAtom: '', sessionMetaMapAtom: '', sessionIdsAtom: '',
    loadSessionsFromServer: load, formatSessionLoadFailure: String, console: { error() {} },
  }
  return { activate: callback(app, 'activateRuntimeWorkspace', context), context, runtime, error, opening, state, load, switched }
}

describe('project activation recovery', () => {
  it('finishes the original session load after cancelling a switch', async () => {
    const sessions = deferred<any[]>(), leave = deferred<boolean>(), h = activation()
    const loaded = cell(false), hydrated = cell<any[]>([]), startupError = cell<string | null>('previous startup error')
    const context = {
      ...h.context,
      requestDocumentLeave: mock().mockResolvedValueOnce(true).mockImplementation(() => leave.promise),
      setSessionsLoaded: loaded.set, setStartupError: startupError.set,
    }
    const load = callback(app, 'loadSessionsFromServer', {
      ...context,
      window: { location: { href: 'https://renderer.test/' }, electronAPI: { getSessions: () => sessions.promise } },
      WINDOW_STARTUP_SOURCE_PARAM,
      store: { get: () => new Map(), set() {} }, sessionOptionsAtom: '', SESSION_RPC_TIMEOUT_MS: 5000,
      shouldAutoCreateBaseSession: () => false, initializeSessions: hydrated.set,
      initializeSessionOptionsMap: () => new Map(), initialSessionId: null,
    })
    const activate = callback(app, 'activateRuntimeWorkspace', { ...context, loadSessionsFromServer: load })
    const a = activate('a'); await tick()
    h.error.set('previous open error'); startupError.set('previous startup error')
    const b = activate('b'); await tick()
    leave.resolve(false); await b
    sessions.resolve([{ id: 'a-session', permissionModeVersion: 1 }]); await a
    expect(loaded.get()).toBe(true)
    expect(hydrated.get()).toEqual([{ id: 'a-session', permissionModeVersion: 1 }])
    expect(h.context.workspaceSelectionGenerationRef.current).toBe(1)
    expect(h.context.workspaceOpenTargetRef.current).toEqual({ id: 'a', route: undefined })
    expect(h.error.get()).toBe('previous open error')
    expect(startupError.get()).toBe('previous startup error')
    expect(h.opening.get()).toBeNull()
    expect(h.context.workspaceSwitchInFlightRef.current).toBeNull()
    expect(h.switched.mock.calls).toEqual([['a']])
  })
  it('keeps the active loading target and errors while leave confirmation is pending or cancelled', async () => {
    const first = deferred(), leave = deferred<boolean>(), h = activation({ switchWorkspace: () => first.promise })
    const requestLeave = mock().mockResolvedValueOnce(true).mockImplementation(() => leave.promise)
    const activate = callback(app, 'activateRuntimeWorkspace', { ...h.context, requestDocumentLeave: requestLeave })
    const a = activate('a'); await tick()
    h.error.set('existing error')
    const b = activate('b'); await tick()
    expect(h.opening.get().id).toBe('a')
    expect(h.error.get()).toBe('existing error')
    leave.resolve(false); await b
    expect(h.opening.get().id).toBe('a')
    expect(h.context.workspaceSwitchInFlightRef.current).toBe('a')
    expect(h.error.get()).toBe('existing error')
    first.resolve(undefined); await a
    expect(h.load.mock.calls.map(call => call[0])).toEqual(['a'])
    expect(h.opening.get()).toBeNull()
  })

  it('ignores an older leave confirmation that resolves after a newer selection', async () => {
    const leave = deferred<boolean>(), h = activation()
    const requestLeave = mock().mockImplementationOnce(() => leave.promise).mockResolvedValue(true)
    const activate = callback(app, 'activateRuntimeWorkspace', { ...h.context, requestDocumentLeave: requestLeave })
    const a = activate('a')
    await activate('b')
    leave.resolve(true); await a
    expect(h.runtime.get().id).toBe('b')
    expect(h.context.workspaceSelectionGenerationRef.current).toBe(1)
    expect(h.switched.mock.calls).toEqual([['b']])
  })
  it('contains leave failures without marking the active load complete or clearing its target', async () => {
    const first = deferred(), h = activation({ switchWorkspace: () => first.promise })
    const loaded = cell(false)
    const requestLeave = mock().mockResolvedValueOnce(true).mockRejectedValue(new Error('leave failed'))
    const activate = callback(app, 'activateRuntimeWorkspace', {
      ...h.context, requestDocumentLeave: requestLeave, setSessionsLoaded: loaded.set,
    })
    const a = activate('a'); await tick()
    await activate('b')
    expect(h.error.get()).toContain('leave failed')
    expect(loaded.get()).toBe(false)
    expect(h.opening.get().id).toBe('a')
    expect(h.context.workspaceSwitchInFlightRef.current).toBe('a')
    expect(h.context.workspaceSelectionGenerationRef.current).toBe(1)
    first.resolve(undefined); await a
    expect(h.load.mock.calls.map(call => call[0])).toEqual(['a'])
  })
  it('discards an older resolution even when it finishes last', async () => {
    const first = deferred(), second = deferred()
    const h = activation({ resolveRuntimeWorkspace: (id: string) => id === 'a' ? first.promise : second.promise })
    const a = h.activate('a'); await tick()
    const b = h.activate('b'); await tick()
    second.resolve({ id: 'b' }); await b
    first.resolve({ id: 'a' }); await a
    expect(h.runtime.get().id).toBe('b')
    expect(h.switched.mock.calls).toEqual([['b']])
  })
  it('checks generation after the leave prompt', async () => {
    const leave = deferred<boolean>(), h = activation()
    h.context.requestDocumentLeave = () => leave.promise
    const activate = callback(app, 'activateRuntimeWorkspace', h.context)
    const a = activate('a'), b = activate('b')
    leave.resolve(true); await Promise.all([a, b])
    expect(h.switched.mock.calls).toEqual([['b']])
  })
  it('does not hydrate an obsolete switch completion', async () => {
    const first = deferred(), h = activation({ switchWorkspace: (id: string) => id === 'a' ? first.promise : Promise.resolve() })
    const a = h.activate('a'); await tick()
    await h.activate('b')
    first.resolve(undefined); await a
    expect(h.load.mock.calls.map(call => call[0])).toEqual(['b'])
  })
  it('catches resolution failure and retries the same target', async () => {
    const resolve = mock().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ id: 'a' })
    const h = activation({ resolveRuntimeWorkspace: resolve })
    await h.activate('a')
    expect(h.error.get()).toContain('offline')
    expect(h.opening.get()).toBeNull()
    await h.activate('a')
    expect(h.error.get()).toBeNull()
    expect(h.state.get()).toBe('ready')
    expect(h.switched).toHaveBeenCalledTimes(1)
  })

  it('keeps the external creation source until session hydration succeeds', async () => {
    const h = activation()
    h.context.hydrationSourceRef.current = 'external'
    const url = new URL('https://renderer.test/')
    url.searchParams.set(WINDOW_STARTUP_SOURCE_PARAM, 'external')
    const replaceState = mock()
    const historyState = { seq: 1 }
    const getSessions = mock().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([])
    const createSessionOnServer = mock(async () => ({ id: 'base', permissionModeVersion: 1 }))
    const load = callback(app, 'loadSessionsFromServer', {
      ...h.context,
      window: { location: { href: url.href }, electronAPI: { getSessions, getTransportConnectionState: async () => null } },
      history: { state: historyState, replaceState }, WINDOW_STARTUP_SOURCE_PARAM,
      store: { get: () => new Map(), set() {} }, sessionOptionsAtom: '', SESSION_RPC_TIMEOUT_MS: 5000,
      shouldAutoCreateBaseSession: () => true, initializeSessions() {}, createSessionOnServer,
      initializeSessionOptionsMap: () => new Map(), initialSessionId: null,
      shouldTreatSessionLoadFailureAsTransportFallback: () => false,
    })
    await load('a')
    expect(h.context.hydrationSourceRef.current).toBe('external')
    expect(replaceState).not.toHaveBeenCalled()
    await load('a')
    expect(createSessionOnServer).toHaveBeenCalledWith('a', { creationSource: 'external' })
    expect(h.context.hydrationSourceRef.current).toBeUndefined()
    expect(replaceState).toHaveBeenCalledWith(historyState, '', new URL('https://renderer.test/'))
  })
  it('keeps sessionMetadataReadyAtom false when getSessions fails so slow init can auto-refresh without blanking the sidebar', async () => {
    const h = activation()
    const error = cell<string | null>(null)
    const metadataReady = cell(false)
    const hydrated = cell<any[]>([])
    const getSessions = mock()
      .mockRejectedValueOnce(new Error('getSessions timed out after 15000ms'))
      .mockResolvedValueOnce([{ id: 'history-1', permissionModeVersion: 1 }])
    const load = callback(app, 'loadSessionsFromServer', {
      ...h.context,
      setSessionLoadError: error.set,
      window: {
        location: { href: 'https://renderer.test/' },
        electronAPI: { getSessions, getTransportConnectionState: async () => null },
      },
      history: { state: null, replaceState() {} },
      WINDOW_STARTUP_SOURCE_PARAM,
      store: {
        get: () => new Map(),
        set: (atom: unknown, value: unknown) => {
          if (atom === 'sessionMetadataReadyAtom') metadataReady.set(Boolean(value))
        },
      },
      sessionMetadataReadyAtom: 'sessionMetadataReadyAtom',
      sessionOptionsAtom: '',
      SESSION_RPC_TIMEOUT_MS: 5000,
      shouldAutoCreateBaseSession: () => false,
      initializeSessions: hydrated.set,
      initializeSessionOptionsMap: () => new Map(),
      initialSessionId: null,
      shouldTreatSessionLoadFailureAsTransportFallback: () => false,
    })

    await load('a')
    expect(error.get()).toContain('timed out')
    expect(metadataReady.get()).toBe(false)
    expect(h.context.loadSessionsInFlightRef.current).toBeNull()

    await load('a')
    expect(error.get()).toBeNull()
    expect(metadataReady.get()).toBe(true)
    expect(hydrated.get()).toEqual([{ id: 'history-1', permissionModeVersion: 1 }])
  })
  it('clears loadSessionsInFlightRef when superseded without a replacement load, without clobbering a newer in-flight load', async () => {
    const first = deferred<any[]>()
    const second = deferred<any[]>()
    let call = 0
    const h = activation()
    const load = callback(app, 'loadSessionsFromServer', {
      ...h.context,
      window: {
        location: { href: 'https://renderer.test/' },
        electronAPI: {
          getSessions: () => (++call === 1 ? first.promise : second.promise),
          getTransportConnectionState: async () => null,
        },
      },
      history: { state: null, replaceState() {} },
      WINDOW_STARTUP_SOURCE_PARAM,
      store: { get: () => new Map(), set() {} },
      sessionMetadataReadyAtom: 'ready',
      sessionOptionsAtom: '',
      SESSION_RPC_TIMEOUT_MS: 5000,
      shouldAutoCreateBaseSession: () => false,
      initializeSessions() {},
      initializeSessionOptionsMap: () => new Map(),
      initialSessionId: null,
      shouldTreatSessionLoadFailureAsTransportFallback: () => false,
    })

    // Case 1: load #1 is superseded by a workspace-selection generation bump whose activation fails before starting load #2.
    h.context.workspaceSelectionGenerationRef.current = 1
    const load1 = load('a', 1)
    expect(h.context.loadSessionsInFlightRef.current).not.toBeNull()
    h.context.workspaceSelectionGenerationRef.current = 2
    first.resolve([])
    await load1
    expect(h.context.loadSessionsInFlightRef.current).toBeNull()

    // Case 2: load #1 settles after load #2 has already started — load #2's token must stay intact.
    const lateFirst = deferred<any[]>()
    call = 0
    const loadOverlap = callback(app, 'loadSessionsFromServer', {
      ...h.context,
      window: {
        location: { href: 'https://renderer.test/' },
        electronAPI: {
          getSessions: () => (++call === 1 ? lateFirst.promise : second.promise),
          getTransportConnectionState: async () => null,
        },
      },
      history: { state: null, replaceState() {} },
      WINDOW_STARTUP_SOURCE_PARAM,
      store: { get: () => new Map(), set() {} },
      sessionMetadataReadyAtom: 'ready',
      sessionOptionsAtom: '',
      SESSION_RPC_TIMEOUT_MS: 5000,
      shouldAutoCreateBaseSession: () => false,
      initializeSessions() {},
      initializeSessionOptionsMap: () => new Map(),
      initialSessionId: null,
      shouldTreatSessionLoadFailureAsTransportFallback: () => false,
    })
    h.context.workspaceSelectionGenerationRef.current = 3
    const p1 = loadOverlap('a', 3)
    h.context.workspaceSelectionGenerationRef.current = 4
    const p2 = loadOverlap('b', 4)
    const token2 = h.context.loadSessionsInFlightRef.current
    expect(token2).not.toBeNull()
    lateFirst.resolve([])
    await p1
    expect(h.context.loadSessionsInFlightRef.current).toBe(token2)
    second.resolve([])
    await p2
    expect(h.context.loadSessionsInFlightRef.current).toBeNull()
  })
  it('old failures cannot overwrite a newer success', async () => {
    const first = deferred(), h = activation({ resolveRuntimeWorkspace: (id: string) => id === 'a' ? first.promise : Promise.resolve({ id }) })
    const a = h.activate('a'); await tick(); await h.activate('b')
    first.reject(new Error('old')); await a
    expect(h.error.get()).toBeNull()
    expect(h.runtime.get().id).toBe('b')
  })
})

function projectRefresh() {
  const requests: ReturnType<typeof deferred>[] = []
  const metas = cell<Record<string, any[]>>({ a: [{ id: 'cached' }] }), failed = cell(new Set<string>()), loading = cell(new Set<string>())
  const errors = cell<Record<string, string>>({})
  const refresh = callback(rail, 'refreshProjectSessionMetas', {
    projectRefreshGenerations: { current: new Map() },
    loadingProjectIdsRef: { current: new Set<string>() },
    window: { electronAPI: { listSessionsByWorkspace: () => { const d = deferred(); requests.push(d); return d.promise } } },
    setProjectSessionMetas: metas.set, setFailedProjectIds: failed.set, setLoadingProjectIds: loading.set,
    setWorkspaceSessionLoadErrors: errors.set, formatSessionLoadFailure: (e: unknown) => e instanceof Error ? e.message : String(e),
    extractSessionMeta: (s: any) => s, hasSessionHistoryContent: () => true, console: { warn() {} },
  })
  return { refresh, requests, metas, failed, loading, errors }
}
function freeRefresh() {
  const requests: ReturnType<typeof deferred>[] = []
  const metas = cell<any[] | null>(null), loading = cell(false), errors = cell<Record<string, string>>({})
  const refresh = callback(rail, 'refreshFreeSessionMetas', {
    FREE_CONVERSATION_WORKSPACE_ID: '__storyflow_free__',
    refreshGenerationRef: { current: 0 },
    loadingFreeSessionsRef: { current: false },
    window: { electronAPI: { listSessionsByWorkspace: () => { const d = deferred(); requests.push(d); return d.promise } } },
    setLoadingFreeSessions: loading.set,
    setFreeSessionMetas: metas.set,
    setWorkspaceSessionLoadErrors: errors.set,
    formatSessionLoadFailure: (e: unknown) => e instanceof Error ? e.message : String(e),
    extractSessionMeta: (s: any) => s,
    console: { warn() {} },
  })
  return { refresh, requests, metas, loading, errors }
}
describe('project metadata refresh', () => {
  it('keeps latest results when older success arrives last', async () => {
    const h = projectRefresh(), a = h.refresh('a'), b = h.refresh('a')
    h.requests[1]!.resolve([{ id: 'new' }]); await b
    h.requests[0]!.resolve([{ id: 'old' }]); await a
    expect(h.metas.get().a).toEqual([{ id: 'new' }])
  })
  it('old failure cannot clear loading or mark the newer request failed', async () => {
    const h = projectRefresh(), a = h.refresh('a'), b = h.refresh('a')
    h.requests[0]!.reject(new Error('old')); await a
    expect(h.loading.get().has('a')).toBe(true)
    expect(h.failed.get().size).toBe(0)
    expect(h.errors.get()).toEqual({})
    h.requests[1]!.resolve([]); await b
    expect(h.loading.get().size).toBe(0)
  })
  it('retains cached results on failure and clears failure after retry', async () => {
    const h = projectRefresh(), a = h.refresh('a')
    h.requests[0]!.reject(new Error('offline')); await a
    expect(h.metas.get().a).toEqual([{ id: 'cached' }])
    expect(h.failed.get().has('a')).toBe(true)
    expect(h.errors.get().a).toBe('offline')
    const b = h.refresh('a'); h.requests[1]!.resolve([]); await b
    expect(h.metas.get().a).toEqual([])
    expect(h.failed.get().size).toBe(0)
    expect(h.errors.get().a).toBeUndefined()
  })
  it('tracks unrelated workspace requests independently', async () => {
    const h = projectRefresh(), a = h.refresh('a'), b = h.refresh('b')
    h.requests[1]!.resolve([{ id: 'b' }]); await b
    h.requests[0]!.resolve([{ id: 'a' }]); await a
    expect(h.metas.get()).toEqual({ a: [{ id: 'a' }], b: [{ id: 'b' }] })
  })
})

describe('free conversation metadata refresh', () => {
  it('records load errors instead of silently showing empty state and clears them on retry', async () => {
    const h = freeRefresh()
    const first = h.refresh()
    expect(h.loading.get()).toBe(true)
    h.requests[0]!.reject(new Error('Machine identity unavailable'))
    await first
    expect(h.loading.get()).toBe(false)
    expect(h.metas.get()).toBeNull()
    expect(h.errors.get().__storyflow_free__).toBe('Machine identity unavailable')

    const retry = h.refresh()
    h.requests[1]!.resolve([{ id: 'free-1' }])
    await retry
    expect(h.loading.get()).toBe(false)
    expect(h.metas.get()).toEqual([{ id: 'free-1' }])
    expect(h.errors.get().__storyflow_free__).toBeUndefined()
  })

  it('wires deferred shell-interactive fallback and auto-refreshes both App and ActivityRail on sessions:indexReady', () => {
    expect(app).toContain('SHELL_INTERACTIVE_FALLBACK_MS')

    // App auto-refresh: reloads active workspace after timeout/failure (including remote workspace IDs),
    // ignores unrelated shards or already-ready state.
    const loadSessionsFromServer = mock(async (_workspaceId: string) => [])
    const appReady = callback(app, 'handleSessionsIndexReady', {
      appState: 'ready',
      windowWorkspaceId: 'proj-a',
      windowRemoteWorkspaceId: 'remote-proj-a',
      workspaceSwitchInFlightRef: { current: null },
      loadSessionsInFlightRef: { current: null },
      sessionLoadError: 'getSessions timed out after 15000ms',
      store: { get: () => false },
      sessionMetadataReadyAtom: 'ready',
      loadSessionsFromServer,
    })
    appReady({ workspaceId: 'proj-b' })
    expect(loadSessionsFromServer).toHaveBeenCalledTimes(0)
    appReady({ workspaceId: 'proj-a' })
    expect(loadSessionsFromServer).toHaveBeenCalledWith('proj-a')
    appReady({ workspaceId: 'remote-proj-a' })
    expect(loadSessionsFromServer).toHaveBeenCalledTimes(2)
    expect(loadSessionsFromServer).toHaveBeenLastCalledWith('proj-a')

    const loadWhenAlreadyHydrated = mock(async () => [])
    const appAlreadyReady = callback(app, 'handleSessionsIndexReady', {
      appState: 'ready',
      windowWorkspaceId: 'proj-a',
      windowRemoteWorkspaceId: null,
      workspaceSwitchInFlightRef: { current: null },
      loadSessionsInFlightRef: { current: null },
      sessionLoadError: null,
      store: { get: () => true },
      sessionMetadataReadyAtom: 'ready',
      loadSessionsFromServer: loadWhenAlreadyHydrated,
    })
    appAlreadyReady({})
    expect(loadWhenAlreadyHydrated).toHaveBeenCalledTimes(0)

    // ActivityRail auto-refresh: retries failed/unloaded free & project shards (including remote IDs) without duplicate requests.
    const refreshFreeSessionMetas = mock(async () => {})
    const refreshProjectSessionMetas = mock(async (_id: string) => {})
    const refreshUnreadSummary = mock(async () => {})
    const refreshActiveWorkspaceIds = mock(async () => {})
    const atomValues: Record<string, unknown> = {
      errors: { __storyflow_free__: 'timeout', 'proj-a': 'timeout' },
      free: null,
      projects: { 'proj-b': [{ id: 'b1' }] },
      unread: null,
    }
    const railReady = callback(rail, 'handleSessionsIndexReady', {
      FREE_CONVERSATION_WORKSPACE_ID: '__storyflow_free__',
      activityStore: { get: (key: string) => atomValues[key] },
      workspaceSessionLoadErrorsAtom: 'errors',
      activityFreeSessionMetasAtom: 'free',
      activityProjectSessionMetasAtom: 'projects',
      activityUnreadByWorkspaceAtom: 'unread',
      loadingFreeSessionsRef: { current: false },
      loadingProjectIdsRef: { current: new Set<string>() },
      failedProjectIdsRef: { current: new Set<string>(['proj-a']) },
      projectWorkspacesRef: {
        current: [
          { id: 'proj-a', rootAvailable: true, remoteServer: { remoteWorkspaceId: 'remote-proj-a' } },
          { id: 'proj-b', rootAvailable: true },
        ],
      },
      refreshFreeSessionMetas,
      refreshProjectSessionMetas,
      refreshUnreadSummary,
      refreshActiveWorkspaceIds,
    })

    railReady({ workspaceId: '__storyflow_free__' })
    expect(refreshFreeSessionMetas).toHaveBeenCalledTimes(1)
    expect(refreshProjectSessionMetas).toHaveBeenCalledTimes(0)

    railReady({ workspaceId: 'remote-proj-a' })
    expect(refreshProjectSessionMetas.mock.calls).toEqual([['proj-a']])

    railReady({})
    expect(refreshFreeSessionMetas).toHaveBeenCalledTimes(2)
    expect(refreshProjectSessionMetas.mock.calls).toEqual([['proj-a'], ['proj-a']])
    expect(refreshUnreadSummary).toHaveBeenCalledTimes(1)
    expect(refreshActiveWorkspaceIds).toHaveBeenCalledTimes(1)
  })
})

it('reports delete rejection once and consumes it', async () => {
  const error = mock(), remove = callback(rows, 'deleteConversationWithFeedback', { toast: { error } })
  await remove(async () => { throw new Error('offline') }, (key: string) => key)
  expect(error.mock.calls).toEqual([['sessions.delete.failed']])
  await remove(async () => {}, (key: string) => key)
  expect(error).toHaveBeenCalledTimes(1)
})
it('uses neutral project removal actions in both menus', () => {
  expect(rows).not.toContain('variant="destructive" onClick={onRemove}')
  expect(rows).not.toContain('variant="destructive" onSelect={onRemove}')
  expect(rows.match(/t\('workspace.removeFromList'\)/g)).toHaveLength(2)
})
it('ignores IME confirmation, but submits deliberate Enter', () => {
  const dialog = readFileSync(new URL('../../workspace/WorkspaceCreateEntryDialog.tsx', import.meta.url), 'utf8')
  const fragment = dialog.slice(dialog.indexOf('value={value}'))
  const body = fragment.match(/onKeyDown=\{\(event\) => \{([\s\S]*?)\n              \}\}/)![1]!
  const submit = mock(), handler = new Function('event', 'onSubmit', body)
  for (const nativeEvent of [{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }]) {
    const preventDefault = mock(); handler({ key: 'Enter', nativeEvent, preventDefault }, submit)
    expect(preventDefault).not.toHaveBeenCalled()
  }
  handler({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 }, preventDefault() {} }, submit)
  expect(submit).toHaveBeenCalledTimes(1)
})
it('memoizes rail actions with all callbacks as dependencies', () => {
  expect(shell).toContain('sessionActions={activityRailSessionActions}')
  expect(shell).toContain('[onRenameSession, onPinSession, onUnpinSession, onArchiveSession, handleDeleteSession]')
})

it('starts independent startup RPCs together without waiting for auth', async () => {
  const windowId = deferred(), catalog = deferred(), auth = deferred()
  const getWorkspaces = mock(() => catalog.promise), getWindowWorkspace = mock(() => windowId.promise), state = cell('loading')
  const initialize = callback(app, 'initialize', {
    performance: { mark() {} }, setStartupError() {}, loadClientAuthState: () => auth.promise,
    window: { electronAPI: { getWorkspaces, getWindowWorkspace } }, withTimeout: (p: Promise<any>) => p,
    STARTUP_RPC_TIMEOUT_MS: 5000, setWorkspaces() {}, setRuntimeWorkspace() {}, setWindowWorkspaceId() {},
    setActiveProjectId() {}, selectStartupWorkspaceId: () => null, resolvePostSetupAppState: () => 'project-hub',
    setAppState: state.set, formatSessionLoadFailure: String, console: { error() {} },
  })
  const run = initialize()
  expect(getWorkspaces).toHaveBeenCalledTimes(1)
  expect(getWindowWorkspace).toHaveBeenCalledTimes(1)
  windowId.resolve(null); catalog.resolve([]); await run
  expect(state.get()).toBe('project-hub')
})
it('bounds auth RPC and consumes timeout failure', async () => {
  const timeout = mock(async (_promise: Promise<unknown>, _timeout: number, _label: string) => { throw new Error('timeout') }), set = mock()
  const load = callback(app, 'loadClientAuthState', {
    window: { electronAPI: { getClientAuthState: () => new Promise(() => {}) } },
    withTimeout: timeout, STARTUP_RPC_TIMEOUT_MS: 5000, setClientAuthState: set, console: { error() {} },
  })
  expect(await load()).toBeNull()
  expect(timeout.mock.calls[0]!.slice(1)).toEqual([5000, 'getClientAuthState'])
  expect(set).not.toHaveBeenCalled()
})
it('surfaces startup failure on the hub instead of silently dropping it', async () => {
  const error = cell<any>(null), state = cell('loading')
  const initialize = callback(app, 'initialize', {
    performance: { mark() {} }, setStartupError: error.set, loadClientAuthState: async () => null,
    window: { electronAPI: { getWorkspaces: async () => { throw new Error('offline') }, getWindowWorkspace: async () => null } },
    withTimeout: (p: Promise<any>) => p, STARTUP_RPC_TIMEOUT_MS: 5000,
    setAppState: state.set, formatSessionLoadFailure: String, console: { error() {} },
  })
  await initialize()
  expect(error.get()).toContain('offline')
  expect(state.get()).toBe('project-hub')
  const hub = app.slice(app.indexOf("if (appState === 'project-hub')"))
  expect(hub).toContain('role="alert"')
  expect(hub).toContain('<SessionLoadErrorBanner')
  expect(hub).toContain('resolveProjectHubSessionLoadError')
  expect(hub).toContain('setStartupAttempt(attempt => attempt + 1)')
  expect(hub).toContain('activateRuntimeWorkspace(target.id, target.route, target.options)')
})

describe('last-conversation replacement', () => {
  it('reuses an existing renderable session and dedupes concurrent creation', async () => {
    const createSessionOnServer = mock(async () => ({ id: 'created', permissionModeVersion: 1 }))
    const context = {
      sessionMetaMapAtom: 'sessionMetaMapAtom',
      store: { get: () => new Map([['existing', { id: 'existing', workspaceId: 'w' }]]) },
      baseSessionCreationRef: { current: new Map<string, Promise<string>>() },
      handleCreateSession: createSessionOnServer,
    }
    const ensure = callback(app, 'ensureBaseSessionId', context)
    expect(await ensure('w')).toBe('existing')
    expect(createSessionOnServer).not.toHaveBeenCalled()

    const emptyContext = {
      ...context,
      store: { get: () => new Map() },
      handleCreateSession: mock(async () => ({ id: 'fresh', permissionModeVersion: 1 })),
    }
    const ensureEmpty = callback(app, 'ensureBaseSessionId', emptyContext)
    const [first, second] = await Promise.all([ensureEmpty('w'), ensureEmpty('w')])
    expect(first).toBe('fresh')
    expect(second).toBe('fresh')
    expect(emptyContext.handleCreateSession).toHaveBeenCalledTimes(1)
    expect(emptyContext.baseSessionCreationRef.current.size).toBe(0)
  })

  it('leaves an emptied workspace to the landing route so the next composer is created there', async () => {
    const removed: string[] = []
    const navigated: string[] = []
    const context = {
      sessionMetaMapAtom: 'sessionMetaMapAtom',
      removeSession: (id: string) => { removed.push(id) },
      windowWorkspaceId: 'w',
      windowRemoteWorkspaceId: null,
      store: { get: () => new Map() },
      navigate: (route: string) => { navigated.push(route) },
      routes: { view: { allSessions: (id: string) => `allSessions/${id}`, writing: () => 'writing' } },
    }
    const maintain = callback(app, 'maintainBaseSessionAfterRemoval', context)
    await maintain({ sessionId: 'last', sessionWorkspaceId: 'w', focusReplacement: true })
    expect(removed).toEqual(['last'])
    expect(navigated).toEqual(['writing'])

    navigated.length = 0
    const withReplacement = {
      ...context,
      store: { get: () => new Map([['next', { id: 'next', workspaceId: 'w' }]]) },
    }
    const maintainWithNext = callback(app, 'maintainBaseSessionAfterRemoval', withReplacement)
    await maintainWithNext({ sessionId: 'last', sessionWorkspaceId: 'w', focusReplacement: true })
    expect(navigated).toEqual(['allSessions/next'])

    navigated.length = 0
    await maintain({ sessionId: 'last', sessionWorkspaceId: 'w', focusReplacement: false })
    expect(navigated).toEqual([])
    expect(removed).toEqual(['last', 'last', 'last'])
  })
})
