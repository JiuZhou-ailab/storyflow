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
type PaymentKind = WalletEntriesPage['items'][number]['kind']
type Debits = { debt: number; unconfirmed: number }
const SCALE = 1_000_000_000n
const USAGE_LIFETIME = 24 * 60 * 60 * 1000
const LATE_HEADERS = 20 * 60 * 1000
const PAYMENT_CONFIRMATION_WINDOW = 2 * 60 * 1000
const LEDGER_PAGE_SIZE = 50

// An unknown outcome isolates its own charge; a known debt still blocks admission while collection is in flight.
const chargeHasNoUnknownPayment = `NOT EXISTS (SELECT 1 FROM billing_payments p
  WHERE p.usage_id = c.usage_id AND p.status = 'unknown')`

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
    const db = database(env)
    if (await binding(db, subject)) return
    const account = await provider.findUser(feishuUnionId)
    if (!account) return
    await db.batch([
      db.prepare('INSERT INTO billing_wallets(subject) VALUES (?) ON CONFLICT DO NOTHING').bind(subject),
      db.prepare(`INSERT INTO billing_jumeng_bindings(subject, user_id, name)
        VALUES (?, ?, ?) ON CONFLICT DO NOTHING`).bind(subject, account.userId, account.name),
    ])
  } catch {
    // Authorization is independent of the wallet; retry account matching on next Feishu login.
    console.warn('wallet_jumeng_binding_unavailable')
    return 'lookup_failed'
  }
}

