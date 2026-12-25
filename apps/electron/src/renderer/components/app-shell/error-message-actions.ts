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

// Match the whole quoted value, including values inside a serialized JSON string.
// Match a stable credential core instead of an unbounded, backtracking prefix.
// The one-character lookbehind still covers names such as MY_API_KEY and
// 2nd_api_key while leaving ordinary prose readable.
const credentialField = /(?:(?<![A-Za-z])(?:authorization|api[-_ ]?key(?: provided)?|(?:access|refresh|id|session|auth)[-_]?token|token|(?:client[-_]?)?secret(?:[-_](?:access[-_])?key)?|passw(?:or)?d|pwd|cookie)|[?&]key)\\?["']?\s*[:=]\s*/gi
const credentialValue = /\\"(?:[^"\\]|\\(?!"))*\\"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&"']+/y

function redactUrlCredentials(text: string): string {
  const scheme = /\b[a-z][\w+.-]{1,30}:\/\//gi
  let result = ''
  let end = 0
  for (const match of text.matchAll(scheme)) {
    const start = match.index + match[0].length
    let cursor = start
    while (cursor < text.length) {
      const char = text[cursor]
      if (char === '@') {
        result += text.slice(end, start) + '[redacted]@'
        end = cursor + 1
        break
      }
      if (char === '/' || char === '?' || char === '#' || /\s/.test(char)) break
      cursor++
    }
  }
  return result + text.slice(end)
}

/** Redact before truncating so a secret crossing the preview boundary stays hidden. */
export function redactErrorDetails(text: string): string {
  const safe = redactUrlCredentials(text)
    .replace(/(\bcookie\s*:\s*)[^\r\n]+/gi, '$1[redacted]')
    .replace(/(\b(?:bearer|basic)[ \t]+)(?!authentication\b|plan\b)[^\s"'\\,;]+/gi, '$1[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]')
    .replace(/\b(?:sk|sf)-[\w-]{8,}|\b(?:gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)[\w-]{8,}/g, '[redacted]')

  let result = ''
  let end = 0
  for (const match of safe.matchAll(credentialField)) {
    const start = match.index + match[0].length
    if (match.index < end) continue
    if (/^(token|secret)\s*:/i.test(match[0]) && /^(?:expected|expired|missing)\b/i.test(safe.slice(start))) continue
    const scheme = /^authorization/i.test(match[0]) ? /^(?:bearer|basic|token)\s+/i.exec(safe.slice(start)) : null
    credentialValue.lastIndex = start + (scheme?.[0].length ?? 0)
    if (!credentialValue.test(safe)) continue
    result += safe.slice(end, start) + '[redacted]'
    end = credentialValue.lastIndex
  }
  return result + safe.slice(end)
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
