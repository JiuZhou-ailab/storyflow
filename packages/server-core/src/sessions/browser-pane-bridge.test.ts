import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { getSessionScopedToolCallbacks, unregisterSessionScopedToolCallbacks } from '@craft-agent/shared/agent/session-scoped-tool-callback-registry'

const { wireBrowserPaneTools } = await import('./browser-pane-bridge')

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
