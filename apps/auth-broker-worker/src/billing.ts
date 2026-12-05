import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types'
import type { BillingAdmission, BillingAdmissionResult, PendingModelUsage, WalletEntriesPage, WalletErrorCode, WalletTopup, WalletView } from '../../../packages/shared/src/billing'
import { object, walletProvider, type FetchLike, type WalletProviderEnv } from './wallet-provider'

export interface BillingEnv extends WalletProviderEnv {
  ACCESS_DB?: D1Database
  STORYFLOW_BILLING_ENABLED?: string
  STORYFLOW_ACCESS_ENFORCEMENT?: string
}

type Database = D1DatabaseSession
type Wallet = { balance_units: number; auto_topup: number; auto_topup_unconfirmed: number; user_id: number | null; name: string | null; phone_masked: string | null; pending: number }
type Topup = { id: string; user_id: number; kind: 'manual_topup' | 'auto_topup'; status: WalletTopup['status']; amount: number; credited_amount: number | null; failure_code: WalletErrorCode | null }
const SCALE = 1_000_000_000
const MAX_TOPUP = 9_007_199
const USAGE_LIFETIME = 24 * 60 * 60 * 1000
const LATE_HEADERS = 20 * 60 * 1000
const TOPUP_CONFIRMATION_WINDOW = 2 * 60 * 1000
const LEDGER_PAGE_SIZE = 50
const ID = /^[a-zA-Z0-9_-]{1,80}$/

function database(env: BillingEnv): Database {
  if (!env.ACCESS_DB) throw new Error('Wallet database unavailable')
  return env.ACCESS_DB.withSession('first-primary')
}

function formatUnits(units: number): string {
  const digits = String(Math.abs(units)).padStart(10, '0')
  const fraction = digits.slice(-9).replace(/0+$/, '')
  return `${units < 0 ? '-' : ''}${digits.slice(0, -9)}${fraction ? `.${fraction}` : ''}`
}

function receiptUnits(receipt: unknown, requestId: string): number | null {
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
  const units = BigInt(match[1]!) * BigInt(SCALE) + BigInt(fraction.padEnd(9, '0'))
  return units <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(units) : null
}

async function getWallet(db: Database, subject: string): Promise<Wallet> {
  const row = await db.prepare(`SELECT w.balance_units, w.auto_topup, w.auto_topup_unconfirmed, b.user_id, b.name, b.phone_masked,
    EXISTS (SELECT 1 FROM billing_topups t WHERE t.subject = w.subject AND t.status = 'pending') AS pending
    FROM billing_wallets w LEFT JOIN billing_jumeng_bindings b USING(subject) WHERE w.subject = ?`).bind(subject).first<Wallet>()
  return row ?? { balance_units: 0, auto_topup: 1, auto_topup_unconfirmed: 0, user_id: null, name: null, phone_masked: null, pending: 0 }
}

async function readWallet(db: Database, subject: string): Promise<WalletView> {
  const row = await getWallet(db, subject)
  return {
    currency: 'JM_POINT', balance: formatUnits(row.balance_units), autoTopup: row.auto_topup === 1,
    jumeng: row.user_id === null ? null : { name: row.name!, phoneMasked: row.phone_masked! }, pendingTopup: row.pending === 1,
    ...(row.auto_topup_unconfirmed ? { autoTopupUnconfirmed: true } : {}),
  }
}

export async function billingReady(env: BillingEnv): Promise<boolean> {
  try {
    if (env.STORYFLOW_BILLING_ENABLED !== 'true' || !walletProvider(env)) return false
    const db = database(env)
    await db.prepare(`SELECT w.auto_topup_unconfirmed, t.started_at FROM billing_wallets w
      LEFT JOIN billing_jumeng_bindings b USING(subject) LEFT JOIN billing_topups t USING(subject)
      LEFT JOIN billing_usage u USING(subject) LEFT JOIN billing_entries e USING(subject) LIMIT 0`).all()
    return true
  } catch { return false }
}

