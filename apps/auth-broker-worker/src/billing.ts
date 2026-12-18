import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types'
import type {
  BillingAdmission,
  BillingAdmissionResult,
  PendingModelUsage,
  UsageRecordRetryMessage,
  WalletBalance,
  WalletEntriesPage,
  WalletView,
} from '../../../packages/shared/src/billing'
import { writeBackendMetric, type BackendMetricOutcome } from '../../../packages/shared/src/backend-metrics'
import {
  DEFAULT_PAYMENT_DISPATCH_CONCURRENCY,
  MAX_WORKER_PAYMENT_DISPATCH_CONCURRENCY,
  enqueuePaymentDispatch,
  resolvePaymentDispatchConcurrency,
  resolveWorkerPaymentConcurrency,
  runPaymentDispatchBatch,
  type PaymentDispatchConcurrencyEnv,
  type PaymentDispatchMessage,
  type QueueBatchLike,
  type QueueMessageLike,
  type QueueProducerLike,
} from './payment-dispatch'
import {
  isUsageRecordRetryQueue,
  isValidUsageId,
  runUsageRecordRetryBatch,
  type UsageRecordReplayResult,
} from './usage-record-retry'
import { JumengBalanceError, object, WALLET_TIMEOUT_MS, walletProvider, type FetchLike, type WalletProviderEnv } from './wallet-provider'

export {
  DEFAULT_PAYMENT_DISPATCH_CONCURRENCY,
  MAX_WORKER_PAYMENT_DISPATCH_CONCURRENCY,
  isUsageRecordRetryQueue,
  resolvePaymentDispatchConcurrency,
  resolveWorkerPaymentConcurrency,
  type PaymentDispatchMessage,
  type QueueBatchLike,
  type QueueMessageLike,
  type QueueProducerLike,
  type UsageRecordReplayResult,
  type UsageRecordRetryMessage,
}

export interface BillingEnv extends WalletProviderEnv, PaymentDispatchConcurrencyEnv {
  ACCESS_DB?: D1Database
  PAYMENT_DISPATCH_QUEUE?: QueueProducerLike<PaymentDispatchMessage>
}

type Database = D1DatabaseSession
type Provider = NonNullable<ReturnType<typeof walletProvider>>
type Binding = { user_id: number; name: string }
type AccountDebt = Binding & { debt: number }
type PaymentKind = WalletEntriesPage['items'][number]['kind']
type Debits = { debt: number; unconfirmed: number }
export interface D1RetryOptions {
  maxRetries?: number
  baseDelaysMs?: readonly number[]
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}
const SCALE = 1_000_000_000n
const USAGE_LIFETIME = 24 * 60 * 60 * 1000
const LATE_HEADERS = 20 * 60 * 1000
const PAYMENT_RUN_BUDGET_MS = 24_000
const PAYMENT_CONFIRMATION_WINDOW = 2 * 60 * 1000
const LEDGER_PAGE_SIZE = 50
const D1_RETRY_BASE_DELAYS_MS = [150, 400, 900] as const
const RETRYABLE_D1_ERROR_RE = /d1 db is overloaded|\bdb overloaded\b|too many resources consumed|too many requests queued|requests queued for too long|\b7429\b|network connection lost|storage caused object to be reset|d1 db reset|d1 reset|cannot resolve d1 db due to transient issue|sqlite_busy|database is locked/i
const NON_RETRYABLE_SQLITE_RE = /sqlite_constraint|unique constraint failed|check constraint failed|foreign key constraint failed|not null constraint failed|sqlite_error|syntax error|no such table|no such column/i

// An unknown outcome isolates its own charge; a known debt still blocks admission while collection is in flight.
// Keep the IN(...) conjunct so queries stay indexed during deploy windows before migration 0010 applies;
// once 0010 is present, SQLite chooses the UNIQUE covering index billing_unknown_payments_by_usage.
const chargeHasNoUnknownPayment = `NOT EXISTS (SELECT 1 FROM billing_payments p
  WHERE p.usage_id = c.usage_id AND p.status IN ('sending', 'unknown') AND p.status = 'unknown')`

/**
 * Canonical hot-path and cron SQL statements exported for CI EXPLAIN QUERY PLAN guards
 * so production SQL and query-plan assertions never drift apart.
 */
