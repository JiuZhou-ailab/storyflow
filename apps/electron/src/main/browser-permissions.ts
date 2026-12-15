// Session policy shared by browser windows and sidebar webview guests.
import { BrowserWindow, dialog, type Session, type WebContents } from 'electron'
import { i18n } from '@craft-agent/shared/i18n'

const silent = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write'])
type Capability = 'audio' | 'video' | 'notifications'

function website(url: string): string | undefined {
  const parsed = URL.parse(url)
  if (parsed?.protocol === 'https:' || parsed?.protocol === 'http:') return parsed.origin
}

function requestedCapabilities(permission: string, details: Electron.MediaAccessPermissionRequest): Capability[] {
  if (permission === 'notifications') return ['notifications']
  if (permission !== 'media' || !details.mediaTypes?.length) return []
  if (details.mediaTypes.some(type => type !== 'audio' && type !== 'video')) return []
  return [...new Set(details.mediaTypes)]
}

async function ask(contents: WebContents, origin: string, capabilities: Capability[]): Promise<boolean> {
  const owner = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents)
  if (!owner || owner.isDestroyed()) return false

  const message = capabilities.length === 2 ? i18n.t('browser.permissionBoth')
    : capabilities[0] === 'audio' ? i18n.t('browser.permissionMicrophone')
    : capabilities[0] === 'video' ? i18n.t('browser.permissionCamera')
    : i18n.t('browser.permissionNotifications')
  const { response } = await dialog.showMessageBox(owner, {
    type: 'question',
    message,
    detail: origin,
    buttons: [i18n.t('chat.permissionDeny'), i18n.t('chat.permissionAllow')],
    defaultId: 0,
    cancelId: 0,
  })
  return response === 1
}

export function installBrowserPermissions(
  session: Session,
  logDenied: (kind: 'check' | 'request', permission: string, origin: string) => void,
): void {
  // Keep decisions only until restart. A pending dialog is never a synchronous grant.
  const decisions = new Map<string, boolean | Promise<boolean>>()

  async function decide(contents: WebContents, origin: string, requested: Capability[]): Promise<boolean> {
    const key = (item: Capability) => origin + '/' + item
    const known = requested.map(item => decisions.get(key(item)))
    if (known.includes(false)) return false
    // A camera+mic request can overlap an outstanding single-device prompt.
    if (known.some(value => value instanceof Promise)) {
      await Promise.all(known)
      return decide(contents, origin, requested)
    }

    const missing = requested.filter(item => !decisions.has(key(item)))
    if (!missing.length) return true
    const pending = ask(contents, origin, missing).catch(() => false)
    for (const item of missing) decisions.set(key(item), pending)
    const allowed = await pending
    for (const item of missing) decisions.set(key(item), allowed)
    return allowed
  }

  session.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    if (silent.has(permission)) return true
    const origin = website(details.securityOrigin ?? requestingOrigin)
    if (origin && permission === 'notifications') return decisions.get(origin + '/notifications') === true
    if (origin && permission === 'media' && (details.mediaType === 'audio' || details.mediaType === 'video')) {
      return decisions.get(origin + '/' + details.mediaType) === true
    }
    logDenied('check', permission, origin ?? 'unknown')
    return false
  })

  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (silent.has(permission)) return callback(true)
    const url = 'securityOrigin' in details ? details.securityOrigin ?? details.requestingUrl : details.requestingUrl
    const origin = website(url)
    const requested = requestedCapabilities(permission, details)
    if (!origin || !requested.length) {
      logDenied('request', permission, origin ?? 'unknown')
      return callback(false)
    }

    void decide(contents, origin, requested).then(allowed => callback(allowed && !contents.isDestroyed()))
  })
}
