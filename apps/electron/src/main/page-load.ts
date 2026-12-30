// input: A page's WebContents and an address to open.
// output: loadPage — loadURL() whose promise reports on that address only.
// pos: Electron main leaf used by BrowserPaneManager; knows nothing about sessions or windows.

import type { WebContents } from 'electron'

const ERR_FAILED = -2
const ERR_ABORTED = -3
const ERR_INVALID_URL = -300

/** Same shape as Electron's own load errors; callers read `errno`. */
function loadError(errno: number, code: string, url: string): Error {
  return Object.assign(new Error(`${code} (${errno}) loading '${url}'`), { errno, code, url })
}

/**
 * loadURL() settles on the page's next load events, which do not say which load they belong to. While another
 * page is still loading they are usually about that one: it finishes first, or the new address cuts it off.
 * Count only events of the new address then. The outcome is what loadURL() gives when nothing else is loading.
 */
export function loadPage(contents: WebContents, url: string): Promise<void> {
  if (!contents.isLoading()) return contents.loadURL(url)

  return new Promise<void>((resolve, reject) => {
    let started = false
    /** Where the new load is heading, following redirects. */
    let target: string | undefined
    /** The document that shows it, or shows its error. Unset while the previous page is still on screen. */
    let shown: string | undefined
    let failure: Error | undefined

    const documentKey = (processId: number, routingId: number) => `${processId}:${routingId}`
    const settle = (error?: Error) => {
      for (const [name, listener] of Object.entries(listeners)) events.removeListener(name, listener)
      if (error) reject(error)
      else resolve()
    }
    /** Nothing is loading any more, so the new address did not get through: stopped, a download, or no content. */
    const ended = () => settle(failure ?? loadError(ERR_FAILED, 'ERR_FAILED', url))

    const events: NodeJS.EventEmitter = contents
    const listeners = {
      'did-start-navigation': (_event: unknown, startedUrl: string, sameDocument: boolean, isMainFrame: boolean) => {
        if (!isMainFrame) return
        if (!started && (target === undefined || startedUrl === target)) {
          started = true
          target = startedUrl
        } else if (!sameDocument) settle(loadError(ERR_ABORTED, 'ERR_ABORTED', startedUrl))
      },
      'did-redirect-navigation': (_event: unknown, redirectedUrl: string, _sameDocument: boolean, isMainFrame: boolean) => {
        if (isMainFrame && target !== undefined) target = redirectedUrl
      },
      // A previous page that was just arriving still appears after the new load has started, so compare addresses.
      'did-frame-navigate': (_event: unknown, shownUrl: string, _status: number, _statusText: string, isMainFrame: boolean, processId: number, routingId: number) => {
        if (!isMainFrame || shownUrl !== target) return
        shown = documentKey(processId, routingId)
        failure = undefined
      },
      'did-fail-provisional-load': (_event: unknown, errno: number, code: string, failedUrl: string, isMainFrame: boolean, processId: number, routingId: number) => {
        if (!isMainFrame || failedUrl !== target) return
        shown = documentKey(processId, routingId)
        failure = loadError(errno, code, failedUrl)
      },
      'did-navigate-in-page': (_event: unknown, shownUrl: string, isMainFrame: boolean) => {
        if (isMainFrame && shown === undefined && shownUrl === target) settle()
      },
      'did-fail-load': (_event: unknown, errno: number, code: string, failedUrl: string, isMainFrame: boolean, processId: number, routingId: number) => {
        if (!isMainFrame) return
        if (shown === documentKey(processId, routingId)) failure ??= loadError(errno, code, failedUrl)
        // Stop ends the previous page and the new load together. If the new page appears after all, this is cleared.
        else if (shown === undefined && errno === ERR_ABORTED) failure = loadError(ERR_ABORTED, 'ERR_ABORTED', url)
      },
      'did-frame-finish-load': (_event: unknown, isMainFrame: boolean, processId: number, routingId: number) => {
        if (isMainFrame && shown === documentKey(processId, routingId)) settle(failure)
      },
      'did-stop-loading': ended,
      destroyed: ended,
    }
    for (const [name, listener] of Object.entries(listeners)) events.on(name, listener)

    // Of its own promise, only the refusal of an address that cannot be opened at all is about this load for certain.
    contents.loadURL(url).catch((error: NodeJS.ErrnoException) => { if (error.errno === ERR_INVALID_URL) settle(error) })
    // A load normally starts within that call. If not, the page is already on its way to this address and carries on,
    // or the previous page is still handling `beforeunload`.
    target ??= URL.parse(url)?.href
  })
}