export const BILLING_CORE_SQL = {
  admitReadAccount: `SELECT b.user_id, b.name,
        (SELECT COALESCE(SUM(c.due_points - c.paid_points), 0) FROM billing_charges c
          WHERE c.subject = b.subject AND c.status = 'debt' AND ${chargeHasNoUnknownPayment}) AS debt
        FROM billing_jumeng_bindings b WHERE b.subject = ?`,
  admitNextDebt: `SELECT usage_id, due_points - paid_points AS remainder FROM billing_charges c
            WHERE subject = ? AND status = 'debt' AND ${chargeHasNoUnknownPayment} ORDER BY rowid LIMIT 1`,
  admitInsertUsage: `INSERT INTO billing_usage(id, subject, model, created_at, next_attempt_at)
        SELECT ?, b.subject, ?, ?, ? FROM billing_jumeng_bindings b WHERE b.subject = ? AND b.user_id = ?
        AND NOT EXISTS (SELECT 1 FROM billing_charges c
          WHERE c.subject = b.subject AND c.status = 'debt' AND ${chargeHasNoUnknownPayment})
        ON CONFLICT(id) DO NOTHING`,
  admitDebtTotal: `SELECT COALESCE(SUM(due_points - paid_points), 0) AS debt FROM billing_charges c
      WHERE subject = ? AND status = 'debt' AND ${chargeHasNoUnknownPayment}`,
  recordUsage: `UPDATE OR IGNORE billing_usage SET upstream_id = ?, status = 'pending', next_attempt_at = ?
      WHERE id = ? AND status = 'started'`,
  recordUsageUnconfirmed: `UPDATE billing_usage SET status = 'unconfirmed' WHERE id = ? AND status = 'started'`,
  ensureWalletSubject: `INSERT INTO billing_wallets(subject) VALUES (?) ON CONFLICT DO NOTHING`,
  insertUnchargedUsage: `INSERT INTO billing_usage(id, subject, model, status, upstream_id, created_at, next_attempt_at, charge_user)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT DO NOTHING`,
  // Recovery path (#306): also rescues rows expired to 'unconfirmed' (upstream_id IS NULL)
  // after LATE_HEADERS (20m) ONLY when registration originally started before the 20m deadline
  // (next_attempt_at >= recordedAt; pendingUsageExpireStarted leaves next_attempt_at intact).
  replayPaidUsageRecord: `UPDATE OR IGNORE billing_usage SET upstream_id = ?, status = 'pending', next_attempt_at = ?
      WHERE id = ? AND subject = ? AND charge_user = 1
        AND next_attempt_at >= ?
        AND (status = 'started' OR (status = 'unconfirmed' AND upstream_id IS NULL))`,
  replayPaidUsageUnconfirmed: `UPDATE billing_usage SET status = 'unconfirmed'
      WHERE id = ? AND subject = ? AND charge_user = 1 AND status = 'started'`,
  usageRecordInspect: `SELECT status, upstream_id, charge_user, next_attempt_at FROM billing_usage WHERE id = ? AND subject = ?`,
  usageRecordInspectByUpstreamId: `SELECT subject, status, charge_user FROM billing_usage WHERE upstream_id = ?`,
  pendingUsageExpireStarted: `UPDATE billing_usage SET status = 'unconfirmed'
      WHERE status IN ('started', 'pending') AND status = 'started' AND next_attempt_at <= ?`,
  pendingUsageSelect: `SELECT id, upstream_id AS requestId FROM billing_usage
      WHERE status IN ('started', 'pending') AND status = 'pending' AND next_attempt_at <= ?
      ORDER BY next_attempt_at LIMIT 80`,
  deferUsage: `UPDATE billing_usage SET next_attempt_at = ?,
    status = CASE WHEN created_at <= ? THEN 'unconfirmed' ELSE 'pending' END WHERE id = ? AND status = 'pending'`,
  settleUsageInsertCharge: `INSERT INTO billing_charges(usage_id, subject, receipt_units, due_points)
        SELECT id, subject, ?, ? FROM billing_usage WHERE id = ? AND upstream_id = ? AND status = 'pending'
          AND charge_user = 1
        ON CONFLICT(usage_id) DO NOTHING`,
  settleUsageUpdate: `UPDATE billing_usage SET status = 'settled', receipt = ?, cost_units = ?
      WHERE id = ? AND upstream_id = ? AND status = 'pending'
      RETURNING subject, model, charge_user`,
  maintainPaymentsSweepSending: `UPDATE billing_payments SET status = 'unknown', finished_at = ?
      WHERE status = 'sending' AND started_at <= ?`,
  maintainPaymentsActiveSending: `SELECT COUNT(*) AS count FROM billing_payments
      WHERE status = 'sending' AND started_at > ?`,
  maintainPaymentsCandidates: `WITH RECURSIVE pending_subjects(subject) AS (
          SELECT MIN(subject) FROM billing_charges WHERE status = 'pending'
          UNION ALL
          SELECT (SELECT MIN(subject) FROM billing_charges WHERE status = 'pending' AND subject > ps.subject)
          FROM pending_subjects ps
          WHERE ps.subject IS NOT NULL
        ),
        candidates AS MATERIALIZED (
          SELECT
            (SELECT c.rowid FROM billing_charges c
              WHERE c.subject = ps.subject AND c.status = 'pending' AND ${chargeHasNoUnknownPayment}
              ORDER BY c.rowid LIMIT 1) AS charge_rowid,
            b.user_id
          FROM pending_subjects ps
          JOIN billing_jumeng_bindings b ON b.subject = ps.subject
          WHERE ps.subject IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM billing_payments p WHERE p.user_id = b.user_id AND p.status = 'sending')
        ),
        top_candidates AS (
          SELECT charge_rowid, user_id FROM candidates
          WHERE charge_rowid IS NOT NULL
          ORDER BY charge_rowid LIMIT ?
        )
        SELECT c.usage_id, c.subject, top.user_id
        FROM top_candidates top
        JOIN billing_charges c ON c.rowid = top.charge_rowid
        ORDER BY top.charge_rowid`,
  walletViewDebits: `SELECT
    (SELECT COALESCE(SUM(due_points - paid_points), 0) FROM billing_charges c
      WHERE subject = ? AND status = 'debt' AND ${chargeHasNoUnknownPayment}) AS debt,
    EXISTS (SELECT 1 FROM billing_payments p JOIN billing_jumeng_bindings b ON b.user_id = p.user_id
      WHERE b.subject = ? AND p.status IN ('sending', 'unknown') AND (p.status = 'unknown' OR p.started_at <= ?)) AS unconfirmed`,
  walletJumengSnapshot: `SELECT provider_balance AS balance, finished_at AS asOf FROM billing_payments
          WHERE subject = ? AND user_id = ? AND status = 'confirmed' AND provider_balance IS NOT NULL ORDER BY id DESC LIMIT 1`,
  walletEntriesPage: `SELECT p.id AS payment_id, '' AS usage_id, p.started_at AS created_at,
          p.kind, -p.confirmed_points AS amount, u.model,
          CASE WHEN p.kind = 'model_usage' AND c.receipt_units < u.cost_units
            AND c.receipt_units = (u.cost_units + 1) / 2 THEN 0.5 END AS discount_multiplier
        FROM billing_payments p JOIN billing_usage u ON u.id = p.usage_id
        JOIN billing_charges c ON c.usage_id = u.id
        WHERE p.subject = ?1 AND p.status IN ('confirmed', 'unknown') AND (p.started_at, p.id) < (?2, ?3)
        UNION ALL
        SELECT 0, u.id, u.created_at, 'model_usage', 0, u.model,
          CASE WHEN u.charge_user = 1 THEN 0.5 END
        FROM billing_usage u
        WHERE u.subject = ?1 AND u.status = 'settled' AND u.cost_units IS NOT NULL AND u.created_at <= ?2
          AND (?3 > 0 OR (u.created_at, u.id) < (?2, ?4))
          AND NOT EXISTS (SELECT 1 FROM billing_charges c WHERE c.usage_id = u.id)
        ORDER BY created_at DESC, payment_id DESC, usage_id DESC LIMIT ?5`,
  paymentClaim: `INSERT INTO billing_payments(request_id, usage_id, subject, user_id, kind, requested_points, started_at)
      SELECT ?, c.usage_id, c.subject, b.user_id, ?, c.due_points - c.paid_points, ?
      FROM billing_charges c JOIN billing_jumeng_bindings b USING(subject)
      WHERE c.usage_id = ? AND b.user_id = ? AND c.status = ?
        AND (SELECT COUNT(*) FROM billing_payments p WHERE p.status = 'sending' AND p.started_at > ?) < ?
      ON CONFLICT DO NOTHING RETURNING requested_points, subject`,
  paymentDispatchClaim: `INSERT INTO billing_payments(request_id, usage_id, subject, user_id, kind, requested_points, started_at)
      SELECT ?, c.usage_id, c.subject, b.user_id, 'model_usage', c.due_points - c.paid_points, ?
      FROM billing_charges c JOIN billing_jumeng_bindings b USING(subject)
      WHERE c.usage_id = ? AND c.subject = ? AND c.status = 'pending'
        AND (SELECT COUNT(*) FROM billing_payments p WHERE p.status = 'sending' AND p.started_at > ?) < ?
      ON CONFLICT DO NOTHING RETURNING requested_points, subject, user_id`,
  paymentDispatchInspect: `SELECT
      c.status AS charge_status,
      EXISTS (
        SELECT 1 FROM billing_payments p
        WHERE p.usage_id = c.usage_id AND p.status IN ('sending', 'unknown')
      ) AS charge_unresolved,
      EXISTS (
        SELECT 1 FROM billing_jumeng_bindings b
        JOIN billing_payments p ON p.user_id = b.user_id
        WHERE b.subject = c.subject AND p.status = 'sending'
      ) AS user_in_flight,
      EXISTS (
        SELECT 1 FROM billing_jumeng_bindings b
        WHERE b.subject = c.subject
      ) AS has_binding,
      (SELECT COUNT(*) FROM billing_payments p
        WHERE p.status = 'sending' AND p.started_at > ?) AS active_sending
    FROM billing_charges c
    WHERE c.usage_id = ? AND c.subject = ?`,
  paymentCommitConfirmed: `UPDATE billing_payments SET status = 'confirmed', confirmed_points = ?, provider_balance = ?,
            trace_id = ?, finished_at = ? WHERE request_id = ? AND status = 'sending' RETURNING id`,
  paymentCommitNotApplied: `UPDATE billing_payments SET status = 'not_applied', finished_at = ?
            WHERE request_id = ? AND status = 'sending' RETURNING id`,
  // Delete only a claim this worker still holds as 'sending'. After Cron sweeps it to 'unknown' the attempt is
  // visible to the account and to operators and only evidence-based reconciliation may resolve it; deleting it
  // there would also let a later claim reuse an id an operator has already inspected (INTEGER PRIMARY KEY).
  paymentReleaseUnissued: `DELETE FROM billing_payments WHERE request_id = ? AND status = 'sending' RETURNING id`,
} as const

