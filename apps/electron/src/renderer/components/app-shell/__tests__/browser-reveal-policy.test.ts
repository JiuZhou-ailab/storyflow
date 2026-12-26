import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { claimBrowserReveal } from '../browser-reveal-policy'

const appShellSource = readFileSync(new URL('../AppShell.tsx', import.meta.url), 'utf8')

describe('browser reveal policy', () => {
  it('reveals once per session and stays closed after the user collapses the sidebar', () => {
    const revealed = new Set<string>()

    expect(claimBrowserReveal('session-1', revealed)).toBe(true)
    expect(claimBrowserReveal('session-1', revealed)).toBe(false)
    expect(claimBrowserReveal('session-1', revealed)).toBe(false)
  })

  it('keeps reveal claims independent between sessions', () => {
    const revealed = new Set<string>()

    expect(claimBrowserReveal('session-1', revealed)).toBe(true)
    expect(claimBrowserReveal('session-2', revealed)).toBe(true)
    expect(claimBrowserReveal('session-2', revealed)).toBe(false)
  })
})

it('wires the one-shot claim into the browser state listener', () => {
  expect(appShellSource).toContain('claimBrowserReveal(effectiveSessionId, browserRevealSessionsRef.current)')
})