export async function bindJumengFromFeishu(env: BillingEnv, subject: string, phone: string, fetchImpl: FetchLike): Promise<void> {
  if (env.STORYFLOW_BILLING_ENABLED !== 'true') return
  const mobile = phone.replace(/^\+86/, '')
  if (!/^1[0-9]{10}$/.test(mobile)) return
  const provider = walletProvider(env, fetchImpl)
  if (!provider) return
  try {
    const db = database(env)
    if ((await getWallet(db, subject)).user_id !== null) return
    const account = await provider.findUser(mobile)
    if (!account) return
    await db.batch([
      db.prepare('INSERT INTO billing_wallets(subject) VALUES (?) ON CONFLICT DO NOTHING').bind(subject),
      db.prepare(`INSERT INTO billing_jumeng_bindings(subject, user_id, name, phone_masked)
        VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`).bind(subject, account.userId, account.name, `${mobile.slice(0, 3)}****${mobile.slice(-4)}`),
    ])
  } catch {
    // Authorization is independent of the wallet; retry account matching on next Feishu login.
    console.warn('wallet_jumeng_binding_unavailable')
  }
}

// ownerQuery is fixed SQL supplied by the billing operation. Amount is rounded only at the provider boundary.
function autoTopup(db: Database, ownerQuery: string, ...values: string[]) {
  return db.prepare(`INSERT INTO billing_topups(id, subject, user_id, kind, amount, created_at)
    SELECT ?, w.subject, b.user_id, 'auto_topup', MIN(${MAX_TOPUP}, (-w.balance_units + ${SCALE - 1}) / ${SCALE}), ?
    FROM billing_wallets w JOIN billing_jumeng_bindings b USING(subject)
    WHERE w.subject = (${ownerQuery}) AND w.auto_topup = 1 AND w.balance_units < 0
      AND w.auto_topup_unconfirmed = 0
    ON CONFLICT DO NOTHING`).bind(crypto.randomUUID(), Date.now(), ...values)
}

async function processTopup(db: Database, env: BillingEnv, id: string, fetchImpl: FetchLike = fetch): Promise<void> {
  const provider = walletProvider(env, fetchImpl)
  if (!provider) return
  const now = Date.now()
  // Reserving the whole requested credit in D1 before the single external debit also protects concurrent top-ups from overflow.
  const [, claim] = await db.batch<Topup>([
    db.prepare(`UPDATE billing_topups AS t SET amount = MIN(${MAX_TOPUP}, (-w.balance_units + ${SCALE - 1}) / ${SCALE})
      FROM billing_wallets w WHERE t.id = ? AND t.subject = w.subject AND t.status = 'pending'
        AND t.started_at IS NULL AND t.kind = 'auto_topup' AND w.balance_units < 0
        AND w.auto_topup = 1 AND w.auto_topup_unconfirmed = 0`).bind(id),
    db.prepare(`UPDATE billing_topups AS t SET started_at = ?
      FROM billing_wallets w WHERE t.id = ? AND t.subject = w.subject AND t.status = 'pending' AND t.started_at IS NULL
        AND (t.kind = 'manual_topup' OR (w.balance_units < 0 AND w.auto_topup = 1 AND w.auto_topup_unconfirmed = 0))
        AND t.amount * ${SCALE} <= ${Number.MAX_SAFE_INTEGER} - w.balance_units - COALESCE((
          SELECT SUM(r.amount * ${SCALE}) FROM billing_topups r
          WHERE r.subject = t.subject AND r.status = 'pending' AND r.started_at IS NOT NULL
        ), 0) RETURNING id, user_id, kind, amount`).bind(now, id),
    db.prepare(`UPDATE billing_topups SET status = 'failed', failure_code = 'wallet_topup_limit'
      WHERE id = ? AND status = 'pending' AND started_at IS NULL`).bind(id),
  ])
  const order = claim?.results[0]
  if (!order) return
  let confirmedTraceId: string | undefined
  try {
    const result = await provider.deduct(order.user_id, order.amount, `storyflow-${order.id}`)
    if (result.status === 'insufficient') {
      await db.prepare(`UPDATE billing_topups SET status = 'failed', failure_code = 'wallet_jumeng_insufficient_balance'
        WHERE id = ? AND status = 'pending'`).bind(id).run()
      return
    }
    confirmedTraceId = result.traceId
    const units = result.amount * SCALE
    const statements = [
      db.prepare(`INSERT INTO billing_entries(subject, kind, origin_id, amount_units, balance_after_units, created_at)
        SELECT t.subject, t.kind, t.id, ?, w.balance_units + ?, ? FROM billing_topups t JOIN billing_wallets w USING(subject)
        WHERE t.id = ? AND t.status = 'pending' ON CONFLICT(kind, origin_id) DO NOTHING`).bind(units, units, Date.now(), id),
      db.prepare(`UPDATE billing_topups SET status = 'succeeded', credited_amount = ?, trace_id = ?
        WHERE id = ? AND status = 'pending'`).bind(result.amount, result.traceId, id),
    ]
    if (order.kind === 'auto_topup' && result.amount === order.amount) {
      // A later model receipt can leave another shortfall while this transfer is in flight.
      statements.push(autoTopup(db, 'SELECT subject FROM billing_topups WHERE id = ?', id))
    }
    await db.batch(statements)
  } catch {
    console.warn('wallet_topup_unconfirmed', { id, traceId: confirmedTraceId })
    await db.prepare(`UPDATE billing_topups SET status = 'failed', failure_code = 'wallet_recharge_unconfirmed'
      WHERE id = ? AND status = 'pending'`).bind(id).run()
  }
}