export function isNonRetryableSqliteError(error: unknown): boolean {
  let current: unknown = error
  const seen = new Set<unknown>()
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const record = current as { message?: unknown; cause?: unknown }
    if (typeof record.message === 'string' && NON_RETRYABLE_SQLITE_RE.test(record.message)) return true
    current = record.cause
  }
  return typeof error === 'string' && NON_RETRYABLE_SQLITE_RE.test(error)
}

export function isRetryableD1Error(error: unknown): boolean {
  let current: unknown = error
  const seen = new Set<unknown>()
  let matchedRetryable = false
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const record = current as { message?: unknown; overloaded?: unknown; cause?: unknown }
    if (typeof record.message === 'string') {
      if (NON_RETRYABLE_SQLITE_RE.test(record.message)) return false
      if (RETRYABLE_D1_ERROR_RE.test(record.message)) matchedRetryable = true
    }
    if (record.overloaded === true) matchedRetryable = true
    current = record.cause
  }
  if (typeof error === 'string') {
    if (NON_RETRYABLE_SQLITE_RE.test(error)) return false
    if (RETRYABLE_D1_ERROR_RE.test(error)) matchedRetryable = true
  }
  return matchedRetryable
}

export async function withD1Retry<T>(
  env: BillingEnv,
  op: string,
  run: (db: Database, attempt: number) => Promise<T>,
  options?: D1RetryOptions,
): Promise<T> {
  const baseDelays = options?.baseDelaysMs ?? D1_RETRY_BASE_DELAYS_MS
  const maxRetries = Math.max(0, Math.min(options?.maxRetries ?? baseDelays.length, baseDelays.length))
  const sleep = options?.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const random = options?.random ?? Math.random
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(database(env), attempt)
    } catch (error) {
      if (attempt >= maxRetries || !isRetryableD1Error(error)) throw error
      const base = baseDelays[attempt]!
      const delayMs = Math.max(1, Math.round(base * (0.5 + random() * 0.5)))
      console.warn({ error: 'wallet_d1_retry', op, attempt: attempt + 1, delay_ms: delayMs })
      writeBackendMetric(env.METRICS, {
        event: 'd1_retry',
        service: 'auth-broker',
        outcome: 'retry',
        modelOrOp: op,
        errorCode: 'wallet_d1_retry',
        rowsOrAttempts: attempt + 1,
        extraMs: delayMs,
      })
      await sleep(delayMs)
    }
  }
}

function errorSummary(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error && error.cause.message && !error.message.includes(error.cause.message)
      ? `: ${error.cause.message}`
      : ''
    return `${error.message}${cause}`.slice(0, 200)
  }
  return String(error).slice(0, 200)
}

export async function billingReady(env: BillingEnv): Promise<boolean> {
  try {
    if (!walletProvider(env)) return false
    await database(env).prepare(`SELECT u.charge_user, u.cost_units, p.provider_balance, c.paid_points FROM billing_wallets w
      LEFT JOIN billing_jumeng_bindings b USING(subject) LEFT JOIN billing_usage u USING(subject)
      LEFT JOIN billing_charges c ON c.usage_id = u.id LEFT JOIN billing_payments p ON p.usage_id = c.usage_id LIMIT 0`).all()
    return true
  } catch { return false }
}

export async function bindJumengFromFeishu(env: BillingEnv, subject: string, feishuUnionId: string, fetchImpl: FetchLike): Promise<WalletView['jumengBindingStatus']> {
  const provider = walletProvider(env, fetchImpl)
  if (!provider) return 'lookup_failed'
  try {
    if (await withD1Retry(env, 'bind_read', db => binding(db, subject))) return
    const account = await provider.findUser(feishuUnionId, subject)
    if (!account) return
    await withD1Retry(env, 'bind_write', db => db.batch([
      db.prepare('INSERT INTO billing_wallets(subject) VALUES (?) ON CONFLICT DO NOTHING').bind(subject),
      db.prepare(`INSERT INTO billing_jumeng_bindings(subject, user_id, name)
        VALUES (?, ?, ?) ON CONFLICT DO NOTHING`).bind(subject, account.userId, account.name),
    ]))
  } catch {
    // Authorization is independent of the wallet; retry account matching on next Feishu login.
    console.warn('wallet_jumeng_binding_unavailable')
    return 'lookup_failed'
  }
}

// Identify D1 at the call boundary. Network errors from Jumeng can match the D1 retry rules too.
class WalletD1Error extends Error {}

async function withWalletD1<T>(
  env: BillingEnv,
  op: string,
  run: (db: Database, attempt: number) => Promise<T>,
  options?: D1RetryOptions,
): Promise<T> {
  try {
    return await withD1Retry(env, op, run, options)
  } catch (cause) {
    throw new WalletD1Error('Wallet database unavailable', { cause })
  }
}

function walletFailureDetails(error: unknown) {
  if (error instanceof WalletD1Error) return { reason: 'd1' }
  if (error instanceof JumengBalanceError) {
    return error.reason === 'jumeng_http'
      ? { reason: error.reason, http_status: error.httpStatus }
      : { reason: error.reason }
  }
  return { reason: 'other' }
}

