// input: Cloudflare Queue batches of failed model-gateway usage registration events and D1 replay callbacks
// output: Idempotent, D1-overload-aware usage registration replay with bounded backoff and sanitized reconciliation logs
// pos: Queue transport & scheduling layer for failure-only usage registration recovery (#306), decoupled from SQL in billing.ts

import { writeBackendMetric, type MetricsEnv } from '../../../packages/shared/src/backend-metrics'
import {
  normalizeBillingModelName,
  type QueueBatchLike,
  type QueueMessageLike,
  type UsageRecordRetryMessage,
} from '../../../packages/shared/src/billing'

export const USAGE_RECORD_RETRY_QUEUE_NAME = 'storyflow-usage-record-retry'
export const USAGE_RECORD_RETRY_MAX_RETRIES = 10
export const USAGE_RECORD_RETRY_BATCH_BUDGET_MS = 25_000
// ~3 hours cumulative coverage across 10 retries so D1/RPC outages outlasting the 20m LATE_HEADERS window still recover.
export const USAGE_RECORD_RETRY_DELAYS_SECONDS = [10, 30, 60, 120, 300, 600, 900, 1800, 3600, 3600] as const

const VALID_USAGE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const VALID_RECEIPT_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._~-]{0,127}$/
const VALID_UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/

export type UsageRecordReplayResult =
  | { outcome: 'recorded'; status: 'pending' | 'unconfirmed' }
  | { outcome: 'already_recorded'; status: string }
  | { outcome: 'expired'; status: 'unconfirmed' }
  | { outcome: 'conflict'; status: string; reason: 'duplicate_receipt' | 'state_conflict' }
  | { outcome: 'missing' }

export interface UsageRecordRetryRunner {
  metrics?: MetricsEnv['METRICS']
  maxRetries?: number
  batchBudgetMs?: number
  replay(message: UsageRecordRetryMessage): Promise<UsageRecordReplayResult>
  isRetryableD1Error(error: unknown): boolean
  isNonRetryableSqliteError(error: unknown): boolean
}

export function isUsageRecordRetryQueue(queueName: string): boolean {
  return queueName === USAGE_RECORD_RETRY_QUEUE_NAME
    || queueName.startsWith(`${USAGE_RECORD_RETRY_QUEUE_NAME}-`)
}

export function isValidUsageId(value: unknown): value is string {
  return typeof value === 'string' && VALID_USAGE_ID_RE.test(value)
}

export function normalizeUsageRecordRetryMessage(raw: unknown): UsageRecordRetryMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.version !== 1) return null

  const kind = record.kind
  if (kind !== 'paid' && kind !== 'uncharged') return null

  const rawTier = record.billingTier
  if (rawTier !== 'paid' && rawTier !== 'free' && rawTier !== 'canary') return null
  if (kind === 'paid' && rawTier !== 'paid') return null
  if (kind === 'uncharged' && rawTier === 'paid') return null
  const billingTier = rawTier

  const usageId = typeof record.usageId === 'string' ? record.usageId.trim() : ''
  const subject = typeof record.subject === 'string' ? record.subject.trim() : ''
  const model = normalizeBillingModelName(record.model)
  if (!VALID_USAGE_ID_RE.test(usageId)) return null
  if (!subject || subject.length > 256 || CONTROL_CHARS_RE.test(subject)) return null
  if (!model) return null

  let receiptId: string | null
  if (record.receiptId === null) {
    receiptId = null
  } else if (typeof record.receiptId === 'string' && VALID_RECEIPT_ID_RE.test(record.receiptId)) {
    receiptId = record.receiptId
  } else {
    return null
  }

  const modelCallId = typeof record.modelCallId === 'string' && VALID_UUID_V4_RE.test(record.modelCallId)
    ? record.modelCallId
    : null
  const logReceiptId = typeof record.logReceiptId === 'string' && VALID_RECEIPT_ID_RE.test(record.logReceiptId)
    ? record.logReceiptId
    : undefined

  const recordedAt = typeof record.recordedAt === 'number' && Number.isFinite(record.recordedAt) && record.recordedAt >= 0
    ? record.recordedAt
    : undefined
  const enqueuedAt = typeof record.enqueuedAt === 'number' && Number.isFinite(record.enqueuedAt) && record.enqueuedAt >= 0
    ? record.enqueuedAt
    : undefined
  if (recordedAt === undefined || enqueuedAt === undefined) return null

  return {
    version: 1,
    kind,
    usageId,
    subject,
    model,
    receiptId,
    billingTier,
    modelCallId,
    ...(logReceiptId !== undefined ? { logReceiptId } : {}),
    recordedAt,
    enqueuedAt,
  }
}

