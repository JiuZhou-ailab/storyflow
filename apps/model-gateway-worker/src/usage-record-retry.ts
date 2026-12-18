// input: Failed model-gateway usage registration context and optional Cloudflare Queue producer
// output: Durable retry queue enqueue with sanitized reconciliation logs and backend metrics
// pos: Failure-only fallback path in model-gateway-worker; never alters happy-path registration or replays upstream calls

import {
  normalizeBillingModelName,
  type QueueProducerLike,
  type UsageRecordRetryKind,
  type UsageRecordRetryMessage,
} from '../../../packages/shared/src/billing'
import { writeBackendMetric, type MetricsEnv } from '../../../packages/shared/src/backend-metrics'

const TRANSIENT_QUEUE_ERROR_RE = /overloaded|rate limit|too many requests|429|503|temporar|unavailable|network connection lost|timeout|timed out|canceled|cancelled|reset/i
const ALLOWED_ERROR_NAMES = new Set(['TypeError', 'RangeError', 'SyntaxError', 'TimeoutError', 'AbortError'])

export interface UsageRecordFailureLogContext {
  user: string
  model_call_id: string | null
  billing_tier: 'paid' | 'free' | 'canary'
  receipt_id: string | null
}

export interface HandleUsageRecordFailureInput {
  queue: QueueProducerLike<UsageRecordRetryMessage> | undefined
  metrics: MetricsEnv['METRICS']
  billingConfigured: boolean
  paidUsageId: string | undefined
  stableUsageId: string
  subject: string
  model: string
  billingReceiptId: string | null
  logContext: UsageRecordFailureLogContext
  reason: string
  retryExhausted: boolean
  recordedAt: number
}

export function classifyQueueFailureReason(error: unknown): string {
  // Only emit fixed categories. Queue error messages and custom names can carry unexpected payloads.
  try {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    if (TRANSIENT_QUEUE_ERROR_RE.test(message)) return 'transient_queue'
    const name = error instanceof Error ? error.name : ''
    if (ALLOWED_ERROR_NAMES.has(name)) return name
  } catch {
    // An unreadable queue error must never replace the upstream response.
  }
  return 'queue_error'
}

export async function handleUsageRecordFailure(input: HandleUsageRecordFailureInput): Promise<boolean> {
  const {
    queue,
    metrics,
    billingConfigured,
    paidUsageId,
    stableUsageId,
    subject,
    model,
    billingReceiptId,
    logContext,
    reason,
    retryExhausted,
    recordedAt,
  } = input
  const kind: UsageRecordRetryKind = paidUsageId ? 'paid' : 'uncharged'

  const normalizedModel = normalizeBillingModelName(model)

  if (billingConfigured && queue && reason !== 'sqlite_error' && normalizedModel) {
    const message: UsageRecordRetryMessage = {
      version: 1,
      kind,
      usageId: stableUsageId,
      subject,
      model: normalizedModel,
      receiptId: billingReceiptId,
      billingTier: logContext.billing_tier,
      modelCallId: logContext.model_call_id,
      ...(logContext.receipt_id && logContext.receipt_id !== billingReceiptId
        ? { logReceiptId: logContext.receipt_id }
        : {}),
      recordedAt,
      enqueuedAt: Date.now(),
    }
    try {
      await queue.send(message)
      console.warn({
        event: 'wallet_usage_record_queued',
        usage_id: paidUsageId ?? null,
        retry_usage_id: stableUsageId,
        model,
        ...logContext,
        reason,
        retry_exhausted: retryExhausted,
      })
      writeBackendMetric(metrics, {
        event: 'billing_usage_retry',
        service: 'model-gateway',
        outcome: 'retry',
        subject,
        modelOrOp: model,
        billingTier: logContext.billing_tier,
        routeOrKind: kind,
        errorCode: reason,
        extraTag: 'queued',
        rowsOrAttempts: retryExhausted ? 2 : 1,
      })
      return true
    } catch (queueError) {
      const queueErrorReason = classifyQueueFailureReason(queueError)
      writeBackendMetric(metrics, {
        event: 'billing_usage_retry',
        service: 'model-gateway',
        outcome: 'error',
        subject,
        modelOrOp: model,
        billingTier: logContext.billing_tier,
        routeOrKind: kind,
        errorCode: 'wallet_usage_record_queue_failed',
        extraTag: queueErrorReason,
        rowsOrAttempts: retryExhausted ? 2 : 1,
      })
      console.error({
        error: 'wallet_usage_record_failed',
        usage_id: paidUsageId ?? null,
        retry_usage_id: stableUsageId,
        model,
        ...logContext,
        reason,
        retry_exhausted: retryExhausted,
        queue_error: queueErrorReason,
      })
      return false
    }
  }

  // Registration failure cannot undo an already-forwarded model request.
  console.error({
    error: 'wallet_usage_record_failed',
    usage_id: paidUsageId ?? null,
    model,
    ...logContext,
    reason,
    retry_exhausted: retryExhausted,
  })
  return false
}