export async function admitBilling(env: BillingEnv, { subject, model }: BillingAdmission, fetchImpl: FetchLike = fetch): Promise<BillingAdmissionResult> {
  const startedAt = Date.now()
  let d1ReadMs = 0
  let providerBalanceMs = 0
  let debtCollectMs = 0
  let d1InsertMs = 0
  let initialDebtPoints = 0
  let debtAttempts = 0

  function emitAdmitTelemetry(outcome: BackendMetricOutcome, errorCode = '', extraTag = ''): void {
    const totalMs = Math.max(0, Date.now() - startedAt)
    const d1Ms = d1ReadMs + d1InsertMs
    const providerMs = providerBalanceMs + debtCollectMs
    console.log(JSON.stringify({
      event: 'billing_admit_timing',
      model,
      outcome,
      ...(errorCode ? { code: errorCode } : {}),
      admit_ms: totalMs,
      d1_read_ms: d1ReadMs,
      jumeng_balance_ms: providerBalanceMs,
      debt_collect_ms: debtCollectMs,
      debt_attempts: debtAttempts,
      d1_insert_ms: d1InsertMs,
    }))
    writeBackendMetric(env.METRICS, {
      event: 'billing_admit',
      service: 'auth-broker',
      outcome,
      subject,
      modelOrOp: model,
      billingTier: 'paid',
      routeOrKind: 'admit',
      errorCode,
      extraTag,
      totalMs,
      admitMs: totalMs,
      d1Ms,
      providerMs,
      overheadOrReadMs: d1ReadMs,
      jwtOrInsertMs: d1InsertMs,
      recordOrDebtMs: debtCollectMs,
      points: initialDebtPoints,
      secondaryCountOrFlag: providerBalanceMs,
      rowsOrAttempts: debtAttempts,
    })
  }

  try {
    const provider = walletProvider(env, fetchImpl)
    if (!provider) {
      emitAdmitTelemetry('unavailable', 'wallet_unavailable', 'provider_unconfigured')
      return { code: 'wallet_unavailable' }
    }
    const readStartedAt = Date.now()
    const account = await withWalletD1(env, 'admit_read_account', db =>
      db.prepare(BILLING_CORE_SQL.admitReadAccount).bind(subject).first<AccountDebt>())
    d1ReadMs = Math.max(0, Date.now() - readStartedAt)
    if (!account) {
      emitAdmitTelemetry('unbound', 'wallet_jumeng_unbound')
      return { code: 'wallet_jumeng_unbound' }
    }
    initialDebtPoints = Number.isSafeInteger(account.debt) && account.debt > 0 ? account.debt : 0

    const balanceStartedAt = Date.now()
    let balance = await provider.balance(account.user_id, subject)
    providerBalanceMs = Math.max(0, Date.now() - balanceStartedAt)
    if (account.debt > 0) {
      if (!Number.isSafeInteger(account.debt) || balance < account.debt) {
        emitAdmitTelemetry('payment_due', 'wallet_payment_due')
        return { code: 'wallet_payment_due' }
      }
      const debtStartedAt = Date.now()
      // Check only before starting each collection attempt. A debit started just before 8s
      // can use the full 10s wallet timeout, so admission can wait ~18s for collection
      // plus time for balance checks, D1 retries and recording the receipt.
      const debtAttemptStartCutoff = Date.now() + 8_000
      for (;;) {
        const charge = await withWalletD1(env, 'admit_next_debt', db =>
          db.prepare(BILLING_CORE_SQL.admitNextDebt).bind(subject)
            .first<{ usage_id: string; remainder: number }>())
        if (!charge) {
          // A concurrent collection can clear the debt after the initial balance read.
          balance = await provider.balance(account.user_id, subject)
          break
        }
        if (balance < charge.remainder || Date.now() >= debtAttemptStartCutoff) {
          debtCollectMs = Math.max(0, Date.now() - debtStartedAt)
          emitAdmitTelemetry('payment_due', 'wallet_payment_due')
          return { code: 'wallet_payment_due' }
        }
        debtAttempts++
        const result = await sendPayment(env, provider, charge.usage_id, account.user_id, 'debt_collection')
        if (!result) {
          if (await debtTotal(env, subject) > 0) {
            debtCollectMs = Math.max(0, Date.now() - debtStartedAt)
            emitAdmitTelemetry('payment_due', 'wallet_payment_due')
            return { code: 'wallet_payment_due' }
          }
          balance = await provider.balance(account.user_id, subject)
          break
        }
        if (result.status === 'unknown') {
          balance = await provider.balance(account.user_id, subject)
          continue
        }
        if (result.status === 'insufficient' || result.amount < result.requested) {
          debtCollectMs = Math.max(0, Date.now() - debtStartedAt)
          emitAdmitTelemetry('payment_due', 'wallet_payment_due')
          return { code: 'wallet_payment_due' }
        }
        balance = result.balance ?? await provider.balance(account.user_id, subject)
      }
      debtCollectMs = Math.max(0, Date.now() - debtStartedAt)
    }
    if (balance <= 0) {
      emitAdmitTelemetry('insufficient', 'wallet_jumeng_insufficient_balance')
      return { code: 'wallet_jumeng_insufficient_balance' }
    }

    const id = crypto.randomUUID()
    const now = Date.now()
    const insertStartedAt = Date.now()
    const admitted = await withWalletD1(env, 'admit_insert_usage', async (db, attempt) => {
      const result = await db.prepare(BILLING_CORE_SQL.admitInsertUsage)
        .bind(id, model, now, now + LATE_HEADERS, subject, account.user_id).run()
      if (result.meta.changes === 1) return true
      if (attempt > 0) {
        const existing = await db.prepare('SELECT 1 AS ok FROM billing_usage WHERE id = ? AND subject = ?')
          .bind(id, subject).first<{ ok: number }>()
        if (existing?.ok === 1) return true
      }
      return false
    })
    d1InsertMs = Math.max(0, Date.now() - insertStartedAt)
    if (admitted) {
      emitAdmitTelemetry('ok', '', debtAttempts > 0 ? 'debt_cleared' : '')
      return { id }
    }
    const hasDebt = (await debtTotal(env, subject)) > 0
    if (hasDebt) {
      emitAdmitTelemetry('payment_due', 'wallet_payment_due')
      return { code: 'wallet_payment_due' }
    }
    emitAdmitTelemetry('unavailable', 'wallet_unavailable')
    return { code: 'wallet_unavailable' }
  } catch (error) {
    const retryableD1 = error instanceof WalletD1Error && isRetryableD1Error(error.cause)
    console.warn({ error: 'wallet_admit_unavailable', ...walletFailureDetails(error) })
    emitAdmitTelemetry('unavailable', 'wallet_unavailable', retryableD1 ? 'retryable_d1' : 'non_retryable')
    return { code: 'wallet_unavailable' }
  }
}

export async function recordUsage(env: BillingEnv, id: string, requestId: string | null): Promise<void> {
  if (validNewApiRequestId(requestId)) {
    const now = Date.now()
    const updated = await withD1Retry(env, 'record_usage', db => db.prepare(BILLING_CORE_SQL.recordUsage)
      .bind(requestId, now, id).run())
    if (updated.meta.changes === 1) return
  }
  await withD1Retry(env, 'record_usage_unconfirmed', db =>
    db.prepare(BILLING_CORE_SQL.recordUsageUnconfirmed).bind(id).run())
}

export async function recordUnchargedUsage(
  env: BillingEnv,
  { subject, model }: BillingAdmission,
  requestId: string | null,
  providedUsageId?: string,
): Promise<void> {
  const upstreamId = validNewApiRequestId(requestId) ? requestId : null
  const usageId = isValidUsageId(providedUsageId) ? providedUsageId : crypto.randomUUID()
  const now = Date.now()
  await withD1Retry(env, 'record_uncharged_usage', db => db.batch([
    // Usage needs a subject row, not a linked Jumeng account or a balance.
    db.prepare(BILLING_CORE_SQL.ensureWalletSubject).bind(subject),
    db.prepare(BILLING_CORE_SQL.insertUnchargedUsage)
      .bind(usageId, subject, model, upstreamId ? 'pending' : 'unconfirmed', upstreamId, now, now),
  ]))
}

