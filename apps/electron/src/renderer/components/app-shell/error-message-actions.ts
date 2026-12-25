import { navigate, routes } from '@/lib/navigate'
import { dispatchFocusInputEvent } from '@/components/app-shell/input/focus-input-events'
import type { Message, SettingsSubpage } from '../../../shared/types'

export type ErrorMessageAction = NonNullable<Message['errorActions']>[number]

export function findRetryTargetUserMessage(
  messages: readonly Message[],
  errorMessageId: string,
): Message | undefined {
  const errorIndex = messages.findIndex(message => message.id === errorMessageId)
  if (errorIndex <= 0) return undefined
  for (let index = errorIndex - 1; index >= 0; index--) {
    const candidate = messages[index]
    if (candidate?.role === 'user' && !candidate.isQueued && !candidate.isStoppedQueue) {
      return candidate
    }
  }
  return undefined
}

const REDACTED = '[REDACTED]'

// Credential fields are deliberately listed here. A field must be a complete
// name, or a prefixed name ending in one of the suffixes below. Ordinary words
// such as `invalid_token` and diagnostic values such as `expected string` are
// therefore left readable.
const CREDENTIAL_SUFFIXES = [
  'api_key', 'apikey', 'access_token', 'accesstoken', 'refresh_token', 'refreshtoken',
  'id_token', 'idtoken', 'session_token', 'sessiontoken', 'auth_token', 'authtoken',
  'x_auth_token', 'xauthtoken', 'client_secret', 'clientsecret', 'secret_key', 'secretkey', 'private_key',
  'secret_access_key', 'password', 'passwd', 'pwd', 'cookie',
]

function isCredentialField(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[.-]/g, '_').replace(/[ \t]+/g, '_')
  if (normalized === 'authorization' || normalized === 'token' || normalized === 'secret') return true
  return CREDENTIAL_SUFFIXES.some(suffix => normalized === suffix || normalized.endsWith(`_${suffix}`))
    || normalized.endsWith('_cookie')
}

function readValueEnd(text: string, start: number): number {
  const quote = text[start]
  if (quote === '"' || quote === "'") {
    let escaped = false
    for (let index = start + 1; index < text.length; index++) {
      const char = text[index]
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) return index + 1
      else if (char === '\n' || char === '\r') return index
    }
    return text.length
  }
  let index = start
  while (index < text.length && !/[\s,;&}]/.test(text[index])) index++
  return index
}

function isDiagnosticValue(text: string, start: number): boolean {
  const value = text.slice(start).trimStart().toLowerCase()
  return /^(?:expected\b|expired\b|missing\b|authentication\s+is\s+required\b)/.test(value)
}

/**
 * Redacts credentials in one left-to-right pass. URLs, bearer-style tokens,
 * JWTs, and named credential fields are handled before the caller truncates a
 * preview, so a value crossing the preview boundary cannot leak.
 */
