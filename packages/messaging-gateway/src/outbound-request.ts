import { setTimeout as sleep } from 'node:timers/promises'
import { AsyncLocalStorage } from 'node:async_hooks'
import { EditRejectedError, type PlatformAdapter } from './types'

// Lark's generated methods don't forward AbortSignal to their HTTP client.
// Scope it to one adapter call, including any asynchronous token lookup.
const signals = new AsyncLocalStorage<{
  signal: AbortSignal
  timeoutMs: number
  retryable: boolean
  attempt: number
  /** The SDK can swallow token errors before attempting the message request. */
  tokenRequestFailed: boolean
  /** Set only after the message-create HTTP request returns successfully. */
  messageSent: boolean
}>()
export function outboundSignal(): AbortSignal | undefined {
  return signals.getStore()?.signal
}

/** Record a token lookup failure without attaching metadata to an SDK error. */
export function markOutboundTokenRequestFailed(): void {
  const scope = signals.getStore()
  if (scope) scope.tokenRequestFailed = true
}

/** Record a successful message-create response in the current request scope. */
export function markOutboundMessageSent(): void {
  const scope = signals.getStore()
  if (scope) scope.messageSent = true
}

export class OutboundTimeout extends Error {}

export function isOutboundTimeout(error: unknown): boolean {
  if (error instanceof OutboundTimeout) return true
  if (!(error instanceof Error)) return false
  return error.name === 'TimeoutError' || /\b(?:timeout|timed out|ETIMEDOUT)\b/i.test(error.message)
}

export type OutboundAdapter = Pick<PlatformAdapter,
  'capabilities' | 'sendText' | 'editMessage' | 'sendButtons' | 'sendTyping' | 'sendFile'
>

// Each HTTP call in a composite operation gets a fresh deadline, including
// authentication. Cancellation of the binding still covers the whole chain.
export function outboundHttp<T>(send: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  const scope = signals.getStore()
  if (!scope) return send()
  return withDeadline('HTTP request', scope.timeoutMs, scope.signal, send)
}

const MAX_RETRY_AFTER_MS = 10_000
export const DEFAULT_EDIT_INTERVAL_MS = 3500

/**
 * The Lark SDK accepts a retry-after header as a string. Invalid values must
 * not turn into a retry with an unusable delay, and card fallback must make the
 * same decision as the retry path.
 */
function retryDelayMs(retryAfterMs: number | undefined, fallbackMs: number): number {
  return retryAfterMs ?? fallbackMs
}

function canWaitForRetry(retryAfterMs: number | undefined, fallbackMs: number): boolean {
  const delay = retryDelayMs(retryAfterMs, fallbackMs)
  return Number.isFinite(delay) && delay >= 0 && delay <= MAX_RETRY_AFTER_MS
}

async function withDeadline<T>(
  operation: string, timeoutMs: number, parent: AbortSignal, send: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  parent.throwIfAborted()
  const controller = new AbortController()
  const cancel = () => controller.abort(parent.reason)
  parent.addEventListener('abort', cancel, { once: true })
  const { signal } = controller
  const deadline = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const timer = setTimeout(() => {
    controller.abort(new OutboundTimeout(`${operation} timed out after ${timeoutMs}ms`))
  }, timeoutMs)
  try {
    return await Promise.race([send(signal), deadline])
  } finally {
    clearTimeout(timer)
    parent.removeEventListener('abort', cancel)
  }
}

export async function waitForRetry(
  error: unknown, retryAfterMs: number | undefined, signal: AbortSignal, fallbackMs = DEFAULT_EDIT_INTERVAL_MS,
): Promise<void> {
  const delay = retryDelayMs(retryAfterMs, fallbackMs)
  if (!canWaitForRetry(retryAfterMs, fallbackMs)) throw error
  await sleep(delay, undefined, { signal })
}

// Avoid a Lark plain-text fallback during retries or after a hard stop.
export function skipCardFallback(error: unknown): boolean {
  const outcome = classifyError(error)
  const scope = signals.getStore()
  const definitelyUndelivered = isDefinitelyUndeliveredCard(error)
  // The SDK catches token lookup failures and then attempts the message call
  // without a token. The request scope is the only reliable place to retain
  // that fact without mutating an SDK error object shared by concurrent calls.
  if (scope?.tokenRequestFailed && !scope.messageSent) return false
  // A timeout or ordinary disconnect leaves delivery unknown. Connection
  // failures that prove no socket was established are card-specific definite
  // failures and may safely use the plain-text fallback.
  // A card-specific definite failure only overrides the generic policy when
  // the shared classifier has no delivery outcome. Existing rejected,
  // forbidden and rate-limited paths keep their one-retry/fallback semantics.
  if (outcome.kind === 'unknown' && definitelyUndelivered) return false
  if (isOutboundTimeout(error) || outcome.kind === 'unknown') return true
  if (outcome.kind === 'rate-limited' && !canWaitForRetry(outcome.retryAfterMs, DEFAULT_EDIT_INTERVAL_MS)) {
    return false
  }
  // Retryable card requests get one silent retry. If that retry also fails,
  // fall back to a plain message so approvals and plans remain visible.
  return !!scope && scope.retryable && scope.attempt === 0
    && (outcome.kind === 'rate-limited' || outcome.kind === 'rejected')
}