export async function maintainTopups(env: BillingEnv, fetchImpl: FetchLike = fetch): Promise<void> {
  if (env.STORYFLOW_BILLING_ENABLED !== 'true') return
  const db = database(env)
  const cutoff = Date.now() - TOPUP_CONFIRMATION_WINDOW
  // A stopped Worker may already have sent the debit. Expire its claim without contacting the provider again.
  await db.prepare(`UPDATE billing_topups SET status = 'failed', failure_code = 'wallet_recharge_unconfirmed'
    WHERE status = 'pending' AND (started_at <= ? OR (kind = 'manual_topup' AND started_at IS NULL AND created_at <= ?))`)
    .bind(cutoff, cutoff).run()
  const rows = await db.prepare(`SELECT id FROM billing_topups WHERE status = 'pending' AND kind = 'auto_topup'
    AND started_at IS NULL ORDER BY created_at LIMIT 40`).all<{ id: string }>()
  for (let index = 0; index < rows.results.length; index += 5) {
    await Promise.all(rows.results.slice(index, index + 5).map(order => processTopup(db, env, order.id, fetchImpl)))
  }
}

async function getAutoOrder(db: Database, subject: string): Promise<Topup | null> {
  return db.prepare(`SELECT * FROM billing_topups WHERE subject = ? AND kind = 'auto_topup'
    AND status = 'pending'`).bind(subject).first<Topup>()
}

async function registerUsage(db: Database, subject: string, model: string): Promise<string | undefined> {
  const id = crypto.randomUUID()
  const now = Date.now()
  const admitted = await db.prepare(`INSERT INTO billing_usage(id, subject, model, created_at, next_attempt_at)
    SELECT ?, w.subject, ?, ?, ? FROM billing_wallets w LEFT JOIN billing_jumeng_bindings b USING(subject)
    WHERE w.subject = ? AND (w.balance_units > 0 OR (w.balance_units = 0 AND w.auto_topup = 1 AND b.user_id IS NOT NULL))`)
    .bind(id, model, now, now + LATE_HEADERS, subject).run()
  if (admitted.meta.changes === 1) return id
}

export async function admitBilling(env: BillingEnv, { subject, model }: BillingAdmission, fetchImpl: FetchLike = fetch): Promise<BillingAdmissionResult> {
  if (env.STORYFLOW_BILLING_ENABLED !== 'true' || env.STORYFLOW_ACCESS_ENFORCEMENT === 'legacy') return { code: 'wallet_unavailable' }
  try {
    const db = database(env)
    let id = await registerUsage(db, subject, model)
    if (id) return { id }
    const wallet = await getWallet(db, subject)
    if (wallet.auto_topup !== 1 || wallet.user_id === null) return { code: 'wallet_insufficient_balance' }
    if (wallet.balance_units >= 0) {
      id = await registerUsage(db, subject, model)
      return id ? { id } : { code: 'wallet_recharge_pending' }
    }
    if (wallet.auto_topup_unconfirmed) return { code: 'wallet_recharge_unconfirmed' }
    if (!walletProvider(env, fetchImpl)) return { code: 'wallet_unavailable' }
    await autoTopup(db, '?', subject).run()
    const order = await getAutoOrder(db, subject)
    if (order) await processTopup(db, env, order.id, fetchImpl)
    id = await registerUsage(db, subject, model)
    if (id) return { id }
    const current = await getWallet(db, subject)
    if (current.auto_topup !== 1 || current.user_id === null) return { code: 'wallet_insufficient_balance' }
    if (current.auto_topup_unconfirmed) return { code: 'wallet_recharge_unconfirmed' }
    if (order) {
      const result = await db.prepare('SELECT status, failure_code FROM billing_topups WHERE id = ?').bind(order.id).first<Topup>()
      if (result?.failure_code === 'wallet_jumeng_insufficient_balance' || result?.status === 'succeeded' && !await getAutoOrder(db, subject)) {
        return { code: 'wallet_jumeng_insufficient_balance' }
      }
      if (result?.failure_code === 'wallet_topup_limit') return { code: 'wallet_unavailable' }
    }
    return { code: 'wallet_recharge_pending' }
  } catch { return { code: 'wallet_unavailable' } }
}