export async function admitBilling(env: BillingEnv, { subject, model }: BillingAdmission, fetchImpl: FetchLike = fetch): Promise<BillingAdmissionResult> {
  if (!active(env)) return { code: 'wallet_unavailable' }
  try {
    const db = database(env)
    const provider = walletProvider(env, fetchImpl)
    if (!provider) return { code: 'wallet_unavailable' }
    const account = await binding(db, subject)
    if (!account) return { code: 'wallet_jumeng_unbound' }
    const current = await debits(db, subject)

    let balance = await provider.balance(account.user_id)
    if (current.debt > 0) {
      if (!Number.isSafeInteger(current.debt) || balance < current.debt) return { code: 'wallet_payment_due' }
      const deadline = Date.now() + 8_000
      for (;;) {
        const charge = await db.prepare(`SELECT usage_id, due_points - paid_points AS remainder FROM billing_charges c
          WHERE subject = ? AND status = 'debt' AND ${chargeHasNoUnknownPayment} ORDER BY rowid LIMIT 1`).bind(subject)
          .first<{ usage_id: string; remainder: number }>()
        if (!charge) {
          // A concurrent collection can clear the debt after the initial balance read.
          balance = await provider.balance(account.user_id)
          break
        }
        if (balance < charge.remainder || Date.now() >= deadline) return { code: 'wallet_payment_due' }
        const result = await sendPayment(db, provider, charge.usage_id, account.user_id, 'debt_collection')
        if (!result) {
          if ((await debits(db, subject)).debt > 0) return { code: 'wallet_payment_due' }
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
    const admitted = await db.prepare(`INSERT INTO billing_usage(id, subject, model, created_at, next_attempt_at)
      SELECT ?, b.subject, ?, ?, ? FROM billing_jumeng_bindings b WHERE b.subject = ? AND b.user_id = ?
      AND NOT EXISTS (SELECT 1 FROM billing_charges c
        WHERE c.subject = b.subject AND c.status = 'debt' AND ${chargeHasNoUnknownPayment})`)
      .bind(id, model, now, now + LATE_HEADERS, subject, account.user_id).run()
    if (admitted.meta.changes === 1) return { id }
    return { code: (await debits(db, subject)).debt > 0 ? 'wallet_payment_due' : 'wallet_unavailable' }
  } catch { return { code: 'wallet_unavailable' } }
}

export async function recordUsage(env: BillingEnv, id: string, requestId: string | null): Promise<void> {
  const db = database(env)
  if (validNewApiRequestId(requestId)) {
    await db.prepare(`UPDATE OR IGNORE billing_usage SET upstream_id = ?, status = 'pending', next_attempt_at = ?
      WHERE id = ? AND status = 'started'`).bind(requestId, Date.now(), id).run()
  }
  await db.prepare(`UPDATE billing_usage SET status = 'unconfirmed' WHERE id = ? AND status = 'started'`).bind(id).run()
}

export async function recordUnchargedUsage(env: BillingEnv, { subject, model }: BillingAdmission, requestId: string | null): Promise<void> {
  const db = database(env)
  const upstreamId = validNewApiRequestId(requestId) ? requestId : null
  const now = Date.now()
  await db.batch([
    // Usage needs a subject row, not a linked Jumeng account or a balance.
    db.prepare('INSERT INTO billing_wallets(subject) VALUES (?) ON CONFLICT DO NOTHING').bind(subject),
    db.prepare(`INSERT INTO billing_usage(id, subject, model, status, upstream_id, created_at, next_attempt_at, charge_user)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT(upstream_id) DO NOTHING`)
      .bind(crypto.randomUUID(), subject, model, upstreamId ? 'pending' : 'unconfirmed', upstreamId, now, now),
  ])
}

function validNewApiRequestId(requestId: string | null): requestId is string {
  return requestId !== null && /^[A-Za-z0-9_-][A-Za-z0-9._~-]{0,127}$/.test(requestId)
}

export async function pendingUsage(env: BillingEnv): Promise<PendingModelUsage[]> {
  const db = database(env)
  const now = Date.now()
  await db.prepare(`UPDATE billing_usage SET status = 'unconfirmed' WHERE status = 'started' AND next_attempt_at <= ?`).bind(now).run()
  const rows = await db.prepare(`SELECT id, upstream_id AS requestId FROM billing_usage
    WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 80`)
    .bind(now).all<PendingModelUsage>()
  return rows.results
}

export async function deferUsage(env: BillingEnv, id: string): Promise<void> {
  const now = Date.now()
  await database(env).prepare(`UPDATE billing_usage SET next_attempt_at = ?,
    status = CASE WHEN created_at <= ? THEN 'unconfirmed' ELSE 'pending' END WHERE id = ? AND status = 'pending'`)
    .bind(now + 60_000, now - USAGE_LIFETIME, id).run()
}

export async function settleUsage(env: BillingEnv, id: string, requestId: string, receipt: unknown): Promise<boolean> {
  const units = receiptUnits(receipt, requestId)
  if (units === null) return false
  const db = database(env)
  const exactCostUnits = Number(units)
  const statements = []
  if (units >= SCALE) {
    // Round fractional half-units up to preserve the points ceiling. The raw cost stays in billing_usage.
    const chargeUnits = (units + 1n) / 2n
    statements.push(db.prepare(`INSERT INTO billing_charges(usage_id, subject, receipt_units, due_points)
      SELECT id, subject, ?, ? FROM billing_usage WHERE id = ? AND upstream_id = ? AND status = 'pending'
        AND charge_user = 1
      ON CONFLICT(usage_id) DO NOTHING`).bind(Number(chargeUnits), Number((chargeUnits + SCALE - 1n) / SCALE), id, requestId))
  }
  statements.push(db.prepare(`UPDATE billing_usage SET status = 'settled', receipt = ?, cost_units = ?
    WHERE id = ? AND upstream_id = ? AND status = 'pending'`).bind(JSON.stringify(receipt), exactCostUnits, id, requestId))
  await db.batch(statements)
  return true
}

export async function maintainPayments(env: BillingEnv, fetchImpl: FetchLike = fetch): Promise<void> {
  if (!active(env)) return
  const provider = walletProvider(env, fetchImpl)
  if (!provider) throw new Error('Jumeng direct billing is not configured')
  const db = database(env)
  const now = Date.now()
  await db.prepare(`UPDATE billing_payments SET status = 'unknown', finished_at = ?
    WHERE status = 'sending' AND started_at <= ?`).bind(now, now - PAYMENT_CONFIRMATION_WINDOW).run()

  // One candidate per account per batch; the unique index also serializes overlapping cron and requests.
  for (let batch = 0; batch < 8 && Date.now() - now < 24_000; batch++) {
    const { results } = await db.prepare(`SELECT c.usage_id, b.user_id FROM billing_charges c
      JOIN billing_jumeng_bindings b USING(subject)
      WHERE c.rowid IN (SELECT MIN(c.rowid) FROM billing_charges c
        JOIN billing_jumeng_bindings account USING(subject) WHERE c.status = 'pending'
        AND ${chargeHasNoUnknownPayment}
        AND NOT EXISTS (SELECT 1 FROM billing_payments p WHERE p.user_id = account.user_id AND p.status = 'sending')
        GROUP BY account.user_id ORDER BY MIN(c.rowid) LIMIT 4)`)
      .all<{ usage_id: string; user_id: number }>()
    if (!results.length) break
    await Promise.all(results.map(row => sendPayment(db, provider, row.usage_id, row.user_id, 'model_usage')))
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
    const db = database(env)
    if (!path) {
      const account = await binding(db, subject)
      const state = await debits(db, subject)
      return Response.json({
        currency: 'JM_POINT',
        jumeng: account && { userId: String(account.user_id), name: account.name },
        ...(!account && jumengBindingStatus && { jumengBindingStatus }),
        paymentStatus: state.debt > 0 ? 'payment_due' : state.unconfirmed ? 'payment_unconfirmed' : 'ready',
      } satisfies WalletView, { headers })
    }
    if (path === '/jumeng') {
      const account = await binding(db, subject)
      if (!account) return walletError('wallet_jumeng_unbound', 409)
      const provider = walletProvider(env, fetchImpl)
      if (provider) {
        try {
          const balance = await provider.balance(account.user_id)
          return Response.json({ balance: String(balance), asOf: Date.now(), stale: false } satisfies WalletBalance, { headers })
        } catch { /* Display only a confirmed snapshot; never treat it as a fresh balance. */ }
      }
      const snapshot = await db.prepare(`SELECT provider_balance AS balance, finished_at AS asOf FROM billing_payments
        WHERE subject = ? AND user_id = ? AND status = 'confirmed' AND provider_balance IS NOT NULL ORDER BY id DESC LIMIT 1`)
        .bind(subject, account.user_id).first<{ balance: number; asOf: number }>()
      return snapshot
        ? Response.json({ balance: String(snapshot.balance), asOf: snapshot.asOf, stale: true } satisfies WalletBalance, { headers })
        : walletError('wallet_unavailable', 503)
    }
    const cursor = url.searchParams.get('cursor')
    let before = Number.MAX_SAFE_INTEGER
    let paymentId = 0
    let usageId = ''
    if (cursor !== null) {
      const usageMatch = /^usage:([\w-]{1,128})$/.exec(cursor)
      let createdAt: number | null
      if (usageMatch) {
        usageId = usageMatch[1]!
        createdAt = await db.prepare('SELECT created_at FROM billing_usage WHERE id = ? AND subject = ?')
          .bind(usageId, subject).first<number>('created_at')
      } else {
        paymentId = Number(cursor)
        if (!/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(paymentId) || paymentId < 1) {
          return walletError('wallet_invalid_cursor', 400)
        }
        createdAt = await db.prepare('SELECT started_at FROM billing_payments WHERE id = ? AND subject = ?')
          .bind(paymentId, subject).first<number>('started_at')
      }
      if (createdAt === null) return Response.json({ items: [], nextCursor: null } satisfies WalletEntriesPage, { headers })
      before = createdAt
    }
    // Settlement writes the cost and any charge together. A receipted usage without a charge cost the user zero.
    // Match the rounded half-units from settlement before the charge is rounded to whole points.
    const { results } = await db.prepare(`SELECT p.id AS payment_id, '' AS usage_id, p.started_at AS created_at,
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
    const items = results.slice(0, LEDGER_PAGE_SIZE).map(row => ({
      id: row.payment_id ? String(row.payment_id) : `usage:${row.usage_id}`, kind: row.kind, model: row.model,
      amount: row.amount === null ? null : String(row.amount), createdAt: row.created_at,
      ...(row.discount_multiplier === 0.5 && { discountMultiplier: row.discount_multiplier }),
    }))
    return Response.json({
      items,
      nextCursor: results.length > LEDGER_PAGE_SIZE ? items[LEDGER_PAGE_SIZE - 1]!.id : null,
    } satisfies WalletEntriesPage, { headers })
  } catch { return walletError('wallet_unavailable', 503) }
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

async function debits(db: Database, subject: string): Promise<Debits> {
  return (await db.prepare(`SELECT
    (SELECT COALESCE(SUM(due_points - paid_points), 0) FROM billing_charges c
      WHERE subject = ? AND status = 'debt' AND ${chargeHasNoUnknownPayment}) AS debt,
    EXISTS (SELECT 1 FROM billing_payments p JOIN billing_jumeng_bindings b ON b.user_id = p.user_id
      WHERE b.subject = ? AND p.status IN ('sending', 'unknown') AND (p.status = 'unknown' OR p.started_at <= ?)) AS unconfirmed`)
    .bind(subject, subject, Date.now() - PAYMENT_CONFIRMATION_WINDOW).first<Debits>())!
}

async function sendPayment(db: Database, provider: Provider, usageId: string, userId: number, kind: PaymentKind) {
  const requestId = crypto.randomUUID()
  // The remote API cannot deduplicate a request. Persist the claim before attempting any network write.
  const attempt = await db.prepare(`INSERT INTO billing_payments(request_id, usage_id, subject, user_id, kind, requested_points, started_at)
    SELECT ?, c.usage_id, c.subject, b.user_id, ?, c.due_points - c.paid_points, ?
    FROM billing_charges c JOIN billing_jumeng_bindings b USING(subject)
    WHERE c.usage_id = ? AND b.user_id = ? AND c.status = ?
    ON CONFLICT DO NOTHING RETURNING requested_points`)
    .bind(requestId, kind, Date.now(), usageId, userId, kind === 'model_usage' ? 'pending' : 'debt')
    .first<{ requested_points: number }>()
  if (!attempt) return null
  const requested = attempt.requested_points

  let result: Awaited<ReturnType<Provider['deduct']>>
  try {
    result = await provider.deduct(userId, requested, requestId)
  } catch {
    await db.prepare(`UPDATE billing_payments SET status = 'unknown', finished_at = ?
      WHERE request_id = ? AND status = 'sending'`).bind(Date.now(), requestId).run()
    console.warn({ error: 'wallet_payment_unconfirmed', request_id: requestId })
    return { status: 'unknown' as const }
  }

  const now = Date.now()
  try {
    const saved = result.status === 'confirmed'
      ? await db.prepare(`UPDATE billing_payments SET status = 'confirmed', confirmed_points = ?, provider_balance = ?,
          trace_id = ?, finished_at = ? WHERE request_id = ? AND status = 'sending' RETURNING id`)
        .bind(result.amount, result.balance, result.traceId, now, requestId).first('id')
      : await db.prepare(`UPDATE billing_payments SET status = 'not_applied', finished_at = ?
          WHERE request_id = ? AND status = 'sending' RETURNING id`).bind(now, requestId).first('id')
    if (saved !== null) return { ...result, requested }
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
