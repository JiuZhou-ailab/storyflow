import type { SessionFileTree } from '../../../shared/types'

export async function loadSessionFileTree(sessionId: string): Promise<SessionFileTree> {
  try {
    const result = await window.electronAPI.getSessionFiles(sessionId, 'tree')
    // Hosts predating view selection ignore the second argument.
    return Array.isArray(result) ? { files: result, truncated: false } : result
  } catch (error) {
    // Older remote hosts only support the default array and the conversation view.
    if (!(error instanceof Error) || error.message !== 'Invalid session files view') throw error
    const files = await window.electronAPI.getSessionFiles(sessionId)
    return { files, truncated: false }
  }
}

export async function restoreSessionFileWatch(
  sessionId: string,
  reloadFiles: () => Promise<void>
): Promise<void> {
  try {
    await window.electronAPI.watchSessionFiles(sessionId)
  } catch (error) {
    console.error(`[SessionFiles] Failed to restore file watch for ${sessionId}:`, error)
  }

  try {
    await reloadFiles()
  } catch (error) {
    console.error(`[SessionFiles] Failed to reload files for ${sessionId} after reconnect:`, error)
  }
}
