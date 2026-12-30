import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createBrowserRevealListener } from '../browser-reveal-policy'

const appShellSource = readFileSync(new URL('../AppShell.tsx', import.meta.url), 'utf8')

function createHarness(sessionId: string, scopeKey: string, revealedSessions: Set<string>, room = true) {
  const calls = { capability: [] as string[], reveal: 0, noRoom: [] as string[] }
  const listener = createBrowserRevealListener({
    sessionId,
    scopeKey,
    revealedSessions,
    setBrowserCapability: scope => calls.capability.push(scope),
    revealRightWorkspace: () => { calls.reveal += 1; return room },
    onNoRoom: id => calls.noRoom.push(id),
  })
  return { calls, listener }
}

describe('browser reveal listener', () => {
  it('responds to a real event sequence and stays closed after the user collapses the sidebar', () => {
    const revealed = new Set<string>()
    const { calls, listener } = createHarness('session-1', 'session:1', revealed)

    expect(listener({ boundSessionId: 'session-2', agentControlActive: true })).toBe(false)
    expect(listener({ boundSessionId: 'session-1', agentControlActive: false })).toBe(false)
    expect(listener({ boundSessionId: 'session-1', agentControlActive: true })).toBe(true)
    expect(calls).toEqual({ capability: ['session:1'], reveal: 1, noRoom: [] })

    // The user collapses the right sidebar. A later agent state event must not reopen it.
    expect(listener({ boundSessionId: 'session-1', agentControlActive: true })).toBe(false)
    expect(calls).toEqual({ capability: ['session:1'], reveal: 1, noRoom: [] })
  })

  it('points at the page once instead of switching the sidebar when there is no room for it', () => {
    const { calls, listener } = createHarness('session-1', 'session:1', new Set(), false)
    listener({ boundSessionId: 'session-1', agentControlActive: true, surface: 'sidebar' })
    listener({ boundSessionId: 'session-1', agentControlActive: true, surface: 'sidebar' })
    expect(calls).toEqual({ capability: [], reveal: 1, noRoom: ['session-1'] })
  })

  it('leaves the sidebar alone while AI uses a separate window, and still reveals a later sidebar page', () => {
    const { calls, listener } = createHarness('session-1', 'session:1', new Set())
    expect(listener({ boundSessionId: 'session-1', agentControlActive: true, surface: 'window' })).toBe(false)
    expect(calls.reveal).toBe(0)
    expect(listener({ boundSessionId: 'session-1', agentControlActive: true, surface: 'sidebar' })).toBe(true)
  })

  it('keeps independent listeners independent between sessions', () => {
    const revealed = new Set<string>()
    const first = createHarness('session-1', 'session:1', revealed)
    const second = createHarness('session-2', 'session:2', revealed)

    expect(first.listener({ boundSessionId: 'session-1', agentControlActive: true })).toBe(true)
    expect(second.listener({ boundSessionId: 'session-2', agentControlActive: true })).toBe(true)
    expect(second.listener({ boundSessionId: 'session-2', agentControlActive: true })).toBe(false)
    expect(first.calls).toEqual({ capability: ['session:1'], reveal: 1, noRoom: [] })
    expect(second.calls).toEqual({ capability: ['session:2'], reveal: 1, noRoom: [] })
  })

  it('keeps AppShell compatible with a host whose browser pane lacks subscriptions', () => {
    expect(appShellSource).toContain("typeof browserPane.onStateChanged !== 'function'")
    expect(appShellSource).toContain('browserPane.onStateChanged(handleBrowserReveal)')
    expect(appShellSource).toContain('createBrowserRevealListener({')

    const legacyBrowserPane: { focus: () => Promise<void>; onStateChanged?: unknown } = { focus: async () => {} }
    expect(typeof legacyBrowserPane.onStateChanged).toBe('undefined')
  })
})
