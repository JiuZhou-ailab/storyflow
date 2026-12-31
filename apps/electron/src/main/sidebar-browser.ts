import type { WebPreferences } from 'electron'
import { SIDEBAR_BROWSER_PARTITION } from '../shared/sidebar-browser'

export function allowSidebarURL(url: string, subframe = false): boolean {
  if (url === 'about:blank') return true
  const protocol = URL.parse(url)?.protocol
  if (protocol === 'https:' || protocol === 'http:') return true
  return subframe && (url === 'about:srcdoc' || protocol === 'blob:' || protocol === 'data:')
}

// Guests always start blank. Only the host may request the first navigation.
export function prepareSidebarGuest(prefs: WebPreferences, params: Partial<Record<string, string>>, preload: string): boolean {
  if (params.src !== 'about:blank' || params.partition !== SIDEBAR_BROWSER_PARTITION
    || params.webpreferences || params.blinkfeatures || params.disableblinkfeatures) return false
  // Whatever preload the webview asked for is replaced by our own.
  Object.assign(prefs, {
    preload,
    partition: SIDEBAR_BROWSER_PARTITION,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    // Despite its name this gives frames no Node access while `sandbox` is on.
    // It runs the preload in them, so its guard also covers embedded pay and sign-in frames.
    nodeIntegrationInSubFrames: true,
    webviewTag: false,
    sandbox: true,
    contextIsolation: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    plugins: false,
  })
  return true
}

export const SIDEBAR_IDLE_MS = 5 * 60_000

// Serialize transitions so that showing a tab during a freeze always wins.
export class GuestLifecycle {
  private timer?: ReturnType<typeof setTimeout>
  private pending = Promise.resolve()
  private frozen = false
  private disposed = false

  constructor(
    private readonly transition: (state: 'active' | 'frozen') => Promise<void>,
    private readonly onError: (error: unknown) => void,
    private readonly delay = SIDEBAR_IDLE_MS,
  ) {}

  touch(visible: boolean): Promise<void> {
    clearTimeout(this.timer)
    if (!visible && !this.disposed) {
      this.timer = setTimeout(() => {
        this.pending = this.pending.then(async () => {
          if (this.disposed) return
          await this.transition('frozen')
          this.frozen = true
        }).catch(this.onError)
      }, this.delay)
    }
    this.pending = this.pending.then(async () => {
      if (!this.frozen || this.disposed) return
      await this.transition('active')
      this.frozen = false
    })
    const ready = this.pending
    this.pending = ready.catch(this.onError)
    return ready
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.timer)
  }
}