export async function replayUsageRecord(
  env: BillingEnv,
  message: UsageRecordRetryMessage,
): Promise<UsageRecordReplayResult> {
  const db = database(env)
  const now = Date.now()
  if (message.kind === 'paid') {
    if (validNewApiRequestId(message.receiptId)) {
      const updated = await db.prepare(BILLING_CORE_SQL.replayPaidUsageRecord)
        .bind(message.receiptId, now, message.usageId, message.subject, message.recordedAt).run()
      if (updated.meta.changes === 1) {
        return { outcome: 'recorded', status: 'pending' }
      }
      const current = await db.prepare(BILLING_CORE_SQL.usageRecordInspect)
        .bind(message.usageId, message.subject)
        .first<{ status: string; upstream_id: string | null; charge_user: number; next_attempt_at: number }>()
      if (!current) return { outcome: 'missing' }
      if (current.charge_user !== 1) {
        return { outcome: 'conflict', status: current.status, reason: 'state_conflict' }
      }
      if (current.upstream_id === message.receiptId) {
        return { outcome: 'already_recorded', status: current.status }
      }
      if (
        (current.status === 'started' || (current.status === 'unconfirmed' && current.upstream_id === null))
        && current.next_attempt_at < message.recordedAt
      ) {
        // Upstream headers arrived past the 20m LATE_HEADERS deadline; match sync recordUsage by leaving uncharged.
        if (current.status === 'started') {
          await db.prepare(BILLING_CORE_SQL.replayPaidUsageUnconfirmed)
            .bind(message.usageId, message.subject).run()
        }
        return { outcome: 'expired', status: 'unconfirmed' }
      }
      if (current.status === 'started' && current.upstream_id === null) {
        // UPDATE OR IGNORE skipped only because another row already owns this UNIQUE upstream_id.
        await db.prepare(BILLING_CORE_SQL.replayPaidUsageUnconfirmed)
          .bind(message.usageId, message.subject).run()
        return { outcome: 'conflict', status: 'unconfirmed', reason: 'duplicate_receipt' }
      }
      if (current.status === 'unconfirmed' && current.upstream_id === null) {
        return { outcome: 'conflict', status: 'unconfirmed', reason: 'duplicate_receipt' }
      }
      return { outcome: 'conflict', status: current.status, reason: 'state_conflict' }
    }

    const updated = await db.prepare(BILLING_CORE_SQL.replayPaidUsageUnconfirmed)
      .bind(message.usageId, message.subject).run()
    if (updated.meta.changes === 1) {
      return { outcome: 'recorded', status: 'unconfirmed' }
    }
    const current = await db.prepare(BILLING_CORE_SQL.usageRecordInspect)
      .bind(message.usageId, message.subject)
      .first<{ status: string; upstream_id: string | null; charge_user: number; next_attempt_at: number }>()
    if (!current) return { outcome: 'missing' }
    if (current.charge_user !== 1) {
      return { outcome: 'conflict', status: current.status, reason: 'state_conflict' }
    }
    if (current.status === 'unconfirmed' && current.upstream_id === null) {
      return { outcome: 'already_recorded', status: 'unconfirmed' }
    }
    return { outcome: 'conflict', status: current.status, reason: 'state_conflict' }
  }

  const upstreamId = validNewApiRequestId(message.receiptId) ? message.receiptId : null
  const createdAt = Number.isFinite(message.recordedAt) && message.recordedAt > 0
    ? Math.min(message.recordedAt, now)
    : now
  const targetStatus = upstreamId ? 'pending' : 'unconfirmed'
  const results = await db.batch([
    db.prepare(BILLING_CORE_SQL.ensureWalletSubject).bind(message.subject),
    db.prepare(BILLING_CORE_SQL.insertUnchargedUsage)
      .bind(message.usageId, message.subject, message.model, targetStatus, upstreamId, createdAt, now),
  ])
  if ((results[1]?.meta?.changes ?? 0) === 1) {
    return { outcome: 'recorded', status: targetStatus }
  }
  const existing = await db.prepare(BILLING_CORE_SQL.usageRecordInspect)
    .bind(message.usageId, message.subject)
    .first<{ status: string; upstream_id: string | null; charge_user: number }>()
  if (existing) {
    return { outcome: 'already_recorded', status: existing.status }
  }
  if (upstreamId) {
    const byReceipt = await db.prepare(BILLING_CORE_SQL.usageRecordInspectByUpstreamId)
      .bind(upstreamId)
      .first<{ subject: string; status: string; charge_user: number }>()
    if (byReceipt?.subject === message.subject && byReceipt.charge_user === 0) {
      return { outcome: 'already_recorded', status: byReceipt.status }
    }
    return { outcome: 'conflict', status: byReceipt?.status ?? 'unknown', reason: 'duplicate_receipt' }
  }
  return { outcome: 'conflict', status: 'unknown', reason: 'state_conflict' }
}

export async function handleUsageRecordRetryQueue(
  batch: QueueBatchLike<UsageRecordRetryMessage>,
  env: BillingEnv,
): Promise<void> {
  if (batch.messages.length === 0) return
  await runUsageRecordRetryBatch(batch, {
    metrics: env.METRICS,
    replay: message => replayUsageRecord(env, message),
    isRetryableD1Error,
    isNonRetryableSqliteError,
  })
}

function validNewApiRequestId(requestId: string | null): requestId is string {
  return requestId !== null && /^[A-Za-z0-9_-][A-Za-z0-9._~-]{0,127}$/.test(requestId)
}

export async function pendingUsage(env: BillingEnv): Promise<PendingModelUsage[]> {
  const now = Date.now()
  return withD1Retry(env, 'pending_usage', async db => {
    // Keep status IN ('started', 'pending') so pre-0010 deploys still use billing_due_usage;
    // once 0010 is present, SQLite uses billing_due_started_usage and covering billing_due_pending_usage.
    await db.prepare(BILLING_CORE_SQL.pendingUsageExpireStarted)
      .bind(now).run()
    const rows = await db.prepare(BILLING_CORE_SQL.pendingUsageSelect)
      .bind(now).all<PendingModelUsage>()
    return rows.results
  }, { maxRetries: 1 })
}

export async function deferUsage(env: BillingEnv, id: string): Promise<void> {
  const now = Date.now()
  await withD1Retry(env, 'defer_usage', db => db.prepare(BILLING_CORE_SQL.deferUsage)
    .bind(now + 60_000, now - USAGE_LIFETIME, id).run())
}

export async function settleUsage(env: BillingEnv, id: string, requestId: string, receipt: unknown): Promise<boolean> {
  const startedAt = Date.now()
  const units = receiptUnits(receipt, requestId)
  if (units === null) return false
  const exactCostUnits = Number(units)
  const serializedReceipt = JSON.stringify(receipt)
  const chargeUnits = units >= SCALE ? (units + 1n) / 2n : null
  const duePointsIfCharged = chargeUnits !== null ? Number((chargeUnits + SCALE - 1n) / SCALE) : 0
  const batchResults = await withD1Retry(env, 'settle_usage', db => {
    const statements = []
    if (chargeUnits !== null) {
      // Round fractional half-units up to preserve the points ceiling. The raw cost stays in billing_usage.
      statements.push(db.prepare(BILLING_CORE_SQL.settleUsageInsertCharge)
        .bind(Number(chargeUnits), duePointsIfCharged, id, requestId))
    }
    statements.push(db.prepare(BILLING_CORE_SQL.settleUsageUpdate)
      .bind(serializedReceipt, exactCostUnits, id, requestId))
    return db.batch(statements)
  })
  const updateResult = batchResults[batchResults.length - 1]
  const chargeInserted = chargeUnits !== null && (batchResults[0]?.meta?.changes ?? 0) === 1
  const settledRow = updateResult?.results?.[0] as { subject?: string; model?: string; charge_user?: number } | undefined
  if (settledRow && typeof settledRow.subject === 'string' && typeof settledRow.model === 'string') {
    const chargeUser = settledRow.charge_user === 1 ? 1 : 0
    const durationMs = Math.max(0, Date.now() - startedAt)
    writeBackendMetric(env.METRICS, {
      event: 'billing_settle',
      service: 'auth-broker',
      outcome: 'ok',
      subject: settledRow.subject,
      modelOrOp: settledRow.model,
      billingTier: chargeUser === 1 ? 'paid' : settledRow.subject === 'release-canary' ? 'canary' : 'free',
      routeOrKind: 'settle',
      totalMs: durationMs,
      d1Ms: durationMs,
      costUnits: exactCostUnits,
      points: chargeUser === 1 ? duePointsIfCharged : 0,
      secondaryCountOrFlag: chargeUser,
    })
    if (chargeInserted && chargeUser === 1) {
      // Best-effort event dispatch: charge is already durable in D1 and fallback cron collects misses.
      await enqueuePaymentDispatch(env.PAYMENT_DISPATCH_QUEUE, env.METRICS, id, settledRow.subject, errorSummary)
    }
  }
  return true
}