export function usageRecordRetryDelaySeconds(attempts: number): number {
  const index = Math.max(0, Math.min(USAGE_RECORD_RETRY_DELAYS_SECONDS.length - 1, Math.floor(attempts) - 1))
  return USAGE_RECORD_RETRY_DELAYS_SECONDS[index]!
}

function logFields(message: UsageRecordRetryMessage, attempts: number) {
  return {
    usage_id: message.usageId,
    receipt_id: message.logReceiptId ?? message.receiptId,
    user: message.subject,
    model_call_id: message.modelCallId,
    model: message.model,
    billing_tier: message.billingTier,
    kind: message.kind,
    attempts,
  }
}

function extractSafeInvalidLogFields(raw: unknown): {
  usage_id: string | null
  receipt_id: string | null
  model_call_id: string | null
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { usage_id: null, receipt_id: null, model_call_id: null }
  }
  const record = raw as Record<string, unknown>
  const usageId = typeof record.usageId === 'string' && VALID_USAGE_ID_RE.test(record.usageId.trim())
    ? record.usageId.trim()
    : null
  const logReceiptId = typeof record.logReceiptId === 'string' && VALID_RECEIPT_ID_RE.test(record.logReceiptId)
    ? record.logReceiptId
    : null
  const receiptId = typeof record.receiptId === 'string' && VALID_RECEIPT_ID_RE.test(record.receiptId)
    ? record.receiptId
    : null
  const modelCallId = typeof record.modelCallId === 'string' && VALID_UUID_V4_RE.test(record.modelCallId)
    ? record.modelCallId
    : null
  return {
    usage_id: usageId,
    receipt_id: logReceiptId ?? receiptId,
    model_call_id: modelCallId,
  }
}

