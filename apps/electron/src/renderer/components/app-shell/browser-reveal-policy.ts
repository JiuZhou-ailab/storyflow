// input: Browser pane state events and the shell's reveal actions
// output: One-shot browser capability reveal listener
// pos: Keeps sidebar expansion behavior independent from AppShell rendering

export interface BrowserRevealEvent {
  boundSessionId: string | null
  agentControlActive: boolean
}

export interface BrowserRevealListenerOptions {
  sessionId: string
  scopeKey: string
  revealedSessions: Set<string>
  setBrowserCapability: (scopeKey: string) => void
  revealRightWorkspace: () => void
}

function claimBrowserReveal(sessionId: string, revealedSessions: Set<string>): boolean {
  if (revealedSessions.has(sessionId)) return false
  revealedSessions.add(sessionId)
  return true
}

export function createBrowserRevealListener(options: BrowserRevealListenerOptions) {
  return (event: BrowserRevealEvent): boolean => {
    if (event.boundSessionId !== options.sessionId || !event.agentControlActive) return false
    if (!claimBrowserReveal(options.sessionId, options.revealedSessions)) return false
    options.setBrowserCapability(options.scopeKey)
    options.revealRightWorkspace()
    return true
  }
}
