// input: Payment dispatch queue batches, concurrency config, and claim/inspect callbacks
// output: Per-subject serialized, concurrency-bounded, retry-safe payment dispatch execution
// pos: Queue transport & scheduling layer decoupled from D1 ledger SQL in billing.ts
import { writeBackendMetric, type MetricsEnv } from '../../../packages/shared/src/backend-metrics'
import { WALLET_TIMEOUT_MS } from './wallet-provider'

export const DEFAULT_PAYMENT_DISPATCH_CONCURRENCY = 32
// Workers allows at most 6 simultaneous outbound connections per invocation; leave headroom for D1.
// Combine with [[queues.consumers]].max_concurrency (default 8) for 8 x 4 = 32 global concurrency.
export const MAX_WORKER_PAYMENT_DISPATCH_CONCURRENCY = 4
export const PAYMENT_QUEUE_BATCH_BUDGET_MS = 45_000
export const PAYMENT_QUEUE_RETRY_DELAYS_SECONDS = [5, 10, 20, 40, 60] as const

export interface PaymentDispatchMessage {
  version: 1
  usageId: string
  subject: string
  enqueuedAt: number
}

export interface QueueProducerLike<T> {
  send(body: T, options?: { delaySeconds?: number }): Promise<unknown>
}

export interface QueueMessageLike<T> {
  readonly id: string
  readonly attempts: number
  readonly body: T
  ack(): void
  retry(options?: { delaySeconds?: number }): void
}

export interface QueueBatchLike<T> {
  readonly queue: string
  readonly messages: readonly QueueMessageLike<T>[]
}

export interface PaymentDispatchConcurrencyEnv {
  PAYMENT_DISPATCH_CONCURRENCY?: string | number
}

export interface PaymentDispatchMissedState {
  chargeStatus: string
  chargeUnresolved: boolean
  userInFlight: boolean
  hasBinding: boolean
  activeSending: number
}

export interface PaymentDispatchRunner {
  maxGlobalConcurrency: number
  maxWorkerConcurrency?: number
  batchBudgetMs?: number
  claimAndDeduct(message: PaymentDispatchMessage, claimStartedAt: number): Promise<boolean>
  inspectMissedClaim(message: PaymentDispatchMessage, inspectedAt: number): Promise<PaymentDispatchMissedState | null>
  isRetryableError(error: unknown): boolean
}

export function resolvePaymentDispatchConcurrency(env: PaymentDispatchConcurrencyEnv): number {
  const raw = env.PAYMENT_DISPATCH_CONCURRENCY
  const parsed = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && /^\d+$/.test(raw.trim())
      ? Number(raw.trim())
      : NaN
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return DEFAULT_PAYMENT_DISPATCH_CONCURRENCY
  }
  return parsed
}

export function resolveWorkerPaymentConcurrency(globalConcurrency: number): number {
  return Math.min(Math.max(1, globalConcurrency), MAX_WORKER_PAYMENT_DISPATCH_CONCURRENCY)
}

export function normalizePaymentDispatchMessage(raw: unknown): PaymentDispatchMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const usageId = typeof record.usageId === 'string' ? record.usageId.trim() : ''
  const subject = typeof record.subject === 'string' ? record.subject.trim() : ''
  const enqueuedAt = typeof record.enqueuedAt === 'number' && Number.isFinite(record.enqueuedAt) && record.enqueuedAt >= 0
    ? record.enqueuedAt
    : undefined
  if (record.version !== 1 || !usageId || !subject || enqueuedAt === undefined) return null
  return { version: 1, usageId, subject, enqueuedAt }
}

export function paymentDispatchRetryDelaySeconds(attempts: number): number {
  const index = Math.max(0, Math.min(PAYMENT_QUEUE_RETRY_DELAYS_SECONDS.length - 1, Math.floor(attempts) - 1))
  return PAYMENT_QUEUE_RETRY_DELAYS_SECONDS[index]!
}

export async function enqueuePaymentDispatch(
  queue: QueueProducerLike<PaymentDispatchMessage> | undefined,
  metrics: MetricsEnv['METRICS'],
  usageId: string,
  subject: string,
  formatError: (error: unknown) => string,
): Promise<boolean> {
  if (!queue) return false
  try {
    await queue.send({
      version: 1,
      usageId,
      subject,
      enqueuedAt: Date.now(),
    })
    return true
  } catch (error) {
    console.warn({
      error: 'wallet_payment_dispatch_enqueue_failed',
      usage_id: usageId,
      subject,
      reason: formatError(error),
    })
    writeBackendMetric(metrics, {
      event: 'billing_payment',
      service: 'auth-broker',
      outcome: 'error',
      subject,
      modelOrOp: 'paymentDispatchEnqueue',
      routeOrKind: 'model_usage',
      errorCode: 'wallet_payment_dispatch_enqueue_failed',
      extraTag: 'queue',
    })
    return false
  }
}