export async function recordUsage(env: BillingEnv, id: string, requestId: string | null): Promise<void> {
  const db = database(env)
  if (requestId && /^[\w.:-]{1,192}$/.test(requestId)) {
    await db.prepare(`UPDATE OR IGNORE billing_usage SET upstream_id = ?, status = 'pending', next_attempt_at = ?
      WHERE id = ? AND status = 'started'`).bind(requestId, Date.now(), id).run()
  }
  await db.prepare(`UPDATE billing_usage SET status = 'unconfirmed' WHERE id = ? AND status = 'started'`).bind(id).run()
}

export async function pendingUsage(env: BillingEnv): Promise<PendingModelUsage[]> {
  const db = database(env)
  const now = Date.now()
  await db.prepare(`UPDATE billing_usage SET status = 'unconfirmed' WHERE status = 'started' AND next_attempt_at <= ?`).bind(now).run()
  const rows = await db.prepare(`SELECT id, upstream_id AS requestId FROM billing_usage
    WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 80`).bind(now)
    .all<{ id: string; requestId: string }>()
  return rows.results
}

export async function deferUsage(env: BillingEnv, id: string): Promise<void> {
  const now = Date.now()
  await database(env).prepare(`UPDATE billing_usage SET next_attempt_at = ?,
    status = CASE WHEN created_at <= ? THEN 'unconfirmed' ELSE 'pending' END WHERE id = ? AND status = 'pending'`)
    .bind(now + 60_000, now - USAGE_LIFETIME, id).run()
}

export async function settleUsage(env: BillingEnv, id: string, requestId: string, receipt: unknown, fetchImpl: FetchLike = fetch): Promise<boolean> {
  const units = receiptUnits(receipt, requestId)
  if (units === null) return false
  const db = database(env)
  const [, , updated] = await db.batch<{ subject: string }>([
    db.prepare(`INSERT INTO billing_entries(subject, kind, origin_id, amount_units, balance_after_units, model, created_at)
      SELECT u.subject, 'model_usage', u.id, ?, w.balance_units - ?, u.model, ? FROM billing_usage u JOIN billing_wallets w USING(subject)
      WHERE u.id = ? AND u.upstream_id = ? AND u.status = 'pending' ON CONFLICT(kind, origin_id) DO NOTHING`)
      .bind(-units, units, Date.now(), id, requestId),
    autoTopup(db, "SELECT subject FROM billing_usage WHERE id = ? AND upstream_id = ? AND status = 'pending'", id, requestId),
    db.prepare(`UPDATE billing_usage SET status = 'settled', receipt = ? WHERE id = ? AND upstream_id = ? AND status = 'pending' RETURNING subject`)
      .bind(JSON.stringify(receipt), id, requestId),
  ])
  const subject = updated?.results[0]?.subject
  if (subject) {
    const order = await getAutoOrder(db, subject)
    if (order) await processTopup(db, env, order.id, fetchImpl)
  }
  return true
}

function walletError(code: string, status: number): Response {
  return Response.json({ code, error: code }, { status, headers: { 'cache-control': 'no-store' } })
}

async function topupResponse(db: Database, subject: string, id: string, key: 'id' | 'client_request_id' = 'id'): Promise<Response> {
  const row = await db.prepare(`SELECT * FROM billing_topups WHERE subject = ? AND ${key} = ?`).bind(subject, id).first<Topup>()
  if (!row) return walletError('wallet_topup_not_found', 404)
  const view: WalletTopup = {
    id: row.id, status: row.status, amount: String(row.amount),
    creditedAmount: row.credited_amount === null ? null : String(row.credited_amount),
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
  }
  return Response.json(view, { status: row.status === 'pending' ? 202 : 200, headers: { 'cache-control': 'no-store' } })
}