export async function handlePaymentDispatchQueue(
  batch: QueueBatchLike<PaymentDispatchMessage>,
  env: BillingEnv,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  if (batch.messages.length === 0) return
  const provider = walletProvider(env, fetchImpl)
  if (!provider) throw new Error('Jumeng direct billing is not configured')

  const maxGlobalConcurrency = resolvePaymentDispatchConcurrency(env)
  await runPaymentDispatchBatch(batch, {
    maxGlobalConcurrency,
    maxWorkerConcurrency: resolveWorkerPaymentConcurrency(maxGlobalConcurrency),
    claimAndDeduct: async (message, claimStartedAt) =>
      await sendModelUsagePayment(env, provider, {
        usageId: message.usageId,
        subject: message.subject,
        maxGlobalConcurrency,
        dispatchSource: 'queue',
        dispatchDelayMs: Math.max(0, claimStartedAt - message.enqueuedAt),
      }) !== null,
    inspectMissedClaim: async (message, inspectedAt) => {
      const row = await database(env).prepare(BILLING_CORE_SQL.paymentDispatchInspect)
        .bind(inspectedAt - PAYMENT_CONFIRMATION_WINDOW, message.usageId, message.subject)
        .first<{
          charge_status: string
          charge_unresolved: number
          user_in_flight: number
          has_binding: number
          active_sending: number
        }>()
      if (!row) return null
      return {
        chargeStatus: row.charge_status,
        chargeUnresolved: row.charge_unresolved === 1,
        userInFlight: row.user_in_flight === 1,
        hasBinding: row.has_binding === 1,
        activeSending: row.active_sending,
      }
    },
    isRetryableError: isRetryableD1Error,
  })
}

export async function maintainPayments(env: BillingEnv, fetchImpl: FetchLike = fetch): Promise<void> {
  const provider = walletProvider(env, fetchImpl)
  if (!provider) throw new Error('Jumeng direct billing is not configured')
  const now = Date.now()
  const maxGlobalConcurrency = resolvePaymentDispatchConcurrency(env)
  try {
    await database(env).prepare(BILLING_CORE_SQL.maintainPaymentsSweepSending)
      .bind(now, now - PAYMENT_CONFIRMATION_WINDOW).run()

    // Fallback collector: one candidate per account per batch; skip-scan keeps scan cost O(active pending subjects).
    // Reserve a full provider timeout before claiming and respect global active queue/cron concurrency.
    const latestBatchStart = now + PAYMENT_RUN_BUDGET_MS - WALLET_TIMEOUT_MS
    for (let batch = 0; batch < 8 && Date.now() <= latestBatchStart; batch++) {
      const activeSending = await database(env).prepare(BILLING_CORE_SQL.maintainPaymentsActiveSending)
        .bind(now - PAYMENT_CONFIRMATION_WINDOW)
        .first<number>('count') ?? 0
      const availableSlots = Math.min(
        Math.max(0, maxGlobalConcurrency - activeSending),
        MAX_WORKER_PAYMENT_DISPATCH_CONCURRENCY,
      )
      if (availableSlots === 0 || Date.now() > latestBatchStart) break
      const { results } = await database(env).prepare(BILLING_CORE_SQL.maintainPaymentsCandidates)
        .bind(availableSlots)
        .all<{ usage_id: string; subject: string; user_id: number }>()
      if (!results.length || Date.now() > latestBatchStart) break
      const settled = await Promise.allSettled(
        results.map(row => sendModelUsagePayment(env, provider, {
          usageId: row.usage_id,
          subject: row.subject,
          maxGlobalConcurrency,
          dispatchSource: 'cron',
        })),
      )
      let yielded = false
      let claimed = false
      for (const outcome of settled) {
        if (outcome.status === 'fulfilled') {
          if (outcome.value !== null) claimed = true
        } else if (isRetryableD1Error(outcome.reason)) {
          yielded = true
          console.warn({ error: 'wallet_maintain_payments_yielded', reason: errorSummary(outcome.reason) })
        } else {
          throw outcome.reason
        }
      }
      if (yielded || !claimed) break
    }
  } catch (error) {
    if (isRetryableD1Error(error)) {
      console.warn({ error: 'wallet_maintain_payments_yielded', reason: errorSummary(error) })
      return
    }
    throw error
  }
}

export async function walletRequest(
  request: Request, env: BillingEnv, subject: string, fetchImpl: FetchLike,
  jumengBindingStatus?: WalletView['jumengBindingStatus'],
): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname.slice('/api/client-auth/wallet'.length)
  if (path !== '' && path !== '/jumeng' && path !== '/entries') return walletError('wallet_not_found', 404)
  const headers = { 'cache-control': 'no-store' }
  if (request.method !== 'GET') {
    return Response.json({ code: 'wallet_method_not_allowed' }, { status: 405, headers: { ...headers, allow: 'GET' } })
  }
  const startedAt = Date.now()
  const routePath = path || '/'
  let d1Ms = 0
  let providerMs = 0
  const emitWalletMetric = (outcome: BackendMetricOutcome, httpStatus: number, errorCode = '', extraTag = '') => {
    const totalMs = Math.max(0, Date.now() - startedAt)
    writeBackendMetric(env.METRICS, {
      event: 'wallet_request',
      service: 'auth-broker',
      outcome,
      subject,
      modelOrOp: routePath,
      routeOrKind: `/wallet${path}`,
      errorCode,
      extraTag,
      totalMs,
      httpStatus,
      d1Ms,
      providerMs,
    })
  }
  try {
    if (!path) {
      const d1Start = Date.now()
      const { account, state } = await withWalletD1(env, 'wallet_view', async db => ({
        account: await binding(db, subject),
        state: await debits(db, subject),
      }))
      d1Ms = Math.max(0, Date.now() - d1Start)
      emitWalletMetric('ok', 200)
      return Response.json({
        currency: 'JM_POINT',
        jumeng: account && { userId: String(account.user_id), name: account.name },
        ...(!account && jumengBindingStatus && { jumengBindingStatus }),
        paymentStatus: state.debt > 0 ? 'payment_due' : state.unconfirmed ? 'payment_unconfirmed' : 'ready',
      } satisfies WalletView, { headers })
    }
    if (path === '/jumeng') {
      const bindStart = Date.now()
      const account = await withWalletD1(env, 'wallet_jumeng_binding', db => binding(db, subject))
      d1Ms += Math.max(0, Date.now() - bindStart)
      if (!account) {
        emitWalletMetric('unbound', 409, 'wallet_jumeng_unbound')
        return walletError('wallet_jumeng_unbound', 409)
      }
      const provider = walletProvider(env, fetchImpl)
      if (provider) {
        const provStart = Date.now()
        try {
          const balance = await provider.balance(account.user_id, subject)
          providerMs = Math.max(0, Date.now() - provStart)
          emitWalletMetric('ok', 200, '', 'live')
          return Response.json({ balance: String(balance), asOf: Date.now(), stale: false } satisfies WalletBalance, { headers })
        } catch (error) {
          console.warn({ error: 'wallet_balance_unavailable', ...walletFailureDetails(error) })
          providerMs = Math.max(0, Date.now() - provStart)
          /* Display only a confirmed snapshot; never treat it as a fresh balance. */
        }
      }
      const snapStart = Date.now()
      const snapshot = await withWalletD1(env, 'wallet_jumeng_snapshot', db =>
        db.prepare(BILLING_CORE_SQL.walletJumengSnapshot)
          .bind(subject, account.user_id).first<{ balance: number; asOf: number }>())
      d1Ms += Math.max(0, Date.now() - snapStart)
      if (snapshot) {
        emitWalletMetric('ok', 200, '', 'stale')
        return Response.json({ balance: String(snapshot.balance), asOf: snapshot.asOf, stale: true } satisfies WalletBalance, { headers })
      }
      emitWalletMetric('unavailable', 503, 'wallet_unavailable')
      return walletError('wallet_unavailable', 503)
    }
    const cursor = url.searchParams.get('cursor')
    let paymentId = 0
    let usageId = ''
    let usageMatch: RegExpExecArray | null = null
    if (cursor !== null) {
      usageMatch = /^usage:([\w-]{1,128})$/.exec(cursor)
      if (usageMatch) {
        usageId = usageMatch[1]!
      } else {
        paymentId = Number(cursor)
        if (!/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(paymentId) || paymentId < 1) {
          emitWalletMetric('denied', 400, 'wallet_invalid_cursor')
          return walletError('wallet_invalid_cursor', 400)
        }
      }
    }
    const entriesStart = Date.now()
    const results = await withWalletD1(env, 'wallet_entries', async db => {
      let before = Number.MAX_SAFE_INTEGER
      if (cursor !== null) {
        const createdAt = usageMatch
          ? await db.prepare('SELECT created_at FROM billing_usage WHERE id = ? AND subject = ?')
            .bind(usageId, subject).first<number>('created_at')
          : await db.prepare('SELECT started_at FROM billing_payments WHERE id = ? AND subject = ?')
            .bind(paymentId, subject).first<number>('started_at')
        if (createdAt === null) return null
        before = createdAt
      }
      // Settlement writes the cost and any charge together. A receipted usage without a charge cost the user zero.
      // Match the rounded half-units from settlement before the charge is rounded to whole points.
      const page = await db.prepare(BILLING_CORE_SQL.walletEntriesPage)
        .bind(subject, before, paymentId, usageId, LEDGER_PAGE_SIZE + 1)
        .all<{ payment_id: number; usage_id: string; created_at: number; kind: PaymentKind; amount: number | null; model: string; discount_multiplier: 0.5 | null }>()
      return page.results
    })
    d1Ms = Math.max(0, Date.now() - entriesStart)
    emitWalletMetric('ok', 200, '', cursor ? 'paged' : 'first_page')
    if (results === null) return Response.json({ items: [], nextCursor: null } satisfies WalletEntriesPage, { headers })
    const items = results.slice(0, LEDGER_PAGE_SIZE).map(row => ({
      id: row.payment_id ? String(row.payment_id) : `usage:${row.usage_id}`, kind: row.kind, model: row.model,
      amount: row.amount === null ? null : String(row.amount), createdAt: row.created_at,
      ...(row.discount_multiplier === 0.5 && { discountMultiplier: row.discount_multiplier }),
    }))
    return Response.json({
      items,
      nextCursor: results.length > LEDGER_PAGE_SIZE ? items[LEDGER_PAGE_SIZE - 1]!.id : null,
    } satisfies WalletEntriesPage, { headers })
  } catch (error) {
    const retryableD1 = error instanceof WalletD1Error && isRetryableD1Error(error.cause)
    console.warn({ error: 'wallet_request_unavailable', ...walletFailureDetails(error) })
    emitWalletMetric('unavailable', 503, 'wallet_unavailable', retryableD1 ? 'retryable_d1' : 'non_retryable')
    return walletError('wallet_unavailable', 503)
  }
}

