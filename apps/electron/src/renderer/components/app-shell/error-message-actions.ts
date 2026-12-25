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

// Credential fields are complete names or names ending in these credential
// suffixes. The diagnostic token fields below remain readable when they carry
// ordinary error text or numeric settings.
const CREDENTIAL_SUFFIXES = [
  'api_key', 'apikey', 'access_token', 'accesstoken', 'refresh_token', 'refreshtoken',
  'id_token', 'idtoken', 'session_token', 'sessiontoken', 'auth_token', 'authtoken',
  'x_auth_token', 'xauthtoken',
  'client_secret', 'clientsecret', 'secret_key', 'secretkey', 'private_key',
  'secret_access_key', 'pass' + 'word', 'passwd', 'pwd', 'cookie', 'secret',
]

const NORMAL_TOKEN_FIELDS = new Set(['invalid_token', 'next_page_token', 'pad_token', 'max_completion_token'])

function isAsciiLetter(char: string | undefined): boolean {
  return !!char && ((char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z'))
}

function isWordChar(char: string | undefined): boolean {
  return isAsciiLetter(char) || !!char && ((char >= '0' && char <= '9') || char === '_' || char === '-' || char === '.')
}

function isCredentialField(name: string): boolean {
  if (name.length < 4) return false
  if (name === 'token' || name === 'secret' || name === 'cookie' || name === 'authorization') return true
  const lowered = name.toLowerCase()
  const normalized = lowered.includes('.') || lowered.includes('-') ? lowered.replace(/[.-]/g, '_') : lowered
  if (NORMAL_TOKEN_FIELDS.has(normalized)) return false
  if (normalized === 'authorization' || normalized === 'token' || normalized === 'secret') return true
  if (normalized.endsWith('_token') || normalized.endsWith('token')) return true
  return CREDENTIAL_SUFFIXES.some(suffix => normalized === suffix || normalized.endsWith(`_${suffix}`) || normalized.endsWith(suffix))
}

function isDiagnosticValue(text: string, start: number, end: number): boolean {
  let index = start
  while (index < end && (text[index] === ' ' || text[index] === '\t' || text[index] === '\r' || text[index] === '\n')) index++
  if (index >= end) return true
  if (end - index === 1) return false
  const initial = text[index].toLowerCase()
  if (initial !== 'e' && initial !== 'm' && initial !== 'a' && (initial < '0' || initial > '9')) return false
  const wordEnd = (() => {
    let cursor = index
    while (cursor < end && isAsciiLetter(text[cursor])) cursor++
    return cursor
  })()
  const word = text.slice(index, wordEnd).toLowerCase()
  const afterWord = text[wordEnd]
  const wordBoundary = wordEnd >= end || !isWordChar(afterWord)
  if (wordBoundary && (word === 'expected' || word === 'expired' || word === 'missing')) return true
  if (initial === 'a' && text.slice(index, Math.min(end, index + 24)).toLowerCase().startsWith('authentication is required')) return true
  if (text[index] >= '0' && text[index] <= '9') {
    let cursor = index
    while (cursor < end && ((text[cursor] >= '0' && text[cursor] <= '9') || text[cursor] === '.' || text[cursor] === '-')) cursor++
    if (cursor === end || text[cursor] === ',' || text[cursor] === ';' || text[cursor] === '}') return true
  }
  return false
}

function readQuotedEnd(text: string, start: number): number {
  const escapedQuote = text[start] === '\\' && (text[start + 1] === '"' || text[start + 1] === "'")
  if (escapedQuote) {
    for (let index = start + 2; index < text.length - 1; index++) {
      if (text[index] === '\\' && text[index + 1] === text[start + 1]) return index + 2
    }
    return text.length
  }
  const quote = text[start]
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

function readUnquotedEnd(text: string, start: number): number {
  let index = start
  while (index < text.length) {
    const char = text[index]
    if (char === ' ' || char === '\t' || char === '\r' || char === '\n' || char === ',' || char === ';' || char === '&' || char === '}') break
    index++
  }
  return index
}

function isJwt(candidate: string): boolean {
  if (!candidate.startsWith('eyJ')) return false
  const firstDot = candidate.indexOf('.', 3)
  if (firstDot <= 3) return false
  const secondDot = candidate.indexOf('.', firstDot + 1)
  if (secondDot <= firstDot + 1) return false
  const tail = candidate.slice(secondDot + 1)
  return /^[A-Za-z0-9_-]+\.*$/.test(tail)
}

function isPlatformToken(candidate: string): boolean {
  if (isJwt(candidate)) return true
  if ((candidate.startsWith('sk-') || candidate.startsWith('sf-')) && candidate.length >= 11) return true
  if ((candidate.startsWith('ghp_') || candidate.startsWith('gho_') || candidate.startsWith('ghu_') || candidate.startsWith('ghs_') || candidate.startsWith('ghr_')) && candidate.length >= 12) return true
  if (candidate.startsWith('github_pat_') && candidate.length > 'github_pat_'.length) return true
  if ((candidate.startsWith('xoxb-') || candidate.startsWith('xoxa-') || candidate.startsWith('xoxp-') || candidate.startsWith('xoxr-') || candidate.startsWith('xoxs-')) && candidate.length >= 13) return true
  if (candidate.startsWith('AIza') && candidate.length >= 12) return true
  if (candidate.startsWith('AKIA') && candidate.length >= 12) return true
  return false
}

/** Redacts credentials in one left-to-right pass before any preview truncation. */
export function redactErrorDetails(text: string): string {
  let pieces: string[] = []
  let pieceCount = 0
  let copiedThrough = 0
  let i = 0
  const redact = (start: number, end: number) => {
    if (end <= start || start < copiedThrough) return
    if (pieceCount === 0) pieces = new Array(Math.ceil(text.length / 2) + 1)
    pieces[pieceCount++] = text.slice(copiedThrough, start)
    pieces[pieceCount++] = REDACTED
    copiedThrough = end
  }

  while (i < text.length) {
    const char = text[i]

    if (isAsciiLetter(char) && (i === 0 || !isWordChar(text[i - 1]))) {
      let wordEnd = i + 1
      while (wordEnd < text.length && isWordChar(text[wordEnd])) wordEnd++

      if (text.slice(wordEnd, wordEnd + 3) === '://') {
        const authorityStart = wordEnd + 3
        let authorityEnd = authorityStart
        while (authorityEnd < text.length && text[authorityEnd] !== ' ' && text[authorityEnd] !== '\t' && text[authorityEnd] !== '\r' && text[authorityEnd] !== '\n' && text[authorityEnd] !== '/' && text[authorityEnd] !== '?' && text[authorityEnd] !== '#') authorityEnd++
        let at = -1
        for (let cursor = authorityStart; cursor < authorityEnd; cursor++) if (text[cursor] === '@') at = cursor
        if (at >= authorityStart) redact(authorityStart, at)
        i = authorityEnd
        continue
      }

      const delimiter = text[wordEnd] === ':' || text[wordEnd] === '=' ? wordEnd : -1
      if (delimiter >= 0) {
        const name = text.slice(i, wordEnd)
        const queryKey = name.length === 3 && name.toLowerCase() === 'key' && (text[i - 1] === '?' || text[i - 1] === '&')
        const credential = queryKey || isCredentialField(name)
        if (!credential) {
          i = delimiter + 1
          continue
        }
        const loweredName = name.toLowerCase()
        const normalizedName = loweredName.includes('.') || loweredName.includes('-') ? loweredName.replace(/[.-]/g, '_') : loweredName
        let valueStart = delimiter + 1
        while (valueStart < text.length && (text[valueStart] === ' ' || text[valueStart] === '\t' || text[valueStart] === '\r' || text[valueStart] === '\n')) valueStart++
        const nestedEnd = (() => {
          let end = valueStart
          while (end < text.length && isWordChar(text[end])) end++
          return end
        })()
        let nestedDelimiter = nestedEnd
        while (nestedDelimiter < text.length && (text[nestedDelimiter] === ' ' || text[nestedDelimiter] === '\t')) nestedDelimiter++
        const nestedField = !normalizedName.endsWith('_cookie') && normalizedName !== 'cookie'
          && nestedEnd > valueStart && (text[nestedDelimiter] === ':' || text[nestedDelimiter] === '=')
        if (credential && !nestedField) {
          let actualValueStart = valueStart
          if (normalizedName === 'authorization') {
            let schemeEnd = actualValueStart
            while (schemeEnd < text.length && isAsciiLetter(text[schemeEnd])) schemeEnd++
            const scheme = text.slice(actualValueStart, schemeEnd).toLowerCase()
            if (scheme === 'bearer' || scheme === 'basic' || scheme === 'token') {
              actualValueStart = schemeEnd
              while (actualValueStart < text.length && (text[actualValueStart] === ' ' || text[actualValueStart] === '\t')) actualValueStart++
            }
          }
          const valueEnd = normalizedName === 'cookie' || normalizedName.endsWith('_cookie')
            ? (() => { let end = actualValueStart; while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end++; return end })()
            : text[actualValueStart] === '"' || text[actualValueStart] === "'" || (text[actualValueStart] === '\\' && (text[actualValueStart + 1] === '"' || text[actualValueStart + 1] === "'"))
              ? readQuotedEnd(text, actualValueStart)
              : readUnquotedEnd(text, actualValueStart)
          if (valueEnd > actualValueStart && !isDiagnosticValue(text, actualValueStart, valueEnd)) {
            redact(actualValueStart, valueEnd)
            i = valueEnd
            continue
          }
        }
        i = delimiter + 1
        continue
      }

      const candidate = text.slice(i, wordEnd)
      if (isPlatformToken(candidate)) {
        redact(i, wordEnd)
        i = wordEnd
        continue
      }
      if (candidate.toLowerCase() === 'bearer') {
        let valueStart = wordEnd
        while (valueStart < text.length && (text[valueStart] === ' ' || text[valueStart] === '\t')) valueStart++
        const valueEnd = readUnquotedEnd(text, valueStart)
        if (valueEnd > valueStart) redact(valueStart, valueEnd)
        i = valueEnd
        continue
      }
      i = wordEnd
      continue
    }

    const quotedStart = char === '"' || char === "'" ? i : char === '\\' && (text[i + 1] === '"' || text[i + 1] === "'") ? i + 1 : -1
    if (quotedStart >= 0) {
      if ((char === '"' || char === "'") && isWordChar(text[i - 1])) {
        i++
        continue
      }
      if ((char === '"' || char === "'") && text[i - 1] === '\\' && (text[i + 1] === ',' || text[i + 1] === '}')) {
        i++
        continue
      }
      const escapedQuoteStart = char === '\\' || text[i - 1] === '\\'
        ? i - (char === '\\' ? 0 : 1)
        : quotedStart
      const quotedEnd = readQuotedEnd(text, escapedQuoteStart)
      let delimiter = quotedEnd
      if (char === '\\' && text[quotedEnd] === '\\') delimiter++
      while (delimiter < text.length && (text[delimiter] === ' ' || text[delimiter] === '\t')) delimiter++
      if (text[delimiter] === ':' || text[delimiter] === '=') {
        const name = text.slice(quotedStart + 1, quotedEnd - (char === '\\' ? 2 : 1))
        let valueStart = delimiter + 1
        while (valueStart < text.length && (text[valueStart] === ' ' || text[valueStart] === '\t' || text[valueStart] === '\r' || text[valueStart] === '\n')) valueStart++
        if (isCredentialField(name)) {
          const valueEnd = text[valueStart] === '"' || text[valueStart] === "'" || (text[valueStart] === '\\' && (text[valueStart + 1] === '"' || text[valueStart + 1] === "'"))
            ? readQuotedEnd(text, valueStart)
            : readUnquotedEnd(text, valueStart)
          if (valueEnd > valueStart && !isDiagnosticValue(text, valueStart, valueEnd)) {
            redact(valueStart, valueEnd)
            i = valueEnd
            continue
          }
        }
        i = delimiter + 1
        continue
      }
      i = text[i - 1] === ':' || text[i - 1] === '=' ? i + 1 : quotedEnd
      continue
    }

    i++
  }
  pieces[pieceCount++] = text.slice(copiedThrough)
  pieces.length = pieceCount
  return pieces.join('')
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
