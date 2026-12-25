// input: Request ID of a workspace or session-list search already sent to the host
// output: Best-effort request to stop its scan
// pos: Shared cancel boundary for both renderer searches; callers discard late responses themselves

export function cancelSearch(requestId: string): void {
  void window.electronAPI.cancelWorkspaceSearch(requestId).catch((error: unknown) => {
    // Older hosts cannot cancel; their scan ends at its own timeout.
    if (error && typeof error === 'object' && 'code' in error && error.code === 'CHANNEL_NOT_FOUND') return
    console.warn('[search] Cancellation failed:', error)
  })
}
