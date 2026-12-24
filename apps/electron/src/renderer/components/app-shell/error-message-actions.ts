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

/** Redact before truncating so a secret crossing the preview boundary stays hidden. */
export function redactErrorDetails(text: string): string {
  return text
    .replace(/(\b(?:bearer|basic)\s+)[^\s"',;]+/gi, '$1[redacted]')
    .replace(/(["']?\b(?:authorization|(?:x[-_])?api[-_]?key|(?:access[-_]|refresh[-_]|auth[-_])?token|password|(?:client[-_])?secret|cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&"']+)/gi, '$1[redacted]')
    .replace(/\bsk-[\w-]{8,}/g, '[redacted]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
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