export async function walletRequest(request: Request, env: BillingEnv, subject: string, fetchImpl: FetchLike): Promise<Response> {
  if (env.STORYFLOW_BILLING_ENABLED !== 'true') return walletError('wallet_unavailable', 404)
  const url = new URL(request.url)
  const path = url.pathname.slice('/api/client-auth/wallet'.length)
  const headers = { 'cache-control': 'no-store' }
  try {
    const db = database(env)
    if (request.method === 'GET') {
      if (!path) return Response.json(await readWallet(db, subject), { headers })
      if (path === '/jumeng') {
        const row = await getWallet(db, subject)
        if (row.user_id === null) return walletError('wallet_jumeng_unbound', 409)
        const provider = walletProvider(env, fetchImpl)
        if (!provider) return walletError('wallet_unavailable', 503)
        return Response.json({ balance: String(await provider.balance(row.user_id)) }, { headers })
      }
      if (path === '/entries') {
        const cursor = url.searchParams.get('cursor')
        if (cursor !== null && (!/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(Number(cursor)) || Number(cursor) < 1)) {
          return walletError('wallet_invalid_cursor', 400)
        }
        const { results } = await db.prepare(`SELECT id, kind, amount_units, balance_after_units, model, created_at FROM billing_entries
          WHERE subject = ? AND id < ? ORDER BY id DESC LIMIT ?`)
          .bind(subject, cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor), LEDGER_PAGE_SIZE + 1)
          .all<{ id: number; kind: WalletEntriesPage['items'][number]['kind']; amount_units: number; balance_after_units: number; model: string | null; created_at: number }>()
        const view: WalletEntriesPage = {
          items: results.slice(0, LEDGER_PAGE_SIZE).map(row => ({ id: String(row.id), kind: row.kind, amount: formatUnits(row.amount_units),
            balanceAfter: formatUnits(row.balance_after_units), ...(row.model ? { model: row.model } : {}), createdAt: row.created_at })),
          nextCursor: results.length > LEDGER_PAGE_SIZE ? String(results[LEDGER_PAGE_SIZE - 1]!.id) : null,
        }
        return Response.json(view, { headers })
      }
      if (path.startsWith('/topups/') && ID.test(path.slice(8))) return topupResponse(db, subject, path.slice(8))
      if (path === '/topups') {
        const requestId = url.searchParams.get('requestId')
        return requestId && ID.test(requestId)
          ? topupResponse(db, subject, requestId, 'client_request_id')
          : walletError('wallet_invalid_request', 400)
      }
    }
    if (request.method === 'PATCH' && path === '/auto-topup') {
      const body = object(await request.json().catch(() => null))
      if (typeof body?.enabled !== 'boolean') return walletError('wallet_invalid_request', 400)
      const statements = [db.prepare(`INSERT INTO billing_wallets(subject, auto_topup) VALUES (?, ?)
        ON CONFLICT(subject) DO UPDATE SET auto_topup = excluded.auto_topup`).bind(subject, body.enabled ? 1 : 0)]
      if (body.enabled) statements.push(autoTopup(db, '?', subject))
      await db.batch(statements)
      return Response.json(await readWallet(db, subject), { headers })
    }
    if (request.method === 'POST' && path === '/topups') {
      const body = object(await request.json().catch(() => null))
      const id = body?.requestId
      const amount = typeof body?.amount === 'string' && /^[1-9]\d{0,6}$/.test(body.amount) ? Number(body.amount) : 0
      if (typeof id !== 'string' || !ID.test(id) || amount < 1 || amount > MAX_TOPUP) return walletError('wallet_invalid_request', 400)
      if (!walletProvider(env, fetchImpl)) return walletError('wallet_unavailable', 503)
      const submitted = await db.prepare(`INSERT INTO billing_topups(id, subject, user_id, kind, client_request_id, amount, created_at)
        SELECT ?, subject, user_id, 'manual_topup', ?, ?, ? FROM billing_jumeng_bindings WHERE subject = ? ON CONFLICT DO NOTHING RETURNING id`)
        .bind(crypto.randomUUID(), id, amount, Date.now(), subject).first<{ id: string }>()
      const order = await db.prepare('SELECT id, amount FROM billing_topups WHERE subject = ? AND client_request_id = ?')
        .bind(subject, id).first<{ id: string; amount: number }>()
      if (!order) return walletError('wallet_jumeng_unbound', 409)
      if (order.amount !== amount) return walletError('wallet_topup_conflict', 409)
      if (submitted) await processTopup(db, env, submitted.id, fetchImpl)
      return topupResponse(db, subject, order.id)
    }
    return walletError('wallet_not_found', 404)
  } catch { return walletError('wallet_unavailable', 503) }
}