export function boundedAdapter(
  adapter: PlatformAdapter, timeoutMs: number, lifetime = new AbortController().signal,
): OutboundAdapter {
  async function request<T>(
    operation: string, send: () => Promise<T>, retryable = false, attempt = 0,
  ): Promise<T> {
    lifetime.throwIfAborted()
    const run = (signal: AbortSignal) => signals.run({
      signal,
      timeoutMs,
      retryable,
      attempt,
      tokenRequestFailed: false,
      messageSent: false,
    }, send)
    try {
      const result = adapter.perRequestTimeout
        ? await run(lifetime)
        : await withDeadline(operation, timeoutMs, lifetime, run)
      lifetime.throwIfAborted()
      return result
    } catch (error) {
      if (!retryable) throw error
      const outcome = classifyError(error)
      if (outcome.kind === 'rate-limited') {
        if (attempt > 0) throw error
        await waitForRetry(error, outcome.retryAfterMs, lifetime)
      } else if (outcome.kind !== 'rejected') throw error
      if (attempt > 0) throw error
      return request(operation, send, retryable, attempt + 1)
    }
  }

  return {
    capabilities: adapter.capabilities,
    sendText: (...args) => request('sendText', () => adapter.sendText(...args), true),
    editMessage: (...args) => request('editMessage', () => adapter.editMessage(...args)),
    sendButtons: (...args) => request('sendButtons', () => adapter.sendButtons(...args), true),
    sendTyping: (...args) => request('sendTyping', () => adapter.sendTyping(...args)),
    sendFile: (...args) => request('sendFile', () => adapter.sendFile(...args), true),
  }
}

export function classifyError(err: unknown):
  | { kind: 'unchanged' | 'rejected' | 'forbidden' | 'unknown' }
  | { kind: 'rate-limited'; retryAfterMs: number | undefined } {
  if (isOutboundTimeout(err)) return { kind: 'unknown' }
  const error = err as {
    error_code?: number
    status?: number
    response?: { status?: number; headers?: Record<string, string | number | undefined> }
    parameters?: { retry_after?: number }
    description?: string
    message?: string
  } | null
  const code = error?.error_code ?? error?.status ?? error?.response?.status
  const description = error?.description ?? error?.message ?? ''
  if (code === 403) return { kind: 'forbidden' }
  if (/message is not modified/i.test(description)) return { kind: 'unchanged' }
  if (code === 429 || /\b429\b|too many requests/i.test(description)) {
    const headers = error?.response?.headers
    const headerValue = headers?.['retry-after'] ?? headers?.['Retry-After']
      ?? headers?.['x-ogw-ratelimit-reset'] ?? headers?.['X-Ogw-Ratelimit-Reset']
    const seconds = error?.parameters?.retry_after ?? headerValue
      ?? /retry after (\d+(?:\.\d+)?)/i.exec(description)?.[1]
    return { kind: 'rate-limited', retryAfterMs: seconds === undefined ? undefined : Number(seconds) * 1000 }
  }
  if (
    err instanceof EditRejectedError ||
    code === 400 || code === 404 ||
    description === 'Not connected' || description === 'WhatsApp worker is not running' ||
    /message to edit not found|message can't be edited/i.test(description)
  ) return { kind: 'rejected' }
  return { kind: 'unknown' }
}

/**
 * Card creation has a narrower safe-fallback policy than ordinary sends and
 * edits. Keep this classification private to skipCardFallback so a transport
 * error still takes the unknown-result edit recovery path in Renderer.
 */
function isDefinitelyUndeliveredCard(error: unknown): boolean {
  const value = error as {
    code?: string | number
    status?: number | string
    response?: { status?: number | string }
    cause?: { code?: string | number; message?: string }
    message?: string
  } | null
  const transportCode = value?.code ?? value?.cause?.code
  const transportText = `${value?.message ?? ''} ${value?.cause?.message ?? ''}`
  if (typeof transportCode === 'string'
    && /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN)$/.test(transportCode)) return true
  if (/(?:\bECONNREFUSED\b|\bENOTFOUND\b|\bEAI_AGAIN\b)/.test(transportText)) return true

  const rawStatus = value?.status ?? value?.response?.status
  const status = typeof rawStatus === 'string' && /^\d+$/.test(rawStatus)
    ? Number(rawStatus) : rawStatus
  return typeof status === 'number'
    && status >= 400 && status < 500 && status !== 408 && status !== 429
}
