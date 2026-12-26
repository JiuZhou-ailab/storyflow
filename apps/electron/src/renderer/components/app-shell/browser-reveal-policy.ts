// input: Per-session browser reveal state from the application shell
// output: One-shot claim for revealing the browser capability
// pos: Prevents later agent-control state updates from reopening a user-collapsed sidebar

export function claimBrowserReveal(sessionId: string, revealedSessions: Set<string>): boolean {
  if (revealedSessions.has(sessionId)) return false
  revealedSessions.add(sessionId)
  return true
}