export function redactErrorDetails(text: string): string {
  let output = ''
  let cursor = 0
  const appendRedacted = (start: number, end: number) => {
    output += text.slice(cursor, start) + REDACTED
    cursor = end
  }

  // URL user-info, including one-character and arbitrarily long schemes.
  let urlScan = 0
  while (urlScan < text.length) {
    const separator = text.indexOf('://', urlScan)
    if (separator < 0) break
    let schemeStart = separator
    while (schemeStart > 0 && /[A-Za-z0-9+.-]/.test(text[schemeStart - 1])) schemeStart--
    if (schemeStart === separator || !/[A-Za-z]/.test(text[schemeStart])) {
      urlScan = separator + 3
      continue
    }
    let authorityEnd = separator + 3
    while (authorityEnd < text.length && !/[\s/?#]/.test(text[authorityEnd])) authorityEnd++
    const authority = text.slice(schemeStart, authorityEnd)
    const at = authority.lastIndexOf('@')
    urlScan = authorityEnd
    if (at < 0) continue
    const authorityStart = authority.indexOf('://') + 3
    const colon = authority.indexOf(':', authorityStart)
    if (colon < 0 || colon > at) continue
    const start = schemeStart + authorityStart
    const end = schemeStart + at
    if (start >= cursor) appendRedacted(start, end)
  }

  // Known token formats have no separators that need preserving.
  const token = /\b(?:eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*|(?:sk|sf)-[A-Za-z0-9_-]{8,}|(?:gh[pousr]_\w{8,}|github_pat_[A-Za-z0-9_]+|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{8,}))\b/g
  for (const match of text.matchAll(token)) {
    const start = match.index
    if (start >= cursor) appendRedacted(start, start + match[0].length)
  }

  let fieldScan = 0
  while (fieldScan < text.length) {
    const colon = text.indexOf(':', fieldScan)
    const equals = text.indexOf('=', fieldScan)
    const delimiter = colon < 0 ? equals : equals < 0 ? colon : Math.min(colon, equals)
    if (delimiter < 0) break
    let fieldEnd = delimiter
    while (fieldEnd > 0 && /[\s"']/.test(text[fieldEnd - 1])) fieldEnd--
    let fieldStart = fieldEnd
    while (fieldStart > 0 && /[A-Za-z0-9_.-]/.test(text[fieldStart - 1])) fieldStart--
    while (fieldStart > 0 && /[ \t]/.test(text[fieldStart - 1])) {
      let wordStart = fieldStart - 1
      while (wordStart > 0 && /[ \t]/.test(text[wordStart - 1])) wordStart--
      while (wordStart > 0 && /[A-Za-z0-9_.-]/.test(text[wordStart - 1])) wordStart--
      if (wordStart === fieldStart - 1) break
      fieldStart = wordStart
    }
    const name = text.slice(fieldStart, fieldEnd)
    fieldScan = delimiter + 1
    const queryKey = name.toLowerCase() === 'key' && /[?&]\s*$/.test(text.slice(0, fieldStart))
    if (!queryKey && !isCredentialField(name)) continue
    const valueStart = delimiter + 1
    if (valueStart < cursor || isDiagnosticValue(text, valueStart)) continue
    const normalizedName = name.toLowerCase().replace(/[.-]/g, '_').replace(/[ \t]+/g, '_')
    let actualValueStart = valueStart
    while (/\s/.test(text[actualValueStart] ?? '')) actualValueStart++
    if (normalizedName === 'authorization') {
      const scheme = /^(?:bearer|basic|token)\s+/i.exec(text.slice(actualValueStart))
      if (scheme) actualValueStart += scheme[0].length
    }
    const valueEnd = readValueEnd(text, actualValueStart)
    const cookieEnd = (normalizedName === 'cookie' || normalizedName.endsWith('_cookie'))
      ? (() => { const index = text.indexOf('\n', actualValueStart); return index < 0 ? text.length : index })()
      : valueEnd
    if (cookieEnd <= actualValueStart) continue
    appendRedacted(actualValueStart, cookieEnd)
  }
  return output + text.slice(cursor)
}

export function getErrorMessageBody(
  message: Pick<Message, 'content' | 'errorTitle'>,
): string {
  const prefix = message.errorTitle ? `${message.errorTitle}: ` : ''
  return prefix && message.content.startsWith(prefix)
    ? message.content.slice(prefix.length)
    : message.content
}

export interface HandleErrorMessageActionOptions {
  sessionId?: string
  onOpenUrl?: (url: string) => void
  onOpenSettings?: (subpage?: SettingsSubpage) => void
  onRetryFocus?: (detail?: { sessionId?: string }) => void
  onRetry?: () => void
}

/**
 * Execute an error-message action using the app's canonical handlers.
 *
 * Retry intentionally routes through the session-scoped focus event system
 * instead of querying the DOM, which is fragile in multi-panel mode and
 * no longer matches the RichTextInput implementation.
 */
export function handleErrorMessageAction(
  action: ErrorMessageAction,
  {
    sessionId,
    onOpenUrl,
    onOpenSettings = (subpage) => navigate(routes.view.settings(subpage)),
    onRetryFocus = dispatchFocusInputEvent,
    onRetry,
  }: HandleErrorMessageActionOptions = {},
): void {
  if (action.action === 'open_url') {
    if (action.url && onOpenUrl) {
      onOpenUrl(action.url)
    }
    return
  }

  if (action.action === 'wallet') {
    onOpenSettings('wallet')
    return
  }

  if (action.action === 'settings') {
    onOpenSettings()
    return
  }

  if (action.action === 'retry') {
    if (onRetry) {
      onRetry()
    } else {
      onRetryFocus({ sessionId })
    }
  }
}

const retryingMessages = new Set<string>()

export async function runRetry(
  messageId: string,
  retry: () => void | Promise<void>,
  setBusy: (busy: boolean) => void,
) {
  if (retryingMessages.has(messageId)) return
  retryingMessages.add(messageId)
  setBusy(true)
  try {
    await retry()
  } finally {
    retryingMessages.delete(messageId)
    setBusy(false)
  }
}