type DispatchOutcome = 'done' | 'user_in_flight' | 'concurrency_limited' | 'race_released' | 'd1_retryable'

export async function runPaymentDispatchBatch(
  batch: QueueBatchLike<PaymentDispatchMessage>,
  runner: PaymentDispatchRunner,
): Promise<void> {
  if (batch.messages.length === 0) return

  type GroupedItem = {
    body: PaymentDispatchMessage
    primary: QueueMessageLike<PaymentDispatchMessage>
    duplicates: QueueMessageLike<PaymentDispatchMessage>[]
  }

  const lanesBySubject = new Map<string, GroupedItem[]>()
  const seenByUsage = new Map<string, GroupedItem>()

  for (const message of batch.messages) {
    const body = normalizePaymentDispatchMessage(message.body)
    if (!body) {
      console.error({
        error: 'wallet_payment_dispatch_invalid_message',
        message_id: message.id,
        attempts: message.attempts,
      })
      message.ack()
      continue
    }
    const dedupKey = `${body.subject}\0${body.usageId}`
    const existing = seenByUsage.get(dedupKey)
    if (existing) {
      existing.duplicates.push(message)
      continue
    }
    const item: GroupedItem = { body, primary: message, duplicates: [] }
    seenByUsage.set(dedupKey, item)
    let lane = lanesBySubject.get(body.subject)
    if (!lane) {
      lane = []
      lanesBySubject.set(body.subject, lane)
    }
    lane.push(item)
  }

  const lanes = [...lanesBySubject.values()]
  if (lanes.length === 0) return

  const budgetMs = runner.batchBudgetMs ?? PAYMENT_QUEUE_BATCH_BUDGET_MS
  // Reserve a full provider timeout before starting a new claim. Once claimed, always finish recording the outcome.
  const latestClaimStart = Date.now() + budgetMs - WALLET_TIMEOUT_MS
  const workerLimit = runner.maxWorkerConcurrency ?? resolveWorkerPaymentConcurrency(runner.maxGlobalConcurrency)
  const workerCount = Math.min(Math.max(1, workerLimit), lanes.length)
  let nextLaneIndex = 0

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

  const retryRemaining = (lane: GroupedItem[], startIndex: number, fixedDelaySeconds?: number) => {
    for (let i = startIndex; i < lane.length; i++) {
      const item = lane[i]!
      const delaySeconds = fixedDelaySeconds ?? paymentDispatchRetryDelaySeconds(item.primary.attempts)
      finishItem(item, { retryDelaySeconds: delaySeconds })
    }
  }

  const dispatchOne = async (message: PaymentDispatchMessage): Promise<DispatchOutcome> => {
    let claimed: boolean
    try {
      claimed = await runner.claimAndDeduct(message, Date.now())
    } catch (error) {
      if (runner.isRetryableError(error)) return 'd1_retryable'
      throw error
    }
    if (claimed) return 'done'

    let state: PaymentDispatchMissedState | null
    try {
      state = await runner.inspectMissedClaim(message, Date.now())
    } catch (error) {
      if (runner.isRetryableError(error)) return 'd1_retryable'
      throw error
    }

    // Missing charge, already settled/debt, unbound user, or THIS charge already has a sending/unknown payment -> ack forever.
    if (!state || state.chargeStatus !== 'pending' || !state.hasBinding || state.chargeUnresolved) {
      return 'done'
    }
    if (state.userInFlight) return 'user_in_flight'
    if (state.activeSending >= runner.maxGlobalConcurrency) return 'concurrency_limited'
    return 'race_released'
  }

  const runWorker = async () => {
    for (;;) {
      const laneIndex = nextLaneIndex++
      if (laneIndex >= lanes.length) return
      const lane = lanes[laneIndex]!

      for (let i = 0; i < lane.length; i++) {
        const item = lane[i]!
        if (Date.now() > latestClaimStart) {
          retryRemaining(lane, i, PAYMENT_QUEUE_RETRY_DELAYS_SECONDS[0])
          break
        }

        const outcome = await dispatchOne(item.body)
        if (outcome === 'done') {
          finishItem(item, 'ack')
          continue
        }
        if (outcome === 'user_in_flight' || outcome === 'concurrency_limited' || outcome === 'd1_retryable') {
          console.warn({
            event: 'wallet_payment_dispatch_deferred',
            reason: outcome,
            usage_id: item.body.usageId,
            subject: item.body.subject,
            attempts: item.primary.attempts,
          })
          retryRemaining(lane, i)
          break
        }
        if (outcome === 'race_released') {
          finishItem(item, { retryDelaySeconds: 1 })
          retryRemaining(lane, i + 1, 2)
          break
        }
      }
    }
  }

  // Wait for every active lane to finish recording any already-claimed payment before propagating unexpected errors.
  const settled = await Promise.allSettled(Array.from({ length: workerCount }, () => runWorker()))
  for (const result of settled) {
    if (result.status === 'rejected') throw result.reason
  }
}
