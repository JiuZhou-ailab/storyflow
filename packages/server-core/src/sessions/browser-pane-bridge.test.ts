import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { getSessionScopedToolCallbacks, unregisterSessionScopedToolCallbacks } from '@craft-agent/shared/agent/session-scoped-tool-callback-registry'

const { wireBrowserPaneTools } = await import('./browser-pane-bridge')

describe('browser pane turn and window rules', () => {
  const sessionId = 'browser-bridge-turns'
  const fns = () => getSessionScopedToolCallbacks(sessionId)!.browserPaneFns!

  beforeEach(() => {
    unregisterSessionScopedToolCallbacks(sessionId)
  })

  it('refuses the rest of a stopped batch, also once the next turn has started', async () => {
    const visited: string[] = []
    const bpm: any = {
      isHumanTakeoverActive: () => false,
      waitForSessionInstance: async () => 'sidebar-1',
      getInstance: () => undefined,
      navigate: async (_id: string, url: string, signal?: AbortSignal) => {
        visited.push(url)
        expect(signal?.aborted).toBe(false)
        return { url, title: '' }
      },
    }
    const managed: any = { id: sessionId, turnStop: new AbortController() }
    wireBrowserPaneTools(bpm, managed)
    const stopped = fns()
    await stopped.navigate('first')
    managed.turnStop.abort()
    await expect(stopped.navigate('after stop')).rejects.toThrow('aborted')

    managed.turnStop = new AbortController()
    wireBrowserPaneTools(bpm, managed)
    await expect(stopped.navigate('late step')).rejects.toThrow('aborted')
    await fns().navigate('next turn')
    expect(visited).toEqual(['first', 'next turn'])
  })

  it('does not act when Stop arrives while the page is still being opened', async () => {
    const page = Promise.withResolvers<string>()
    const navigate = mock(async () => ({ url: '', title: '' }))
    const managed: any = { id: sessionId, turnStop: new AbortController() }
    wireBrowserPaneTools({ isHumanTakeoverActive: () => false, waitForSessionInstance: () => page.promise, navigate } as any, managed)
    const step = fns().navigate('https://example.com')
    managed.turnStop.abort()
    page.resolve('sidebar-1')
    await expect(step).rejects.toThrow('aborted')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('moves control to the page focused last', async () => {
    const calls: string[] = []
    const bpm: any = {
      isHumanTakeoverActive: () => false,
      listInstances: () => [{ id: 'browser-1', boundSessionId: sessionId }, { id: 'browser-2', boundSessionId: null }],
      getInstance: () => undefined,
      clearAgentControl: () => calls.push('clear'),
      unbindAllForSession: () => calls.push('unbind'),
      bindSession: (id: string) => calls.push(`bind ${id}`),
      setAgentControl: () => calls.push('control'),
      focus: (id: string) => calls.push(`focus ${id}`),
    }
    wireBrowserPaneTools(bpm, { id: sessionId } as any)
    await fns().focusWindow('browser-2')
    expect(calls).toEqual(['clear', 'unbind', 'bind browser-2', 'control', 'focus browser-2'])
  })

  it('activates control for a batched command after the page is opened', async () => {
    const calls: string[] = []
    const bpm: any = {
      isHumanTakeoverActive: () => false,
      setAgentControl: () => calls.push('control'),
    }
    wireBrowserPaneTools(bpm, { id: sessionId, turnStop: new AbortController() } as any)

    await fns().activateAgentControl?.()

    expect(calls).toEqual(['control'])
  })

  it('does not activate batched control after Stop or takeover', async () => {
    const calls: string[] = []
    const managed: any = { id: sessionId, turnStop: new AbortController() }
    const bpm: any = {
      isHumanTakeoverActive: () => false,
      setAgentControl: () => calls.push('control'),
    }
    wireBrowserPaneTools(bpm, managed)

    await fns().activateAgentControl?.()
    managed.turnStop.abort()
    await expect(fns().activateAgentControl?.()).rejects.toThrow('aborted')
    managed.turnStop = new AbortController()
    bpm.isHumanTakeoverActive = () => true
    wireBrowserPaneTools(bpm, managed)
    await expect(fns().activateAgentControl?.()).rejects.toThrow('paused')

    expect(calls).toEqual(['control'])
  })

  it('lets go of a window before closing it, so that it does not count as closed by the user', async () => {
    const calls: string[] = []
    const bpm: any = {
      isHumanTakeoverActive: () => false,
      listInstances: () => [{ id: 'browser-1', boundSessionId: sessionId }],
      unbindSession: (id: string) => calls.push(`unbind ${id}`),
      destroyInstance: (id: string) => calls.push(`destroy ${id}`),
    }
    wireBrowserPaneTools(bpm, { id: sessionId } as any)
    expect((await fns().closeWindow()).action).toBe('closed')
    expect(calls).toEqual(['unbind browser-1', 'destroy browser-1'])
  })

  it('moves on from a window the user closed only when AI opens a page', async () => {
    const opening: unknown[] = []
    const bpm: any = {
      isHumanTakeoverActive: () => false,
      waitForSessionInstance: async (_id: string, options?: { opening?: boolean }) => { opening.push(options?.opening ?? false); return 'sidebar-1' },
      getInstance: () => undefined,
      getAccessibilitySnapshot: async () => ({ url: '', title: '', nodes: [] }),
      navigate: async (_id: string, url: string) => ({ url, title: '' }),
    }
    wireBrowserPaneTools(bpm, { id: sessionId } as any)
    await fns().snapshot()
    await fns().navigate('https://example.com')
    await fns().openPanel({ background: true })
    expect(opening).toEqual([false, false, true])
  })
})

describe('browser pane diagnostics policy', () => {
  const sessionId = 'browser-bridge-test'

  beforeEach(() => {
    unregisterSessionScopedToolCallbacks(sessionId)
  })

  it('keeps Console and Network diagnostics unreadable while diagnostics are disabled', async () => {
    const getConsoleLogs = mock(async () => [])
    const getNetworkLogs = mock(async () => [])
    const bpm: any = {
      isHumanTakeoverActive: () => false,
      waitForSessionInstance: async () => 'sidebar-1',
      getInstance: () => ({ ownerType: 'session', ownerSessionId: sessionId, isVisible: true }),
      getConsoleLogs,
      getNetworkLogs,
      focus: () => {},
      listInstances: () => [],
    }

    wireBrowserPaneTools(bpm, { id: sessionId } as any)
    const callbacks = getSessionScopedToolCallbacks(sessionId)!.browserPaneFns!

    await expect(callbacks.getConsoleLogs({ limit: 10, level: 'all' })).rejects.toThrow('diagnostics are disabled')
    await expect(callbacks.getNetworkLogs({ limit: 10, status: 'all' })).rejects.toThrow('diagnostics are disabled')
    expect(getConsoleLogs).not.toHaveBeenCalled()
    expect(getNetworkLogs).not.toHaveBeenCalled()
  })
})