function database(env: BillingEnv): Database {
  if (!env.ACCESS_DB) throw new Error('Wallet database unavailable')
  return env.ACCESS_DB.withSession('first-primary')
}

function binding(db: Database, subject: string): Promise<Binding | null> {
  return db.prepare('SELECT user_id, name FROM billing_jumeng_bindings WHERE subject = ?').bind(subject).first<Binding>()
}

async function debtTotal(env: BillingEnv, subject: string): Promise<number> {
  return (await withWalletD1(env, 'admit_read_debt', db =>
    db.prepare(BILLING_CORE_SQL.admitDebtTotal).bind(subject).first<number>('debt')))!
}

async function debits(db: Database, subject: string): Promise<Debits> {
  return (await db.prepare(BILLING_CORE_SQL.walletViewDebits)
    .bind(subject, subject, Date.now() - PAYMENT_CONFIRMATION_WINDOW).first<Debits>())!
}

type PaymentDispatchSource = 'admit' | 'cron' | 'queue'

async function sendPayment(
  env: BillingEnv,
  provider: Provider,
  usageId: string,
  userId: number,
  kind: PaymentKind,
  dispatchSource: PaymentDispatchSource = kind === 'debt_collection' ? 'admit' : 'cron',
) {
  const requestId = crypto.randomUUID()
  const maxGlobalConcurrency = resolvePaymentDispatchConcurrency(env)
  // The remote API cannot deduplicate a request. Persist the claim and enforce the global concurrency cap
  // atomically in D1 before any network write, refreshing started_at and the active-window cutoff on each retry
  // while keeping requestId stable so slow retries never write an almost-expired claim.
  // Background dispatch yields on D1 overload instead of retrying claims; interactive debt collection retries briefly.
  const attempt = await withWalletD1(env, 'payment_claim', async db => {
    const startedAt = Date.now()
    const row = await db.prepare(BILLING_CORE_SQL.paymentClaim)
      .bind(
        requestId,
        kind,
        startedAt,
        usageId,
        userId,
        kind === 'model_usage' ? 'pending' : 'debt',
        startedAt - PAYMENT_CONFIRMATION_WINDOW,
        maxGlobalConcurrency,
      )
      .first<{ requested_points: number; subject: string }>()
    return row ? { ...row, startedAt } : null
  }, kind === 'model_usage' ? { maxRetries: 0 } : undefined)
  if (!attempt) return null
  return executeClaimedPayment(env, provider, {
    requestId,
    startedAt: attempt.startedAt,
    claimMs: Math.max(0, Date.now() - attempt.startedAt),
    userId,
    subject: attempt.subject,
    requested: attempt.requested_points,
    kind,
    dispatchSource,
  })
}

async function sendModelUsagePayment(
  env: BillingEnv,
  provider: Provider,
  input: {
    usageId: string
    subject: string
    maxGlobalConcurrency: number
    dispatchSource: 'queue' | 'cron'
    dispatchDelayMs?: number
  },
) {
  const requestId = crypto.randomUUID()
  const { usageId, subject, maxGlobalConcurrency, dispatchSource, dispatchDelayMs } = input
  // Persist the sending claim and enforce the global concurrency cap atomically in D1 before any network write.
  const attempt = await withD1Retry(env, dispatchSource === 'queue' ? 'payment_dispatch_claim' : 'payment_claim', async db => {
    const startedAt = Date.now()
    const row = await db.prepare(BILLING_CORE_SQL.paymentDispatchClaim)
      .bind(requestId, startedAt, usageId, subject, startedAt - PAYMENT_CONFIRMATION_WINDOW, maxGlobalConcurrency)
      .first<{ requested_points: number; subject: string; user_id: number }>()
    return row ? { ...row, startedAt } : null
  }, { maxRetries: 0 })
  if (!attempt) return null
  return executeClaimedPayment(env, provider, {
    requestId,
    startedAt: attempt.startedAt,
    claimMs: Math.max(0, Date.now() - attempt.startedAt),
    userId: attempt.user_id,
    subject: attempt.subject,
    requested: attempt.requested_points,
    kind: 'model_usage',
    dispatchSource,
    dispatchDelayMs,
  })
}

