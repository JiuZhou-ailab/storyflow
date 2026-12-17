import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { loadSessionFileTree, restoreSessionFileWatch } from '../session-files-watch'

describe('session file refresh', () => {
  const originalWindow = globalThis.window
  const originalConsoleError = console.error

  beforeEach(() => {
    console.error = () => {}
  })

  afterEach(() => {
    console.error = originalConsoleError
    if (originalWindow) {
      globalThis.window = originalWindow
    } else {
      // @ts-expect-error test cleanup for window shim
      delete globalThis.window
    }
  })

  it('accepts an array when the host ignores the view argument', async () => {
    globalThis.window = {
      electronAPI: { getSessionFiles: async () => [] },
    } as unknown as typeof window

    expect(await loadSessionFileTree('session-1')).toEqual({ files: [], truncated: false })
  })

  it('retries the legacy call when the host rejects the tree view', async () => {
    const files = [{ name: 'draft.md', path: '/draft.md', type: 'file' as const }]
    const calls: Array<string | undefined> = []
    globalThis.window = {
      electronAPI: {
        getSessionFiles: async (_sessionId: string, view?: string) => {
          calls.push(view)
          if (view) throw new Error('Invalid session files view')
          return files
        },
      },
    } as unknown as typeof window

    expect(await loadSessionFileTree('session-1')).toEqual({ files, truncated: false })
    expect(calls).toEqual(['tree', undefined])
  })

  it('propagates read failures without replacing the tree with a legacy response', async () => {
    globalThis.window = {
      electronAPI: {
        getSessionFiles: async (_sessionId: string, view?: string) => {
          if (view === 'tree') throw new Error('permission denied')
          return []
        },
      },
    } as unknown as typeof window

    await expect(loadSessionFileTree('session-1')).rejects.toThrow('permission denied')
  })

  it('re-establishes the file watch and reloads files', async () => {
    const calls: string[] = []

    globalThis.window = {
      electronAPI: {
        watchSessionFiles: async (sessionId: string) => {
          calls.push(`watch:${sessionId}`)
        },
      },
    } as unknown as typeof window

    await restoreSessionFileWatch('session-1', async () => {
      calls.push('reload')
    })

    expect(calls).toEqual(['watch:session-1', 'reload'])
  })

  it('still reloads files when re-subscribing the watch fails', async () => {
    const calls: string[] = []

    globalThis.window = {
      electronAPI: {
        watchSessionFiles: async () => {
          calls.push('watch')
          throw new Error('watch failed')
        },
      },
    } as unknown as typeof window

    await restoreSessionFileWatch('session-2', async () => {
      calls.push('reload')
    })

    expect(calls).toEqual(['watch', 'reload'])
  })
})
