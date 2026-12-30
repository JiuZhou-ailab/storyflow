// input: Browser pane state events and the shell's reveal actions
// output: One-shot browser capability reveal listener
// pos: Keeps sidebar expansion behavior independent from AppShell rendering

export interface BrowserRevealEvent {
  boundSessionId: string | null
  agentControlActive: boolean
  surface?: 'sidebar' | 'window'
}

export interface BrowserRevealListenerOptions {
  sessionId: string
  scopeKey: string
  revealedSessions: Set<string>
  setBrowserCapability: (scopeKey: string) => void
  /** False when there is no room beside the conversation. */
  revealRightWorkspace: () => boolean
  onNoRoom: (sessionId: string) => void
}

function claimBrowserReveal(sessionId: string, revealedSessions: Set<string>): boolean {
  if (revealedSessions.has(sessionId)) return false
  revealedSessions.add(sessionId)
  return true
}

export function createBrowserRevealListener(options: BrowserRevealListenerOptions) {
  return (event: BrowserRevealEvent): boolean => {
    // A separate window is already on screen by itself.
    if (event.surface === 'window') return false
    if (event.boundSessionId !== options.sessionId || !event.agentControlActive) return false
    if (!claimBrowserReveal(options.sessionId, options.revealedSessions)) return false
    if (options.revealRightWorkspace()) options.setBrowserCapability(options.scopeKey)
    else options.onNoRoom(options.sessionId)
    return true
  }
}
