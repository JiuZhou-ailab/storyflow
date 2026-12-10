import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types'
import type { BillingAdmission, BillingAdmissionResult, PendingModelUsage, WalletBalance, WalletEntriesPage, WalletView } from '../../../packages/shared/src/billing'
import { object, walletProvider, type FetchLike, type WalletProviderEnv } from './wallet-provider'

export interface BillingEnv extends WalletProviderEnv {
  ACCESS_DB?: D1Database
  STORYFLOW_BILLING_ENABLED?: string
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
      console.warn({ error: 'wallet_d1_retry', op, attempt: attempt + 1, delay_ms: delayMs, reason: errorSummary(error) })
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
    if (active(env) && !walletProvider(env)) return false
    await database(env).prepare(`SELECT u.charge_user, u.cost_units, p.provider_balance, c.paid_points FROM billing_wallets w
      LEFT JOIN billing_jumeng_bindings b USING(subject) LEFT JOIN billing_usage u USING(subject)
      LEFT JOIN billing_charges c ON c.usage_id = u.id LEFT JOIN billing_payments p ON p.usage_id = c.usage_id LIMIT 0`).all()
    return true
  } catch { return false }
}

export async function bindJumengFromFeishu(env: BillingEnv, subject: string, feishuUnionId: string, fetchImpl: FetchLike): Promise<WalletView['jumengBindingStatus']> {
  if (!active(env)) return
  const provider = walletProvider(env, fetchImpl)
  if (!provider) return 'lookup_failed'
  try {
    if (await withD1Retry(env, 'bind_read', db => binding(db, subject))) return
    const account = await provider.findUser(feishuUnionId)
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

export async function admitBilling(env: BillingEnv, { subject, model }: BillingAdmission, fetchImpl: FetchLike = fetch): Promise<BillingAdmissionResult> {
  if (!active(env)) return { code: 'wallet_unavailable' }
  try {
    const provider = walletProvider(env, fetchImpl)
    if (!provider) return { code: 'wallet_unavailable' }
    const account = await withD1Retry(env, 'admit_read_account', db =>
      db.prepare(`SELECT b.user_id, b.name,
        (SELECT COALESCE(SUM(c.due_points - c.paid_points), 0) FROM billing_charges c
          WHERE c.subject = b.subject AND c.status = 'debt' AND ${chargeHasNoUnknownPayment}) AS debt
        FROM billing_jumeng_bindings b WHERE b.subject = ?`)
        .bind(subject).first<AccountDebt>())
    if (!account) return { code: 'wallet_jumeng_unbound' }

    let balance = await provider.balance(account.user_id)
    if (account.debt > 0) {
      if (!Number.isSafeInteger(account.debt) || balance < account.debt) return { code: 'wallet_payment_due' }
      const deadline = Date.now() + 8_000
      for (;;) {
        const charge = await withD1Retry(env, 'admit_next_debt', db =>
          db.prepare(`SELECT usage_id, due_points - paid_points AS remainder FROM billing_charges c
            WHERE subject = ? AND status = 'debt' AND ${chargeHasNoUnknownPayment} ORDER BY rowid LIMIT 1`).bind(subject)
            .first<{ usage_id: string; remainder: number }>())
        if (!charge) {
          // A concurrent collection can clear the debt after the initial balance read.
          balance = await provider.balance(account.user_id)
          break
        }
        if (balance < charge.remainder || Date.now() >= deadline) return { code: 'wallet_payment_due' }
        const result = await sendPayment(env, provider, charge.usage_id, account.user_id, 'debt_collection')
        if (!result) {
          if (await debtTotal(env, subject) > 0) return { code: 'wallet_payment_due' }
          balance = await provider.balance(account.user_id)
          break
        }
        if (result.status === 'unknown') {
          balance = await provider.balance(account.user_id)
          continue
        }
        if (result.status === 'insufficient' || result.amount < result.requested) return { code: 'wallet_payment_due' }
        balance = result.balance ?? await provider.balance(account.user_id)
      }
    }
    if (balance <= 0) return { code: 'wallet_jumeng_insufficient_balance' }

    const id = crypto.randomUUID()
    const now = Date.now()
    const admitted = await withD1Retry(env, 'admit_insert_usage', async (db, attempt) => {
      const result = await db.prepare(`INSERT INTO billing_usage(id, subject, model, created_at, next_attempt_at)
        SELECT ?, b.subject, ?, ?, ? FROM billing_jumeng_bindings b WHERE b.subject = ? AND b.user_id = ?
        AND NOT EXISTS (SELECT 1 FROM billing_charges c
          WHERE c.subject = b.subject AND c.status = 'debt' AND ${chargeHasNoUnknownPayment})
        ON CONFLICT(id) DO NOTHING`)
        .bind(id, model, now, now + LATE_HEADERS, subject, account.user_id).run()
      if (result.meta.changes === 1) return true
      if (attempt > 0) {
        const existing = await db.prepare('SELECT 1 AS ok FROM billing_usage WHERE id = ? AND subject = ?')
          .bind(id, subject).first<{ ok: number }>()
        if (existing?.ok === 1) return true
      }
      return false
    })
    if (admitted) return { id }
    return { code: (await debtTotal(env, subject)) > 0 ? 'wallet_payment_due' : 'wallet_unavailable' }
  } catch (error) {
    console.error({ error: 'wallet_admit_unavailable', retryable_d1: isRetryableD1Error(error), reason: errorSummary(error) })
    return { code: 'wallet_unavailable' }
  }
}

export async function recordUsage(env: BillingEnv, id: string, requestId: string | null): Promise<void> {
  if (validNewApiRequestId(requestId)) {
    const now = Date.now()
    const updated = await withD1Retry(env, 'record_usage', db => db.prepare(`UPDATE OR IGNORE billing_usage SET upstream_id = ?, status = 'pending', next_attempt_at = ?
      WHERE id = ? AND status = 'started'`).bind(requestId, now, id).run())
    if (updated.meta.changes === 1) return
  }
  await withD1Retry(env, 'record_usage_unconfirmed', db =>
    db.prepare(`UPDATE billing_usage SET status = 'unconfirmed' WHERE id = ? AND status = 'started'`).bind(id).run())
}

export async function recordUnchargedUsage(env: BillingEnv, { subject, model }: BillingAdmission, requestId: string | null): Promise<void> {
  const upstreamId = validNewApiRequestId(requestId) ? requestId : null
  const usageId = crypto.randomUUID()
  const now = Date.now()
  await withD1Retry(env, 'record_uncharged_usage', db => db.batch([
    // Usage needs a subject row, not a linked Jumeng account or a balance.
    db.prepare('INSERT INTO billing_wallets(subject) VALUES (?) ON CONFLICT DO NOTHING').bind(subject),
    db.prepare(`INSERT INTO billing_usage(id, subject, model, status, upstream_id, created_at, next_attempt_at, charge_user)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT DO NOTHING`)
      .bind(usageId, subject, model, upstreamId ? 'pending' : 'unconfirmed', upstreamId, now, now),
  ]))
}

function validNewApiRequestId(requestId: string | null): requestId is string {
  return requestId !== null && /^[A-Za-z0-9_-][A-Za-z0-9._~-]{0,127}$/.test(requestId)
}

export async function pendingUsage(env: BillingEnv): Promise<PendingModelUsage[]> {
  const now = Date.now()
  return withD1Retry(env, 'pending_usage', async db => {
    // Keep status IN ('started', 'pending') so pre-0010 deploys still use billing_due_usage;
    // once 0010 is present, SQLite uses billing_due_started_usage and covering billing_due_pending_usage.
    await db.prepare(`UPDATE billing_usage SET status = 'unconfirmed'
      WHERE status IN ('started', 'pending') AND status = 'started' AND next_attempt_at <= ?`)
      .bind(now).run()
    const rows = await db.prepare(`SELECT id, upstream_id AS requestId FROM billing_usage
      WHERE status IN ('started', 'pending') AND status = 'pending' AND next_attempt_at <= ?
      ORDER BY next_attempt_at LIMIT 80`)
      .bind(now).all<PendingModelUsage>()
    return rows.results
  }, { maxRetries: 1 })
}

export async function deferUsage(env: BillingEnv, id: string): Promise<void> {
  const now = Date.now()
  await withD1Retry(env, 'defer_usage', db => db.prepare(`UPDATE billing_usage SET next_attempt_at = ?,
    status = CASE WHEN created_at <= ? THEN 'unconfirmed' ELSE 'pending' END WHERE id = ? AND status = 'pending'`)
    .bind(now + 60_000, now - USAGE_LIFETIME, id).run())
}

export async function settleUsage(env: BillingEnv, id: string, requestId: string, receipt: unknown): Promise<boolean> {
  const units = receiptUnits(receipt, requestId)
  if (units === null) return false
  const exactCostUnits = Number(units)
  const serializedReceipt = JSON.stringify(receipt)
  const chargeUnits = units >= SCALE ? (units + 1n) / 2n : null
  await withD1Retry(env, 'settle_usage', db => {
    const statements = []
    if (chargeUnits !== null) {
      // Round fractional half-units up to preserve the points ceiling. The raw cost stays in billing_usage.
      statements.push(db.prepare(`INSERT INTO billing_charges(usage_id, subject, receipt_units, due_points)
        SELECT id, subject, ?, ? FROM billing_usage WHERE id = ? AND upstream_id = ? AND status = 'pending'
          AND charge_user = 1
        ON CONFLICT(usage_id) DO NOTHING`).bind(Number(chargeUnits), Number((chargeUnits + SCALE - 1n) / SCALE), id, requestId))
    }
    statements.push(db.prepare(`UPDATE billing_usage SET status = 'settled', receipt = ?, cost_units = ?
      WHERE id = ? AND upstream_id = ? AND status = 'pending'`).bind(serializedReceipt, exactCostUnits, id, requestId))
    return db.batch(statements)
  })
  return true
}

export async function maintainPayments(env: BillingEnv, fetchImpl: FetchLike = fetch): Promise<void> {
  if (!active(env)) return
  const provider = walletProvider(env, fetchImpl)
  if (!provider) throw new Error('Jumeng direct billing is not configured')
  const now = Date.now()
  try {
    await database(env).prepare(`UPDATE billing_payments SET status = 'unknown', finished_at = ?
      WHERE status = 'sending' AND started_at <= ?`).bind(now, now - PAYMENT_CONFIRMATION_WINDOW).run()

    // One candidate per account per batch; skip-scan keeps scan cost O(active pending subjects), not O(total pending rows).
    for (let batch = 0; batch < 8 && Date.now() - now < 24_000; batch++) {
      const { results } = await database(env).prepare(`WITH RECURSIVE pending_subjects(subject) AS (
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
          ORDER BY charge_rowid LIMIT 4
        )
        SELECT c.usage_id, top.user_id
        FROM top_candidates top
        JOIN billing_charges c ON c.rowid = top.charge_rowid
        ORDER BY top.charge_rowid`)
        .all<{ usage_id: string; user_id: number }>()
      if (!results.length) break
      const settled = await Promise.allSettled(
        results.map(row => sendPayment(env, provider, row.usage_id, row.user_id, 'model_usage')),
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
  if (!active(env)) return walletError('wallet_unavailable', 404)
  const url = new URL(request.url)
  const path = url.pathname.slice('/api/client-auth/wallet'.length)
  if (path !== '' && path !== '/jumeng' && path !== '/entries') return walletError('wallet_not_found', 404)
  const headers = { 'cache-control': 'no-store' }
  if (request.method !== 'GET') {
    return Response.json({ code: 'wallet_method_not_allowed' }, { status: 405, headers: { ...headers, allow: 'GET' } })
  }
  try {
    if (!path) {
      const { account, state } = await withD1Retry(env, 'wallet_view', async db => ({
        account: await binding(db, subject),
        state: await debits(db, subject),
      }))
      return Response.json({
        currency: 'JM_POINT',
        jumeng: account && { userId: String(account.user_id), name: account.name },
        ...(!account && jumengBindingStatus && { jumengBindingStatus }),
        paymentStatus: state.debt > 0 ? 'payment_due' : state.unconfirmed ? 'payment_unconfirmed' : 'ready',
      } satisfies WalletView, { headers })
    }
    if (path === '/jumeng') {
      const account = await withD1Retry(env, 'wallet_jumeng_binding', db => binding(db, subject))
      if (!account) return walletError('wallet_jumeng_unbound', 409)
      const provider = walletProvider(env, fetchImpl)
      if (provider) {
        try {
          const balance = await provider.balance(account.user_id)
          return Response.json({ balance: String(balance), asOf: Date.now(), stale: false } satisfies WalletBalance, { headers })
        } catch { /* Display only a confirmed snapshot; never treat it as a fresh balance. */ }
      }
      const snapshot = await withD1Retry(env, 'wallet_jumeng_snapshot', db =>
        db.prepare(`SELECT provider_balance AS balance, finished_at AS asOf FROM billing_payments
          WHERE subject = ? AND user_id = ? AND status = 'confirmed' AND provider_balance IS NOT NULL ORDER BY id DESC LIMIT 1`)
          .bind(subject, account.user_id).first<{ balance: number; asOf: number }>())
      return snapshot
        ? Response.json({ balance: String(snapshot.balance), asOf: snapshot.asOf, stale: true } satisfies WalletBalance, { headers })
        : walletError('wallet_unavailable', 503)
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
          return walletError('wallet_invalid_cursor', 400)
        }
      }
    }
    const results = await withD1Retry(env, 'wallet_entries', async db => {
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
      const page = await db.prepare(`SELECT p.id AS payment_id, '' AS usage_id, p.started_at AS created_at,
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
        ORDER BY created_at DESC, payment_id DESC, usage_id DESC LIMIT ?5`)
        .bind(subject, before, paymentId, usageId, LEDGER_PAGE_SIZE + 1)
        .all<{ payment_id: number; usage_id: string; created_at: number; kind: PaymentKind; amount: number | null; model: string; discount_multiplier: 0.5 | null }>()
      return page.results
    })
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
    console.error({ error: 'wallet_request_unavailable', path: path || '/', retryable_d1: isRetryableD1Error(error), reason: errorSummary(error) })
    return walletError('wallet_unavailable', 503)
  }
}

function database(env: BillingEnv): Database {
  if (!env.ACCESS_DB) throw new Error('Wallet database unavailable')
  return env.ACCESS_DB.withSession('first-primary')
}

function active(env: BillingEnv): boolean {
  return env.STORYFLOW_BILLING_ENABLED === 'true'
}

function binding(db: Database, subject: string): Promise<Binding | null> {
  return db.prepare('SELECT user_id, name FROM billing_jumeng_bindings WHERE subject = ?').bind(subject).first<Binding>()
}

async function debtTotal(env: BillingEnv, subject: string): Promise<number> {
  return (await withD1Retry(env, 'admit_read_debt', db =>
    db.prepare(`SELECT COALESCE(SUM(due_points - paid_points), 0) AS debt FROM billing_charges c
      WHERE subject = ? AND status = 'debt' AND ${chargeHasNoUnknownPayment}`).bind(subject).first<number>('debt')))!
}

async function debits(db: Database, subject: string): Promise<Debits> {
  return (await db.prepare(`SELECT
    (SELECT COALESCE(SUM(due_points - paid_points), 0) FROM billing_charges c
      WHERE subject = ? AND status = 'debt' AND ${chargeHasNoUnknownPayment}) AS debt,
    EXISTS (SELECT 1 FROM billing_payments p JOIN billing_jumeng_bindings b ON b.user_id = p.user_id
      WHERE b.subject = ? AND p.status IN ('sending', 'unknown') AND (p.status = 'unknown' OR p.started_at <= ?)) AS unconfirmed`)
    .bind(subject, subject, Date.now() - PAYMENT_CONFIRMATION_WINDOW).first<Debits>())!
}

async function sendPayment(env: BillingEnv, provider: Provider, usageId: string, userId: number, kind: PaymentKind) {
  const requestId = crypto.randomUUID()
  const startedAt = Date.now()
  // The remote API cannot deduplicate a request. Persist the claim before attempting any network write.
  // Background cron yields on D1 overload instead of retrying claims; interactive debt collection retries briefly.
  const attempt = await withD1Retry(env, 'payment_claim', db =>
    db.prepare(`INSERT INTO billing_payments(request_id, usage_id, subject, user_id, kind, requested_points, started_at)
      SELECT ?, c.usage_id, c.subject, b.user_id, ?, c.due_points - c.paid_points, ?
      FROM billing_charges c JOIN billing_jumeng_bindings b USING(subject)
      WHERE c.usage_id = ? AND b.user_id = ? AND c.status = ?
      ON CONFLICT DO NOTHING RETURNING requested_points`)
      .bind(requestId, kind, startedAt, usageId, userId, kind === 'model_usage' ? 'pending' : 'debt')
      .first<{ requested_points: number }>(),
  kind === 'model_usage' ? { maxRetries: 0 } : undefined)
  if (!attempt) return null
  const requested = attempt.requested_points

  let result: Awaited<ReturnType<Provider['deduct']>>
  try {
    result = await provider.deduct(userId, requested, requestId)
  } catch {
    const failedAt = Date.now()
    try {
      await withD1Retry(env, 'payment_mark_unknown', db =>
        db.prepare(`UPDATE billing_payments SET status = 'unknown', finished_at = ?
          WHERE request_id = ? AND status = 'sending'`).bind(failedAt, requestId).run())
    } catch {
      // The claim stays in 'sending' and the sweeper marks it 'unknown' after the confirmation window.
    }
    console.warn({ error: 'wallet_payment_unconfirmed', request_id: requestId })
    return { status: 'unknown' as const }
  }

  const now = Date.now()
  const targetStatus = result.status === 'confirmed' ? 'confirmed' : 'not_applied'
  try {
    const committed = await withD1Retry(env, 'payment_commit', async (db, retryAttempt) => {
      const saved = result.status === 'confirmed'
        ? await db.prepare(`UPDATE billing_payments SET status = 'confirmed', confirmed_points = ?, provider_balance = ?,
            trace_id = ?, finished_at = ? WHERE request_id = ? AND status = 'sending' RETURNING id`)
          .bind(result.amount, result.balance, result.traceId, now, requestId).first('id')
        : await db.prepare(`UPDATE billing_payments SET status = 'not_applied', finished_at = ?
            WHERE request_id = ? AND status = 'sending' RETURNING id`).bind(now, requestId).first('id')
      if (saved !== null) return true
      if (retryAttempt > 0) {
        const current = await db.prepare('SELECT status FROM billing_payments WHERE request_id = ?')
          .bind(requestId).first<{ status: string }>()
        if (current?.status === targetStatus) return true
      }
      return false
    })
    if (committed) return { ...result, requested }
  } catch {
    // The claim remains held even when the receipt cannot be committed; the sweeper marks it unknown.
  }
  console.error({ error: 'wallet_payment_record_failed', request_id: requestId,
    ...(result.status === 'confirmed' ? { trace_id: result.traceId } : {}) })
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