export async function runUsageRecordRetryBatch(
  batch: QueueBatchLike<UsageRecordRetryMessage>,
  runner: UsageRecordRetryRunner,
): Promise<void> {
  if (batch.messages.length === 0) return

  type GroupedItem = {
    body: UsageRecordRetryMessage
    primary: QueueMessageLike<UsageRecordRetryMessage>
    duplicates: QueueMessageLike<UsageRecordRetryMessage>[]
  }

  const items: GroupedItem[] = []
  const seen = new Map<string, GroupedItem>()

  for (const message of batch.messages) {
    const body = normalizeUsageRecordRetryMessage(message.body)
    if (!body) {
      console.error({
        error: 'wallet_usage_record_retry_invalid_message',
        message_id: message.id,
        attempts: message.attempts,
        ...extractSafeInvalidLogFields(message.body),
      })
      writeBackendMetric(runner.metrics, {
        event: 'billing_usage_retry',
        service: 'auth-broker',
        outcome: 'error',
        errorCode: 'wallet_usage_record_retry_invalid_message',
        rowsOrAttempts: message.attempts,
      })
      message.ack()
      continue
    }
    const dedupKey = `${body.kind}\0${body.usageId}\0${body.subject}\0${body.receiptId ?? ''}`
    const existing = seen.get(dedupKey)
    if (existing) {
      existing.duplicates.push(message)
      continue
    }
    const item: GroupedItem = { body, primary: message, duplicates: [] }
    seen.set(dedupKey, item)
    items.push(item)
  }

  if (items.length === 0) return

  const maxRetries = runner.maxRetries ?? USAGE_RECORD_RETRY_MAX_RETRIES
  const budgetMs = runner.batchBudgetMs ?? USAGE_RECORD_RETRY_BATCH_BUDGET_MS
  const deadline = Date.now() + budgetMs

  const finishItem = (item: GroupedItem, action: 'ack' | { retryDelaySeconds: number }) => {
    if (action === 'ack') {
      item.primary.ack()
    } else {
      item.primary.retry({ delaySeconds: action.retryDelaySeconds })
    }
    for (const duplicate of item.duplicates) {
      duplicate.ack()
    }
  }

  const deferItem = (item: GroupedItem, reason: string, fixedDelaySeconds?: number) => {
    const delaySeconds = fixedDelaySeconds ?? usageRecordRetryDelaySeconds(item.primary.attempts)
    const exhausted = item.primary.attempts > maxRetries
    if (exhausted) {
      console.error({
        error: 'wallet_usage_record_retry_exhausted',
        ...logFields(item.body, item.primary.attempts),
        reason,
      })
      writeBackendMetric(runner.metrics, {
        event: 'billing_usage_retry',
        service: 'auth-broker',
        outcome: 'error',
        subject: item.body.subject,
        modelOrOp: item.body.model,
        billingTier: item.body.billingTier,
        routeOrKind: item.body.kind,
        errorCode: 'wallet_usage_record_retry_exhausted',
        extraTag: reason,
        rowsOrAttempts: item.primary.attempts,
      })
    } else {
      console.warn({
        event: 'wallet_usage_record_retry_deferred',
        ...logFields(item.body, item.primary.attempts),
        delay_seconds: delaySeconds,
        reason,
      })
      writeBackendMetric(runner.metrics, {
        event: 'billing_usage_retry',
        service: 'auth-broker',
        outcome: 'retry',
        subject: item.body.subject,
        modelOrOp: item.body.model,
        billingTier: item.body.billingTier,
        routeOrKind: item.body.kind,
        errorCode: reason,
        extraTag: 'deferred',
        rowsOrAttempts: item.primary.attempts,
      })
    }
    finishItem(item, { retryDelaySeconds: delaySeconds })
  }

  let yieldedOnOverload = false
  // Process sequentially so recovery never amplifies D1 write contention during or right after overload.
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const isFinalAttempt = item.primary.attempts > maxRetries

    if (yieldedOnOverload && !isFinalAttempt) {
      deferItem(item, 'transient_d1')
      continue
    }
    if (Date.now() >= deadline && !isFinalAttempt) {
      deferItem(item, 'batch_budget_exhausted', USAGE_RECORD_RETRY_DELAYS_SECONDS[0])
      continue
    }

    const startedAt = Date.now()
    try {
      const result = await runner.replay(item.body)
      const d1Ms = Math.max(0, Date.now() - startedAt)
      const queueDelayMs = Math.max(0, startedAt - item.body.enqueuedAt)
      if (result.outcome === 'recorded' || result.outcome === 'already_recorded') {
        if (result.outcome === 'recorded') {
          console.log({
            event: 'wallet_usage_record_recovered',
            ...logFields(item.body, item.primary.attempts),
            status: result.status,
            queue_delay_ms: queueDelayMs,
          })
        }
        writeBackendMetric(runner.metrics, {
          event: 'billing_usage_retry',
          service: 'auth-broker',
          outcome: 'ok',
          subject: item.body.subject,
          modelOrOp: item.body.model,
          billingTier: item.body.billingTier,
          routeOrKind: item.body.kind,
          extraTag: result.outcome,
          totalMs: d1Ms,
          d1Ms,
          rowsOrAttempts: item.primary.attempts,
          extraMs: queueDelayMs,
        })
        finishItem(item, 'ack')
        continue
      }

      if (result.outcome === 'expired') {
        console.warn({
          event: 'wallet_usage_record_retry_expired',
          ...logFields(item.body, item.primary.attempts),
          status: result.status,
          reason: 'late_headers',
        })
        writeBackendMetric(runner.metrics, {
          event: 'billing_usage_retry',
          service: 'auth-broker',
          outcome: 'ok',
          subject: item.body.subject,
          modelOrOp: item.body.model,
          billingTier: item.body.billingTier,
          routeOrKind: item.body.kind,
          extraTag: 'expired_late_headers',
          totalMs: d1Ms,
          d1Ms,
          rowsOrAttempts: item.primary.attempts,
          extraMs: queueDelayMs,
        })
        finishItem(item, 'ack')
        continue
      }

      const errorCode = result.outcome === 'missing'
        ? 'wallet_usage_record_retry_missing'
        : 'wallet_usage_record_retry_conflict'
      console.error({
        error: errorCode,
        ...logFields(item.body, item.primary.attempts),
        ...(result.outcome === 'conflict' ? { status: result.status, reason: result.reason } : { reason: 'usage_row_missing' }),
      })
      writeBackendMetric(runner.metrics, {
        event: 'billing_usage_retry',
        service: 'auth-broker',
        outcome: 'error',
        subject: item.body.subject,
        modelOrOp: item.body.model,
        billingTier: item.body.billingTier,
        routeOrKind: item.body.kind,
        errorCode,
        extraTag: result.outcome === 'conflict' ? result.reason : 'missing',
        totalMs: d1Ms,
        d1Ms,
        rowsOrAttempts: item.primary.attempts,
      })
      finishItem(item, 'ack')
    } catch (error) {
      if (runner.isNonRetryableSqliteError(error)) {
        console.error({
          error: 'wallet_usage_record_retry_failed',
          ...logFields(item.body, item.primary.attempts),
          reason: 'sqlite_error',
        })
        writeBackendMetric(runner.metrics, {
          event: 'billing_usage_retry',
          service: 'auth-broker',
          outcome: 'error',
          subject: item.body.subject,
          modelOrOp: item.body.model,
          billingTier: item.body.billingTier,
          routeOrKind: item.body.kind,
          errorCode: 'wallet_usage_record_retry_failed',
          extraTag: 'sqlite_error',
          rowsOrAttempts: item.primary.attempts,
        })
        finishItem(item, 'ack')
        continue
      }

      const transientD1 = runner.isRetryableD1Error(error)
      deferItem(item, transientD1 ? 'transient_d1' : 'd1_error')
      if (transientD1) {
        yieldedOnOverload = true
      }
    }
  }
}