async function executeClaimedPayment(
  env: BillingEnv,
  provider: Provider,
  claim: {
    requestId: string
    startedAt: number
    claimMs: number
    userId: number
    subject: string
    requested: number
    kind: PaymentKind
    dispatchSource: PaymentDispatchSource
    dispatchDelayMs?: number
  },
) {
  const { requestId, startedAt, claimMs, userId, subject, requested, kind, dispatchSource, dispatchDelayMs } = claim
  const providerStartedAt = Date.now()
  if (providerStartedAt + WALLET_TIMEOUT_MS >= startedAt + PAYMENT_CONFIRMATION_WINDOW) {
    // Confirmation window can no longer cover a full wallet timeout; provider.deduct() has not been issued,
    // so remove the unissued claim without firing the charge-status trigger and leave the receivable intact.
    // A claim Cron already swept to 'unknown' stays for reconciliation; this log is the evidence that
    // pointDeduct was never sent for request_id.
    let released = false
    let paymentStatus: string | undefined
    try {
      paymentStatus = await withD1Retry(env, 'payment_release_unissued', async db => {
        if (await db.prepare(BILLING_CORE_SQL.paymentReleaseUnissued).bind(requestId).first('id') !== null) return undefined
        // Zero rows: an earlier attempt whose response was lost already deleted it, or Cron swept it to 'unknown'.
        const current = await db.prepare('SELECT status FROM billing_payments WHERE request_id = ?')
          .bind(requestId).first<{ status: string }>()
        return current?.status
      })
      released = paymentStatus === undefined
    } catch (error) {
      console.warn({ error: 'wallet_payment_claim_release_failed', request_id: requestId, reason: errorSummary(error) })
    }
    console.warn({
      error: 'wallet_payment_claim_window_exhausted',
      request_id: requestId,
      kind,
      dispatch_source: dispatchSource,
      claim_ms: claimMs,
      remaining_window_ms: Math.max(0, startedAt + PAYMENT_CONFIRMATION_WINDOW - providerStartedAt),
      point_deduct_sent: false,
      released,
      ...(paymentStatus ? { payment_status: paymentStatus } : {}),
    })
    writeBackendMetric(env.METRICS, {
      event: 'billing_payment',
      service: 'auth-broker',
      outcome: 'error',
      subject,
      modelOrOp: 'pointDeduct',
      routeOrKind: kind,
      errorCode: 'wallet_payment_claim_window_exhausted',
      extraTag: dispatchSource,
      totalMs: Math.max(0, Date.now() - startedAt),
      d1Ms: claimMs,
      jwtOrInsertMs: claimMs,
      points: 0,
      secondaryCountOrFlag: requested,
      extraMs: dispatchDelayMs,
    })
    return null
  }
  let result: Awaited<ReturnType<Provider['deduct']>>
  try {
    result = await provider.deduct(userId, requested, requestId, subject)
  } catch {
    const providerMs = Math.max(0, Date.now() - providerStartedAt)
    const failedAt = Date.now()
    try {
      await withD1Retry(env, 'payment_mark_unknown', db =>
        db.prepare(`UPDATE billing_payments SET status = 'unknown', finished_at = ?
          WHERE request_id = ? AND status = 'sending'`).bind(failedAt, requestId).run())
    } catch {
      // The claim stays in 'sending' and the sweeper marks it 'unknown' after the confirmation window.
    }
    console.warn({ error: 'wallet_payment_unconfirmed', request_id: requestId })
    writeBackendMetric(env.METRICS, {
      event: 'billing_payment',
      service: 'auth-broker',
      outcome: 'unknown',
      subject,
      modelOrOp: 'pointDeduct',
      routeOrKind: kind,
      errorCode: 'wallet_payment_unconfirmed',
      extraTag: dispatchSource,
      totalMs: Math.max(0, Date.now() - startedAt),
      d1Ms: claimMs,
      providerMs,
      jwtOrInsertMs: claimMs,
      points: 0,
      secondaryCountOrFlag: requested,
      extraMs: dispatchDelayMs,
    })
    return { status: 'unknown' as const }
  }
  const providerMs = Math.max(0, Date.now() - providerStartedAt)

  const commitStartedAt = Date.now()
  const now = Date.now()
  const targetStatus = result.status === 'confirmed' ? 'confirmed' : 'not_applied'
  try {
    const committed = await withD1Retry(env, 'payment_commit', async (db, retryAttempt) => {
      const saved = result.status === 'confirmed'
        ? await db.prepare(BILLING_CORE_SQL.paymentCommitConfirmed)
          .bind(result.amount, result.balance, result.traceId, now, requestId).first('id')
        : await db.prepare(BILLING_CORE_SQL.paymentCommitNotApplied).bind(now, requestId).first('id')
      if (saved !== null) return true
      if (retryAttempt > 0) {
        const current = await db.prepare('SELECT status FROM billing_payments WHERE request_id = ?')
          .bind(requestId).first<{ status: string }>()
        if (current?.status === targetStatus) return true
      }
      return false
    })
    const commitMs = Math.max(0, Date.now() - commitStartedAt)
    if (committed) {
      writeBackendMetric(env.METRICS, {
        event: 'billing_payment',
        service: 'auth-broker',
        outcome: result.status === 'confirmed' ? 'ok' : 'insufficient',
        subject,
        modelOrOp: 'pointDeduct',
        routeOrKind: kind,
        extraTag: dispatchSource,
        totalMs: Math.max(0, Date.now() - startedAt),
        d1Ms: claimMs + commitMs,
        providerMs,
        jwtOrInsertMs: claimMs,
        recordOrDebtMs: commitMs,
        points: result.status === 'confirmed' ? result.amount : 0,
        secondaryCountOrFlag: requested,
        extraMs: dispatchDelayMs,
      })
      return { ...result, requested }
    }
  } catch {
    // The claim remains held even when the receipt cannot be committed; the sweeper marks it unknown.
  }
  const commitMs = Math.max(0, Date.now() - commitStartedAt)
  console.error({ error: 'wallet_payment_record_failed', request_id: requestId,
    ...(result.status === 'confirmed' ? { trace_id: result.traceId } : {}) })
  writeBackendMetric(env.METRICS, {
    event: 'billing_payment',
    service: 'auth-broker',
    outcome: 'unknown',
    subject,
    modelOrOp: 'pointDeduct',
    routeOrKind: kind,
    errorCode: 'wallet_payment_record_failed',
    extraTag: dispatchSource,
    totalMs: Math.max(0, Date.now() - startedAt),
    d1Ms: claimMs + commitMs,
    providerMs,
    jwtOrInsertMs: claimMs,
    recordOrDebtMs: commitMs,
    points: 0,
    secondaryCountOrFlag: requested,
    extraMs: dispatchDelayMs,
  })
  return { status: 'unknown' as const }
}

function receiptUnits(receipt: unknown, requestId: string): bigint | null {
  const envelope = object(receipt)
  const data = object(envelope?.data)
  if (envelope?.success !== true || !data || data.request_id !== requestId
    || [data.currency, data.cost_currency].some(unit => unit !== undefined && unit !== 'JM_POINT')) return null
  const value = data.formatted_cost ?? data.cost_amount
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : ''
  const match = /^(?:💎)?([0-9]{1,16})(?:\.([0-9]{1,32}))?$/.exec(text)
  if (!match) return null
  const fraction = (match[2] ?? '').replace(/0+$/, '')
  if (fraction.length > 9) return null
  const units = BigInt(match[1]!) * SCALE + BigInt(fraction.padEnd(9, '0'))
  return units <= BigInt(Number.MAX_SAFE_INTEGER) ? units : null
}

function walletError(code: string, status: number): Response {
  return Response.json({ code, error: code }, { status, headers: { 'cache-control': 'no-store' } })
}
