import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { exportPKCS8, generateKeyPair } from 'jose'
import { Miniflare, type Request as WorkerRequest } from 'miniflare'
import { handleRequest, type Env } from './index'
import { admitBilling, billingReady, deferUsage, maintainPayments, pendingUsage, recordUnchargedUsage, recordUsage, settleUsage } from './billing'
import type { D1Database, D1DatabaseSession, D1PreparedStatement } from '@cloudflare/workers-types'
import type { WalletBalance, WalletEntriesPage, WalletView } from '../../../packages/shared/src/billing'

const costMigration = '0007_record_hosted_usage_costs.sql'
const indexMigration = '0010_billing_query_indexes.sql'
const migrationFiles = ['0001_managed_access.sql', '0002_access_audit.sql', '0003_billing.sql', '0004_jumeng_union_id.sql', '0005_direct_jumeng_payments.sql', '0006_isolate_pending_payments.sql', costMigration, '0008_wallet_history.sql', indexMigration]
async function migrate(db: Awaited<ReturnType<Miniflare['getD1Database']>>, file: string) {
  const sql = await readFile(join(process.argv[2]!, 'migrations', file), 'utf8')
  await db.batch(sql.split(file.startsWith('0001') ? ';' : '-- statement').filter(part => part.trim()).map(part => db.prepare(part)))
}

const mf = new Miniflare({ modules: true, script: 'export default {fetch() { return new Response() }}', d1Databases: ['ACCESS_DB'] })
const wallClock = Date.now
try {
  const db = await mf.getD1Database('ACCESS_DB')
  for (const file of migrationFiles) {
    if (file === '0004_jumeng_union_id.sql') {
      await db.batch([
        db.prepare("INSERT INTO billing_wallets(subject, balance_units) VALUES ('feishu:test-author', 8000000000)"),
        db.prepare("INSERT INTO billing_jumeng_bindings(subject, user_id, name, phone_masked) VALUES ('feishu:test-author', 999, 'Legacy binding', 'legacy')"),
        db.prepare("INSERT INTO billing_usage(id, subject, model, status, upstream_id, created_at, next_attempt_at) VALUES ('legacy', 'feishu:test-author', 'legacy-model', 'pending', 'legacy-receipt', 1, 1)"),
      ])
    }
    if (file === costMigration) {
      assert.equal(await billingReady({ ACCESS_DB: db }), false)
      await db.batch([
        db.prepare(`INSERT INTO billing_usage(id, subject, model, status, upstream_id, created_at, next_attempt_at)
          VALUES ('full-price', 'feishu:test-author', 'legacy-model', 'settled', 'full-price-receipt', 1, 1)`),
        db.prepare(`INSERT INTO billing_charges(usage_id, subject, receipt_units, due_points, paid_points, status)
          VALUES ('full-price', 'feishu:test-author', 6000000000, 6, 6, 'settled')`),
      ])
    }
    if (file === indexMigration) {
      // Deploy-window guard: before 0010 applies, dual IN(...) predicates must already avoid full table scans.
      const preMaintainPlan = (await db.prepare(`EXPLAIN QUERY PLAN
        WITH RECURSIVE pending_subjects(subject) AS (
          SELECT MIN(subject) FROM billing_charges WHERE status = 'pending'
          UNION ALL
          SELECT (SELECT MIN(subject) FROM billing_charges WHERE status = 'pending' AND subject > ps.subject)
          FROM pending_subjects ps WHERE ps.subject IS NOT NULL
        ),
        candidates AS MATERIALIZED (
          SELECT (SELECT c.rowid FROM billing_charges c
            WHERE c.subject = ps.subject AND c.status = 'pending'
              AND NOT EXISTS (SELECT 1 FROM billing_payments p
                WHERE p.usage_id = c.usage_id AND p.status IN ('sending', 'unknown') AND p.status = 'unknown')
            ORDER BY c.rowid LIMIT 1) AS charge_rowid, b.user_id
          FROM pending_subjects ps JOIN billing_jumeng_bindings b ON b.subject = ps.subject
          WHERE ps.subject IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM billing_payments p WHERE p.user_id = b.user_id AND p.status = 'sending')
        ),
        top_candidates AS (SELECT charge_rowid, user_id FROM candidates WHERE charge_rowid IS NOT NULL ORDER BY charge_rowid LIMIT 4)
        SELECT c.usage_id, top.user_id FROM top_candidates top JOIN billing_charges c ON c.rowid = top.charge_rowid ORDER BY top.charge_rowid`).all<{ detail: string }>()).results.map(r => r.detail)
      assert(preMaintainPlan.some(d => d.includes('billing_one_unresolved_charge_payment')), preMaintainPlan.join('\n'))
      assert(!preMaintainPlan.some(d => d === 'SCAN p'), preMaintainPlan.join('\n'))
      const prePendingPlan = (await db.prepare(`EXPLAIN QUERY PLAN
        SELECT id, upstream_id FROM billing_usage
        WHERE status IN ('started', 'pending') AND status = 'pending' AND next_attempt_at <= 1 ORDER BY next_attempt_at LIMIT 80`).all<{ detail: string }>()).results.map(r => r.detail)
      assert(prePendingPlan.some(d => d.includes('billing_due_usage')), prePendingPlan.join('\n'))
      assert(!prePendingPlan.some(d => d === 'SCAN billing_usage'), prePendingPlan.join('\n'))
    }
    await migrate(db, file)
  }
  // Post-0010 query-plan regression guards: no full table scans on billing_payments or billing_usage.
  const postMaintainPlan = (await db.prepare(`EXPLAIN QUERY PLAN
    WITH RECURSIVE pending_subjects(subject) AS (
      SELECT MIN(subject) FROM billing_charges WHERE status = 'pending'
      UNION ALL
      SELECT (SELECT MIN(subject) FROM billing_charges WHERE status = 'pending' AND subject > ps.subject)
      FROM pending_subjects ps WHERE ps.subject IS NOT NULL
    ),
    candidates AS MATERIALIZED (
      SELECT (SELECT c.rowid FROM billing_charges c
        WHERE c.subject = ps.subject AND c.status = 'pending'
          AND NOT EXISTS (SELECT 1 FROM billing_payments p
            WHERE p.usage_id = c.usage_id AND p.status IN ('sending', 'unknown') AND p.status = 'unknown')
        ORDER BY c.rowid LIMIT 1) AS charge_rowid, b.user_id
      FROM pending_subjects ps JOIN billing_jumeng_bindings b ON b.subject = ps.subject
      WHERE ps.subject IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM billing_payments p WHERE p.user_id = b.user_id AND p.status = 'sending')
    ),
    top_candidates AS (SELECT charge_rowid, user_id FROM candidates WHERE charge_rowid IS NOT NULL ORDER BY charge_rowid LIMIT 4)
    SELECT c.usage_id, top.user_id FROM top_candidates top JOIN billing_charges c ON c.rowid = top.charge_rowid ORDER BY top.charge_rowid`).all<{ detail: string }>()).results.map(r => r.detail)
  assert(postMaintainPlan.some(d => d.includes('COVERING INDEX billing_unknown_payments_by_usage')), postMaintainPlan.join('\n'))
  assert(!postMaintainPlan.some(d => d === 'SCAN p'), postMaintainPlan.join('\n'))
  const postStartedPlan = (await db.prepare(`EXPLAIN QUERY PLAN
    SELECT id FROM billing_usage WHERE status IN ('started', 'pending') AND status = 'started' AND next_attempt_at <= 1`).all<{ detail: string }>()).results.map(r => r.detail)
  assert(postStartedPlan.some(d => d.includes('billing_due_started_usage')), postStartedPlan.join('\n'))
  const postPendingPlan = (await db.prepare(`EXPLAIN QUERY PLAN
    SELECT id, upstream_id FROM billing_usage WHERE status IN ('started', 'pending') AND status = 'pending' AND next_attempt_at <= 1 ORDER BY next_attempt_at LIMIT 80`).all<{ detail: string }>()).results.map(r => r.detail)
  assert(postPendingPlan.some(d => d.includes('COVERING INDEX billing_due_pending_usage')), postPendingPlan.join('\n'))
  const postDebitsPlan = (await db.prepare(`EXPLAIN QUERY PLAN
    SELECT
      (SELECT COALESCE(SUM(due_points - paid_points), 0) FROM billing_charges c
        WHERE subject = 'feishu:test-author' AND status = 'debt'
          AND NOT EXISTS (SELECT 1 FROM billing_payments p WHERE p.usage_id = c.usage_id AND p.status IN ('sending', 'unknown') AND p.status = 'unknown')) AS debt,
      EXISTS (SELECT 1 FROM billing_payments p JOIN billing_jumeng_bindings b ON b.user_id = p.user_id
        WHERE b.subject = 'feishu:test-author' AND p.status IN ('sending', 'unknown') AND (p.status = 'unknown' OR p.started_at <= 1)) AS unconfirmed`).all<{ detail: string }>()).results.map(r => r.detail)
  assert(postDebitsPlan.some(d => d.includes('COVERING INDEX billing_unknown_payments_by_usage')), postDebitsPlan.join('\n'))
  assert(postDebitsPlan.some(d => d.includes('COVERING INDEX billing_unresolved_payments_by_user')), postDebitsPlan.join('\n'))
  assert(!postDebitsPlan.some(d => d === 'SCAN p'), postDebitsPlan.join('\n'))
  const { privateKey } = await generateKeyPair('ES256', { extractable: true })
  const brokerBindings = {
    STORYFLOW_ACCESS_ENFORCEMENT: 'legacy',
    CRAFT_WEBUI_FEISHU_APP_ID: 'fake-feishu', CRAFT_WEBUI_FEISHU_APP_SECRET: 'fake-feishu-secret', CRAFT_WEBUI_FEISHU_ALLOW_ALL_USERS: 'true',
    CRAFT_WEBUI_FEISHU_SCOPE: 'contact:user.id:readonly,contact:user.phone:readonly',
    STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET: 'fake-app-session-secret', STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: 'fake-model-secret',
    STORYFLOW_TOOL_GATEWAY_JWT_PRIVATE_KEY: await exportPKCS8(privateKey),
    STORYFLOW_SKILLS_MARKET_JWT_CURRENT_SECRET: 'fake-market-secret',
    JUMENG_WALLET_BASE_URL: 'https://jumeng.test/gw', JUMENG_WALLET_INTERNAL_KEY: 'fake-internal-key', JUMENG_WALLET_DEDUCTION_TYPE: 'storyflow_topup',
  }
  const recordedMetrics: Array<{ blobs?: unknown[]; doubles?: number[]; indexes?: unknown[] }> = []
  const env: Env = {
    ...brokerBindings,
    ACCESS_DB: db,
    METRICS: {
      writeDataPoint(point) {
        if (point) recordedMetrics.push(point)
      },
    },
  }
  let clock = Date.now()
  Date.now = () => clock
  let feishuOpenId = 'test-author'
  let unionId: string | undefined = 'on_author'
  let bindings = 0
  let balanceReads = 0
  let lookupResponse: (() => Response) | undefined
  let balance = 40
  let omitBalance = false
  let failBalance = false
  let loseReceipt = false
  let onDebit: (() => Promise<void>) | undefined
  let buildDebitResponse: ((debit: { requestId: string; amount: number; balance: number }) => Response) | undefined
  const debits: Array<{ id: string; points: number }> = []
  const external = async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(input instanceof Request ? input.url : input).pathname
    if (path.endsWith('/oauth/token')) return Response.json({ access_token: 'fake-token' })
    if (path.endsWith('/user_info')) return Response.json({ data: { open_id: feishuOpenId, union_id: unionId, mobile: 'unused' } })
    assert.equal(new Headers(init?.headers).get('x-internal-key'), 'fake-internal-key')
    const body = JSON.parse(String(init?.body))
    if (path.endsWith('/getUserBalanceByMobile')) {
      assert.deepEqual(body, { feishuUuid: 'on_author' })
      bindings++
      return lookupResponse?.() ?? Response.json({ code: '0', result: { userId: 7, nickName: 'Author', balance } })
    }
    assert.equal(body.userId, 7)
    if (path.endsWith('/pointBalance')) {
      balanceReads++
      if (failBalance) return Response.json({ code: 500 }, { status: 503 })
      return Response.json({ code: '0', result: { userId: 7, balance } })
    }
    assert.equal(path, '/gw/storyboard/internal/pointDeduct')
    assert.equal(body.deductionType, 'storyflow_topup')
    assert(Number.isSafeInteger(body.amount) && body.amount > 0)
    assert(!debits.some(debit => debit.id === body.requestId), 'Replayed a non-idempotent debit')
    debits.push({ id: body.requestId, points: body.amount })
    if (balance === 0) return Response.json({ code: '500', msg: 'point balance is insufficient' })
    const amount = Math.min(body.amount, balance)
    if (onDebit) await onDebit()
    balance -= amount
    if (loseReceipt) { loseReceipt = false; throw new Error('provider deducted before disconnect') }
    if (buildDebitResponse) return buildDebitResponse({ requestId: body.requestId, amount, balance })
    return Response.json({ code: '0', result: { amount, ...(omitBalance ? {} : { balance }), operation: 'deduct' }, traceId: `receipt-${body.requestId}` })
  }
  const http = (path: string, method = 'GET', token?: string, body?: object) => handleRequest(new Request(`https://auth.test/api/client-auth/${path}`, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }), env, external)
  const signIn = async () => {
    const response = await http('feishu/exchange', 'POST', undefined, { code: 'authorization', redirectUri: 'http://localhost:6477/callback', codeVerifier: 'desktop-verifier' })
    assert.equal(response.status, 200)
    const data = await response.json() as { appSessionToken: string; user: Record<string, unknown> }
    assert(!('unionId' in data.user) && !('mobile' in data.user))
    return data.appSessionToken
  }
  assert(await billingReady(env))
  assert.equal(await billingReady({ ...env, JUMENG_WALLET_DEDUCTION_TYPE: undefined }), false)
  assert.equal(await billingReady({ ACCESS_DB: db }), false)
  const readyRequest = () => new Request('https://auth.test/ready')
  assert.equal((await handleRequest(readyRequest(), env, external)).status, 200)
  assert.equal((await handleRequest(readyRequest(), { ...env, ACCESS_DB: undefined }, external)).status, 503)
  assert.equal((await handleRequest(readyRequest(), { ...env, JUMENG_WALLET_DEDUCTION_TYPE: undefined }, external)).status, 503)
  assert.equal((await http('wallet')).status, 401)
  assert.equal((await (await http('feishu/config')).json() as { scope: string }).scope, 'contact:user.id:readonly')
  const token = await signIn()
  const view = async (session = token) => {
    const response = await http('wallet', 'GET', session)
    assert.equal(response.status, 200)
    return response.json() as Promise<WalletView>
  }
  const entries = async (session = token, cursor?: string) => {
    const reply = await http(`wallet/entries${cursor ? `?${new URLSearchParams({ cursor })}` : ''}`, 'GET', session)
    assert.equal(reply.status, 200)
    return reply.json() as Promise<WalletEntriesPage>
  }
  assert.deepEqual(await view(), { currency: 'JM_POINT', paymentStatus: 'ready', jumeng: { name: 'Author', userId: '7' } })
  assert.equal(bindings, 1)
  assert.equal((await http('wallet/auto-topup', 'PATCH', token, { enabled: false })).status, 404)
  assert.equal((await http('wallet/topups', 'POST', token, { amount: '2' })).status, 404)
  assert.equal((await http('wallet', 'POST', token)).status, 405)
  assert.equal((await http('wallet/entries?cursor=nope', 'GET', token)).status, 400)
  assert.deepEqual(await pendingUsage(env), [])
  assert(await settleUsage(env, 'legacy', 'legacy-receipt', usage('legacy-receipt', '6')))
  assert(await settleUsage(env, 'full-price', 'full-price-receipt', usage('full-price-receipt', '6')))
  assert.deepEqual(await db.prepare("SELECT due_points, paid_points FROM billing_charges WHERE usage_id = 'full-price'").first(),
    { due_points: 6, paid_points: 6 })

  const owner = { subject: 'feishu:test-author', model: 'gpt-5.6-sol' }
  const admit = () => admitBilling(env, owner, external)
  const record = async (requestId: string) => {
    const admitted = await admit()
    assert('id' in admitted, JSON.stringify(admitted))
    await recordUsage(env, admitted.id, requestId)
    return admitted.id
  }
  const settle = async (requestId: string, cost: string) => {
    const id = await record(requestId)
    assert(await settleUsage(env, id, requestId, usage(requestId, cost)))
    return id
  }
  const first = await record('first')
  assert.deepEqual(await pendingUsage(env), [{ id: first, requestId: 'first' }])
  assert.equal(await settleUsage(env, first, 'first', usage('other', '50')), false)
  assert.equal(await settleUsage(env, first, 'first', usage('first', '1', 'USD')), false)
  assert(await settleUsage(env, first, 'first', usage('first', '2.000000001')))
  assert(await settleUsage(env, first, 'first', usage('first', '2.000000001')))
  const zero = await settle('zero', '0')
  const exactCosts = await db.prepare(`SELECT upstream_id, cost_units FROM billing_usage
    WHERE upstream_id IN ('first', 'zero') ORDER BY upstream_id`).all()
  assert.deepEqual(exactCosts.results, [
    { upstream_id: 'first', cost_units: 2_000_000_001 },
    { upstream_id: 'zero', cost_units: 0 },
  ])
  assert.equal(debits.length, 0) // Streaming request admission and receipt writes never call pointDeduct.
  assert.deepEqual((await entries()).items, [{
    id: `usage:${zero}`, kind: 'model_usage', model: owner.model, amount: '0', createdAt: clock, discountMultiplier: 0.5,
  }])

  const sent = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  onDebit = () => { sent.resolve(); return release.promise }
  const worker = maintainPayments(env, external)
  try {
    await Promise.race([sent.promise, worker.then(() => { throw new Error('Expected a claimed payment') })])
    await maintainPayments(env, external)
    assert.deepEqual(debits.map(debit => debit.points), [2])
  } finally { release.resolve(); await worker; onDebit = undefined }
  assert.equal(balance, 38)
  assert.deepEqual((await entries()).items.map(row => [row.kind, row.amount, row.discountMultiplier]),
    [['model_usage', '-2', 0.5], ['model_usage', '0', 0.5]])
  const live = await (await http('wallet/jumeng', 'GET', token)).json() as WalletBalance
  assert.deepEqual(live, { balance: '38', asOf: clock, stale: false })
  failBalance = true
  const snapshot = await (await http('wallet/jumeng', 'GET', token)).json() as WalletBalance
  assert.deepEqual(snapshot, { ...live, stale: true })
  assert.deepEqual(await admit(), { code: 'wallet_unavailable' })
  failBalance = false

  balance = 1
  await settle('partial', '4.000000001')
  await maintainPayments(env, external)
  assert.deepEqual(debits.map(debit => debit.points), [2, 3])
  assert.equal((await entries()).items[0]?.amount, '-1')
  assert.equal((await view()).paymentStatus, 'payment_due')
  balance = 1
  assert.deepEqual(await admit(), { code: 'wallet_payment_due' })
  assert.equal(debits.length, 2)
  balance = 2
  const collecting = Promise.withResolvers<void>()
  const finishCollection = Promise.withResolvers<void>()
  onDebit = () => { collecting.resolve(); return finishCollection.promise }
  const firstAdmission = admit()
  try {
    await Promise.race([collecting.promise, firstAdmission.then(() => { throw new Error('Expected debt collection to be in flight') })])
    assert.equal(balance, 2)
    assert.deepEqual(await admit(), { code: 'wallet_payment_due' })
    assert.equal(debits.length, 3)
  } finally {
    finishCollection.resolve()
    onDebit = undefined
    await firstAdmission
  }
  assert.deepEqual(await firstAdmission, { code: 'wallet_jumeng_insufficient_balance' })
  assert.deepEqual(debits.map(debit => debit.points), [2, 3, 2])
  assert.deepEqual((await entries()).items.slice(0, 2).map(row => [row.kind, row.amount, row.discountMultiplier]),
    [['debt_collection', '-2', undefined], ['model_usage', '-1', 0.5]])
  assert.equal((await view()).paymentStatus, 'ready')

  balance = 9
  await settle('unknown', '1')
  await settle('backlog', '2.1')
  loseReceipt = true
  await maintainPayments(env, external)
  assert('id' in await admit())
  const unknown = debits[3]!
  assert.equal((await view()).paymentStatus, 'payment_unconfirmed')
  assert.deepEqual((await entries()).items.slice(0, 2).map(row => row.amount), ['-2', null])
  await http('wallet/jumeng', 'GET', token)
  await maintainPayments(env, external)
  assert.deepEqual(debits.map(debit => debit.points), [2, 3, 2, 1, 2])
  balance = 0
  assert.deepEqual(await admit(), { code: 'wallet_jumeng_insufficient_balance' })
  balance = 6

  // The documented operator action accepts independent transaction evidence, not a balance delta,
  // and binds both the inspected id and its request_id because ids can be reused.
  const unknownAttemptId = await db.prepare('SELECT id FROM billing_payments WHERE request_id = ?').bind(unknown.id).first<number>('id')
  assert.equal((await db.prepare(`UPDATE billing_payments SET status = 'confirmed', confirmed_points = 1, trace_id = ?,
    finished_at = ?, reconciliation_note = 'operator verified Jumeng transaction'
    WHERE id = ? AND request_id = ? AND status = 'unknown' RETURNING id`)
    .bind(`receipt-${unknown.id}`, clock, unknownAttemptId, unknown.id).all()).results.length, 1)
  assert.equal((await view()).paymentStatus, 'ready')
  omitBalance = true
  await maintainPayments(env, external)
  omitBalance = false
  assert.deepEqual(debits.map(debit => debit.points), [2, 3, 2, 1, 2])
  assert.equal((await entries()).items[0]?.amount, '-2')
  assert.equal(balance, 6)

  const crashed = await settle('crashed', '1')
  // Worker lost after reserving the only attempt, with no verifiable external outcome on disk.
  await db.prepare(`INSERT INTO billing_payments(request_id, usage_id, subject, user_id, kind, requested_points, started_at)
    VALUES ('crashed-claim', ?, ?, 7, 'model_usage', 1, ?)`).bind(crashed, owner.subject, clock).run()
  clock += 120_001
  assert('id' in await admit())
  await maintainPayments(env, external)
  assert.equal((await entries()).items[0]?.amount, null)
  const crashedAttemptId = await db.prepare(`SELECT id FROM billing_payments WHERE request_id = 'crashed-claim'`).first<number>('id')
  assert.equal((await db.prepare(`UPDATE billing_payments SET status = 'not_applied', finished_at = ?, reconciliation_note = 'provider confirmed no transaction'
    WHERE id = ? AND request_id = 'crashed-claim' AND status = 'unknown' RETURNING id`).bind(clock, crashedAttemptId).all()).results.length, 1)
  assert.equal((await view()).paymentStatus, 'payment_due')
  const allowed = await admit()
  assert('id' in allowed)
  assert.equal((await view()).paymentStatus, 'ready')
  assert.deepEqual(debits.map(debit => debit.points), [2, 3, 2, 1, 2, 1])

  const noReceipt = await record('no-receipt')
  clock += 24 * 60 * 60 * 1000
  await deferUsage(env, noReceipt)
  await maintainPayments(env, external)
  assert.equal(debits.length, 6)
  assert.equal((await view()).paymentStatus, 'ready')

  feishuOpenId = 'other-author'
  const other = await signIn()
  assert.equal((await view(other)).jumeng, null)
  assert.deepEqual(await admitBilling(env, { ...owner, subject: 'feishu:other-author' }, external), { code: 'wallet_jumeng_unbound' })
  assert.deepEqual((await entries(other)).items, [])
  assert.equal((await http('wallet/jumeng', 'GET', other)).status, 409)
  assert.equal(bindings, 2)
  feishuOpenId = 'author-without-union-id'
  unionId = undefined
  assert.equal((await view(await signIn())).jumeng, null)
  assert.equal(bindings, 2)
  assert.equal(await db.prepare('SELECT balance_units FROM billing_wallets WHERE subject = ?').bind(owner.subject).first('balance_units'), 8_000_000_000)

  feishuOpenId = 'lookup-test-author'
  unionId = 'on_author'
  const unbound = { currency: 'JM_POINT', paymentStatus: 'ready', jumeng: null }
  lookupResponse = () => Response.json({ code: 1, msg: '用户不存在' })
  assert.deepEqual(await view(await signIn()), unbound)

  lookupResponse = () => Response.json({ code: 500 }, { status: 503 })
  const failedLookup = await signIn()
  const lookupFailed = { ...unbound, jumengBindingStatus: 'lookup_failed' }
  assert.deepEqual(await view(failedLookup), lookupFailed)
  const refreshed = await http('token', 'POST', failedLookup)
  assert.equal(refreshed.status, 200)
  assert.deepEqual(await view((await refreshed.json() as { appSessionToken: string }).appSessionToken), lookupFailed)

  lookupResponse = () => Response.json({ code: 0, result: { userId: 8, nickName: 'Retry Author', balance } })
  const rebound = { ...unbound, jumeng: { name: 'Retry Author', userId: '8' } }
  assert.deepEqual(await view(await signIn()), rebound)
  assert.deepEqual(await view(failedLookup), rebound)
  lookupResponse = undefined

  // Give the newest payments and zero-point usages the same timestamp at the page boundary.
  const boundaryUsages = (await Promise.all([settle('boundary-one', '0.9'), settle('boundary-two', '0.9')])).sort().reverse()
  await db.batch(Array.from({ length: 49 }, (_, i) => db.prepare(`INSERT INTO billing_payments
    (request_id, usage_id, subject, user_id, kind, requested_points, status, confirmed_points, started_at, finished_at)
    VALUES (?, ?, ?, 7, 'model_usage', 1, 'confirmed', 1, ?, ?)`)
    .bind(`history-${i}`, first, owner.subject, clock, clock)))
  const page1 = await entries()
  assert.equal(page1.items.length, 50)
  assert.equal(page1.nextCursor, `usage:${boundaryUsages[0]}`)
  const page2 = await entries(token, page1.nextCursor)
  assert.equal(page2.items.length, 8)
  assert.equal(page2.items[0]?.id, `usage:${boundaryUsages[1]}`)
  assert.equal(page2.nextCursor, null)
  assert.equal(new Set([...page1.items, ...page2.items].map(row => row.id)).size, 58)
  assert.deepEqual((await entries(token, page1.items[48]!.id)).items, [page1.items[49], ...page2.items])
  assert.deepEqual((await entries(other, page1.nextCursor)).items, [])

  await settle('debt-before-disconnect', '4')
  balance = 1
  await maintainPayments(env, external)
  balance = 5
  loseReceipt = true
  assert('id' in await admit()) // Old debt collection lost its reply. Positive live balance still allows the send.
  const debtAttempt = debits.at(-1)!
  assert.equal((await view()).paymentStatus, 'payment_unconfirmed')
  await settle('independent-charge', '2.4')
  await maintainPayments(env, external)
  assert.equal(balance, 2)
  assert.equal(debits.filter(debit => debit.id === debtAttempt.id).length, 1)
  assert.equal((await entries()).items[0]?.amount, '-2')
  assert.equal((await entries()).items[1]?.amount, null)

  const legacyPayment = await db.prepare(`INSERT INTO billing_payments
    (request_id, usage_id, subject, user_id, kind, requested_points, status, confirmed_points, started_at, finished_at)
    VALUES ('legacy-payment', 'full-price', ?, 7, 'model_usage', 6, 'confirmed', 6, 1, 1) RETURNING id`)
    .bind(owner.subject).first<number>('id')
  assert.deepEqual((await entries(token, page1.nextCursor)).items.find(row => row.id === String(legacyPayment)), {
    id: String(legacyPayment), kind: 'model_usage', model: 'legacy-model', amount: '-6', createdAt: 1,
  })

  // D1 overload retry, single-UPDATE recordUsage, mid-commit drop recovery, and cron overload yield.
  const overloadError = () => new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window')
  const wrapD1 = (onExecute: (sql: string, kind: 'run' | 'first' | 'all' | 'batch', proceed: () => Promise<unknown>) => Promise<unknown>): D1Database => {
    const rawStmts = new WeakMap<D1PreparedStatement, D1PreparedStatement>()
    const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
      const wrapped = {
        bind: (...values: unknown[]) => wrapStmt(stmt.bind(...values), sql),
        run: () => onExecute(sql, 'run', () => stmt.run()) as ReturnType<D1PreparedStatement['run']>,
        first: ((col?: string) => onExecute(sql, 'first', () => col === undefined ? stmt.first() : stmt.first(col))) as D1PreparedStatement['first'],
        all: () => onExecute(sql, 'all', () => stmt.all()) as ReturnType<D1PreparedStatement['all']>,
        raw: stmt.raw.bind(stmt),
      } as unknown as D1PreparedStatement
      rawStmts.set(wrapped, stmt)
      return wrapped
    }
    const wrapSession = (session: D1DatabaseSession): D1DatabaseSession => ({
      prepare: (sql: string) => wrapStmt(session.prepare(sql), sql),
      batch: <T = unknown>(stmts: D1PreparedStatement[]) =>
        onExecute('BATCH', 'batch', () => session.batch<T>(stmts.map(s => rawStmts.get(s) ?? s))) as Promise<Awaited<ReturnType<D1DatabaseSession['batch']>>>,
      getBookmark: () => session.getBookmark(),
    }) as unknown as D1DatabaseSession
    return {
      ...db,
      withSession: (bookmark?: string) => wrapSession(db.withSession(bookmark)),
    } as unknown as D1Database
  }

  // 1. recordUsage executes only 1 SQL UPDATE on the happy path and retries D1 overload cleanly.
  const cleanAdmit = await admitBilling(env, owner, external)
  assert('id' in cleanAdmit)
  let recordUpdates = 0
  let recordFaulted = false
  const recordEnv: Env = {
    ...env,
    ACCESS_DB: wrapD1(async (sql, _kind, proceed) => {
      if (sql.includes('UPDATE OR IGNORE billing_usage')) {
        recordUpdates++
        if (!recordFaulted) { recordFaulted = true; throw overloadError() }
      } else if (sql.includes("SET status = 'unconfirmed'")) {
        recordUpdates++
      }
      return proceed()
    }),
  }
  await recordUsage(recordEnv, cleanAdmit.id, 'retry-record-1')
  assert.equal(recordUpdates, 2) // 1 overload fail + 1 successful retry; redundant 2nd UPDATE skipped!
  assert.equal(await db.prepare('SELECT status FROM billing_usage WHERE id = ?').bind(cleanAdmit.id).first('status'), 'pending')

  // 2. admitBilling recovers from D1 overload on read AND mid-commit drop on INSERT without duplicating rows.
  let admitReadFaulted = false
  let admitInsertMidCommitDropped = false
  const admitRetryEnv: Env = {
    ...env,
    ACCESS_DB: wrapD1(async (sql, _kind, proceed) => {
      if (sql.includes('FROM billing_jumeng_bindings b WHERE b.subject = ?') && !admitReadFaulted) {
        admitReadFaulted = true
        throw overloadError()
      }
      if (sql.includes('INSERT INTO billing_usage(id, subject, model, created_at, next_attempt_at)') && !admitInsertMidCommitDropped) {
        admitInsertMidCommitDropped = true
        await proceed() // Commit succeeds, then transport drops before reply reaches Worker.
        throw new Error('Network connection lost.')
      }
      return proceed()
    }),
  }
  const retriedAdmit = await admitBilling(admitRetryEnv, owner, external)
  assert('id' in retriedAdmit, JSON.stringify(retriedAdmit))
  assert.equal(admitReadFaulted, true)
  assert.equal(admitInsertMidCommitDropped, true)
  assert.equal(await db.prepare('SELECT COUNT(*) FROM billing_usage WHERE id = ?').bind(retriedAdmit.id).first('COUNT(*)'), 1)
  await recordUsage(env, retriedAdmit.id, 'retry-admit-receipt')

  // 2b. Caller-supplied admission ID makes cross-RPC admit retries idempotent without duplicating rows or calling Jumeng again.
  const replayId = crypto.randomUUID()
  const firstIdempotent = await admitBilling(env, { ...owner, id: replayId }, external)
  assert.deepEqual(firstIdempotent, { id: replayId })
  const readsBeforeReplay = balanceReads
  const savedBalance = balance
  balance = 0
  failBalance = true
  try {
    // Even if Jumeng becomes flaky or balance drops after commit, retrying with the same id recovers the committed row.
    const replayedAdmit = await admitBilling(env, { ...owner, id: replayId }, external)
    assert.deepEqual(replayedAdmit, { id: replayId })
    assert.equal(balanceReads, readsBeforeReplay)
    assert.equal(await db.prepare('SELECT COUNT(*) FROM billing_usage WHERE id = ?').bind(replayId).first('COUNT(*)'), 1)
    // Conflicting model, conflicting subject, or invalid id must fail closed without touching Jumeng.
    assert.deepEqual(await admitBilling(env, { subject: owner.subject, model: 'claude-sonnet-5', id: replayId }, external), { code: 'wallet_unavailable' })
    assert.deepEqual(await admitBilling(env, { subject: 'feishu:lookup-test-author', model: owner.model, id: replayId }, external), { code: 'wallet_unavailable' })
    for (const badId of ['', 'bad/id', 'a'.repeat(129)]) {
      assert.deepEqual(await admitBilling(env, { ...owner, id: badId }, external), { code: 'wallet_unavailable' })
    }
    assert.equal(balanceReads, readsBeforeReplay)
  } finally {
    balance = savedBalance
    failBalance = false
  }
  await recordUsage(env, replayId, 'idempotent-replay-receipt')
  // Once the row leaves 'started', the same admission ID must never be reused.
  const readsBeforeUsedConflict = balanceReads
  assert.deepEqual(await admitBilling(env, { ...owner, id: replayId }, external), { code: 'wallet_unavailable' })
  assert.equal(balanceReads, readsBeforeUsedConflict)
  assert(await settleUsage(env, replayId, 'idempotent-replay-receipt', usage('idempotent-replay-receipt', '0')))

  // 2c. Concurrent admit calls racing on the same caller-supplied ID insert only one row and both return the same ID.
  const raceId = crypto.randomUUID()
  const secondReadDone = Promise.withResolvers<void>()
  const releaseSecondInsert = Promise.withResolvers<void>()
  let raceInsertCount = 0
  const raceEnv: Env = {
    ...env,
    ACCESS_DB: wrapD1(async (sql, _kind, proceed) => {
      if (sql.includes('INSERT INTO billing_usage(id, subject, model, created_at, next_attempt_at)')) {
        raceInsertCount++
        if (raceInsertCount === 1) {
          // Pause the first arrival so the second finishes admitReadAccount before either inserts.
          await secondReadDone.promise
          const out = await proceed()
          releaseSecondInsert.resolve()
          return out
        }
        await releaseSecondInsert.promise
      }
      const out = await proceed()
      if (sql.includes('FROM billing_jumeng_bindings b WHERE b.subject = ?') && raceInsertCount === 1) {
        secondReadDone.resolve()
      }
      return out
    }),
  }
  const firstRace = admitBilling(raceEnv, { ...owner, id: raceId }, external)
  // Let the first call reach admitInsertUsage and wait on secondReadDone.
  while (raceInsertCount === 0) await new Promise(resolve => setTimeout(resolve, 5))
  const secondRace = admitBilling(raceEnv, { ...owner, id: raceId }, external)
  const [raceA, raceB] = await Promise.all([firstRace, secondRace])
  assert.deepEqual(raceA, { id: raceId })
  assert.deepEqual(raceB, { id: raceId })
  assert.equal(await db.prepare('SELECT COUNT(*) FROM billing_usage WHERE id = ?').bind(raceId).first('COUNT(*)'), 1)
  await recordUsage(env, raceId, 'idempotent-race-receipt')
  assert(await settleUsage(env, raceId, 'idempotent-race-receipt', usage('idempotent-race-receipt', '0')))

  // 3. recordUnchargedUsage retries on D1 overload without duplicating rows even when requestId is null.
  const beforeUncharged = (await db.prepare("SELECT COUNT(*) FROM billing_usage WHERE model = 'uncharged-retry-model'").first<number>('COUNT(*)'))!
  let unchargedFaulted = false
  const unchargedEnv: Env = {
    ...env,
    ACCESS_DB: wrapD1(async (_sql, kind, proceed) => {
      if (kind === 'batch' && !unchargedFaulted) {
        unchargedFaulted = true
        await proceed() // Mid-commit drop!
        throw new Error('Network connection lost.')
      }
      return proceed()
    }),
  }
  await recordUnchargedUsage(unchargedEnv, { subject: owner.subject, model: 'uncharged-retry-model' }, null)
  assert.equal(unchargedFaulted, true)
  assert.equal(await db.prepare("SELECT COUNT(*) FROM billing_usage WHERE model = 'uncharged-retry-model'").first('COUNT(*)'), beforeUncharged + 1)

  // 4. walletRequest retries transparently on D1 overload instead of returning 503.
  let walletFaulted = false
  const walletRetryEnv: Env = {
    ...env,
    ACCESS_DB: wrapD1(async (_sql, _kind, proceed) => {
      if (!walletFaulted) { walletFaulted = true; throw overloadError() }
      return proceed()
    }),
  }
  const walletReply = await handleRequest(new Request('https://auth.test/api/client-auth/wallet', {
    headers: { authorization: `Bearer ${token}` },
  }), walletRetryEnv, external)
  assert.equal(walletReply.status, 200)
  assert.equal(walletFaulted, true)

  // 5. pendingUsage / deferUsage / settleUsage recover on D1 overload.
  let pendingFaulted = false
  const pendingRetryEnv: Env = {
    ...env,
    ACCESS_DB: wrapD1(async (_sql, _kind, proceed) => {
      if (!pendingFaulted) { pendingFaulted = true; throw overloadError() }
      return proceed()
    }),
  }
  const dueRows = await pendingUsage(pendingRetryEnv)
  assert.equal(pendingFaulted, true)
  assert(dueRows.some(row => row.requestId === 'retry-record-1'))
  let deferFaulted = false
  await deferUsage({
    ...env,
    ACCESS_DB: wrapD1(async (_sql, _kind, proceed) => {
      if (!deferFaulted) { deferFaulted = true; throw overloadError() }
      return proceed()
    }),
  }, cleanAdmit.id)
  assert.equal(deferFaulted, true)
  let settleFaulted = false
  assert.equal(await settleUsage({
    ...env,
    ACCESS_DB: wrapD1(async (_sql, _kind, proceed) => {
      if (!settleFaulted) { settleFaulted = true; throw overloadError() }
      return proceed()
    }),
  }, retriedAdmit.id, 'retry-admit-receipt', usage('retry-admit-receipt', '2')), true)
  assert.equal(settleFaulted, true)

  // 6. maintainPayments yields on D1 overload during candidate scan, and post-deduct commit retries without replaying pointDeduct.
  let cronScanAttempts = 0
  const cronOverloadEnv: Env = {
    ...env,
    ACCESS_DB: wrapD1(async (sql, _kind, proceed) => {
      if (sql.includes('WITH RECURSIVE pending_subjects')) {
        cronScanAttempts++
        throw overloadError()
      }
      return proceed()
    }),
  }
  const debitsBeforeYield = debits.length
  await maintainPayments(cronOverloadEnv, external)
  assert.equal(cronScanAttempts, 1) // Yielded immediately without hammering overloaded D1!
  assert.equal(debits.length, debitsBeforeYield)

  balance = 10
  let commitMidDropFaulted = false
  const commitRetryEnv: Env = {
    ...env,
    ACCESS_DB: wrapD1(async (sql, _kind, proceed) => {
      if (sql.includes("UPDATE billing_payments SET status = 'confirmed'") && !commitMidDropFaulted) {
        commitMidDropFaulted = true
        await proceed() // Commit succeeded, then transport dropped before RETURNING id!
        throw new Error('Network connection lost.')
      }
      return proceed()
    }),
  }
  const debitsBeforeCommit = debits.length
  await maintainPayments(commitRetryEnv, external)
  assert.equal(commitMidDropFaulted, true)
  assert.equal(debits.length, debitsBeforeCommit + 1) // Deducted exactly once, never replayed!
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(retriedAdmit.id).first('status'), 'settled')

  // 7. Multi-user skip-scan fairness: skips unbound pending user, skips unknown-frozen charge to next clean charge, respects FIFO rowid order.
  await db.batch([
    db.prepare("INSERT INTO billing_wallets(subject) VALUES ('feishu:unbound-backlog') ON CONFLICT DO NOTHING"),
    db.prepare("INSERT INTO billing_usage(id, subject, model, status, upstream_id, created_at, next_attempt_at, charge_user, cost_units) VALUES ('u-unbound', 'feishu:unbound-backlog', 'gpt-5.6-sol', 'settled', 'r-unbound', 1, 1, 1, 2000000000)"),
    db.prepare("INSERT INTO billing_charges(usage_id, subject, receipt_units, due_points, paid_points, status) VALUES ('u-unbound', 'feishu:unbound-backlog', 1000000000, 1, 0, 'pending')"),
  ])
  const frozenUsage = await settle('skip-frozen', '2')
  const cleanUsage = await settle('skip-clean', '2')
  await db.prepare(`INSERT INTO billing_payments(request_id, usage_id, subject, user_id, kind, requested_points, status, started_at, finished_at)
    VALUES ('skip-frozen-unk', ?, ?, 7, 'model_usage', 1, 'unknown', ?, ?)`).bind(frozenUsage, owner.subject, clock, clock).run()
  const debitsBeforeSkip = debits.length
  await maintainPayments(env, external)
  assert.equal(debits.length, debitsBeforeSkip + 1)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(frozenUsage).first('status'), 'pending')
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(cleanUsage).first('status'), 'settled')
  assert.equal(await db.prepare("SELECT status FROM billing_charges WHERE usage_id = 'u-unbound'").first('status'), 'pending')

  // 8. Analytics Engine telemetry verification: exact segmented admit, jumeng, settle (deduped), payment, wallet, and retry points.
  const metricEvents = recordedMetrics.map(point => String(point.blobs?.[0] ?? ''))
  assert(metricEvents.includes('billing_admit'), `missing billing_admit: ${metricEvents.join(',')}`)
  assert(metricEvents.includes('jumeng_api'), `missing jumeng_api: ${metricEvents.join(',')}`)
  assert(metricEvents.includes('billing_settle'), `missing billing_settle: ${metricEvents.join(',')}`)
  assert(metricEvents.includes('billing_payment'), `missing billing_payment: ${metricEvents.join(',')}`)
  assert(metricEvents.includes('wallet_request'), `missing wallet_request: ${metricEvents.join(',')}`)
  assert(metricEvents.includes('d1_retry'), `missing d1_retry: ${metricEvents.join(',')}`)
  // Duplicate settleUsage('first') at lines 219-220 must emit billing_settle exactly ONCE with exact cost_units = 2_000_000_001.
  const firstSettleMetrics = recordedMetrics.filter(p => p.blobs?.[0] === 'billing_settle' && p.doubles?.[9] === 2_000_000_001)
  assert.equal(firstSettleMetrics.length, 1, `expected single settle metric for idempotent replay, got ${firstSettleMetrics.length}`)
  assert.equal(firstSettleMetrics[0]?.doubles?.[10], 2) // due_points = ceil((2_000_000_001 + 1)/2 / 1e9) = 2
  assert.equal(firstSettleMetrics[0]?.blobs?.[5], 'paid')
  // Live & stale /wallet/jumeng requests both recorded with extra_tag.
  assert(recordedMetrics.some(p => p.blobs?.[0] === 'wallet_request' && p.blobs?.[4] === '/jumeng' && p.blobs?.[9] === 'live'))
  assert(recordedMetrics.some(p => p.blobs?.[0] === 'wallet_request' && p.blobs?.[4] === '/jumeng' && p.blobs?.[9] === 'stale'))

  // A single account can start only two slow debits in 24s. Leave the third unclaimed for the next tick.
  balance = 10
  await settle('slow-first', '2')
  await settle('slow-second', '2')
  const deferred = await settle('slow-third', '2')
  const beforeSlow = debits.length
  const slowScan = wrapD1(async (sql, _kind, proceed) => {
    if (sql.includes('WITH RECURSIVE pending_subjects')) clock += 14_001
    return proceed()
  })
  await maintainPayments({ ...env, ACCESS_DB: slowScan }, external)
  assert.equal(debits.length, beforeSlow)

  onDebit = async () => { clock += 10_000 }
  try {
    await maintainPayments(env, external)
    assert.equal(debits.length, beforeSlow + 2)
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_payments WHERE usage_id = ?').bind(deferred).first<number>('n'), 0)
    await maintainPayments(env, external)
    assert.equal(debits.length, beforeSlow + 3)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(deferred).first('status'), 'settled')
  } finally { onDebit = undefined }

  // 9. Debit receipt trace_id resolution: body.traceId > x-trace-id header > unknown (never substitute request_id or replay).
  balance = 10
  try {
    const headerOnlyUsage = await settle('trace-header-only', '2')
    buildDebitResponse = ({ amount, balance: nextBalance }) => Response.json(
      { code: '0', msg: 'success', result: { amount, balance: nextBalance, operation: 'deduct' } },
      { headers: { 'X-Trace-Id': '  hdr-trace-only  ', 'x-jz-logid': 'jz-log-ignored' } },
    )
    await maintainPayments(env, external)
    assert.deepEqual(
      await db.prepare('SELECT status, trace_id FROM billing_payments WHERE usage_id = ?').bind(headerOnlyUsage).first(),
      { status: 'confirmed', trace_id: 'hdr-trace-only' },
    )
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(headerOnlyUsage).first('status'), 'settled')

    const bothTraceUsage = await settle('trace-both-sources', '2')
    buildDebitResponse = ({ amount, balance: nextBalance }) => Response.json(
      { code: '0', msg: 'success', traceId: '  body-trace-wins  ', result: { amount, balance: nextBalance, operation: 'deduct' } },
      { headers: { 'x-trace-id': 'hdr-trace-ignored' } },
    )
    await maintainPayments(env, external)
    assert.deepEqual(
      await db.prepare('SELECT status, trace_id FROM billing_payments WHERE usage_id = ?').bind(bothTraceUsage).first(),
      { status: 'confirmed', trace_id: 'body-trace-wins' },
    )

    const missingTraceUsage = await settle('trace-missing', '2')
    buildDebitResponse = ({ amount, balance: nextBalance }) => Response.json(
      { code: '0', msg: 'success', result: { amount, balance: nextBalance, operation: 'deduct' } },
      { headers: { 'x-jz-logid': 'jz-log-only' } },
    )
    const debitsBeforeMissing = debits.length
    await maintainPayments(env, external)
    assert.deepEqual(
      await db.prepare('SELECT status, trace_id FROM billing_payments WHERE usage_id = ?').bind(missingTraceUsage).first(),
      { status: 'unknown', trace_id: null },
    )
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(missingTraceUsage).first('status'), 'pending')
    await maintainPayments(env, external)
    assert.equal(debits.length, debitsBeforeMissing + 1)

    const blankTraceUsage = await settle('trace-blank', '2')
    buildDebitResponse = ({ amount, balance: nextBalance }) => Response.json(
      { code: '0', msg: 'success', traceId: '   ', result: { amount, balance: nextBalance, operation: 'deduct' } },
      { headers: { 'x-trace-id': '  \t  ' } },
    )
    const debitsBeforeBlank = debits.length
    await maintainPayments(env, external)
    assert.deepEqual(
      await db.prepare('SELECT status, trace_id FROM billing_payments WHERE usage_id = ?').bind(blankTraceUsage).first(),
      { status: 'unknown', trace_id: null },
    )
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(blankTraceUsage).first('status'), 'pending')
    await maintainPayments(env, external)
    assert.equal(debits.length, debitsBeforeBlank + 1)
  } finally { buildDebitResponse = undefined }

  // Exercise native Worker fetch and Service Bindings, not the in-process fetch fixture above.
  Date.now = wallClock
  feishuOpenId = 'test-author'
  unionId = 'on_author'
  balance = 10
  const modelPath = '/v1/responses'
  const flashPath = '/v1/chat/completions'
  const receiptPath = '/v1/chat/completions/usage/'
  const debitPath = '/gw/storyboard/internal/pointDeduct'
  let redirectedPath = ''
  let upstreamCalls = 0
  let debitCalls = 0
  let followed = 0
  const receiptCosts: Record<string, string> = { 'native-free': '3', 'native-4': '0.999999999' }
  const redirect = () => new Response(null, { status: 307, headers: { location: 'https://redirect.test/replay', 'x-oneapi-request-id': 'redirect-receipt' } })
  const modelScript = await readFile(join(process.argv[3]!, 'model.js'), 'utf8')
  const modelWorker = (name: string, billingBinding = { name: 'broker', entrypoint: 'BillingAuthority' }) => ({
    name, modules: true, script: modelScript, compatibilityDate: '2026-05-28',
    routes: [`${name}.test/*`],
    bindings: { STORYFLOW_ACCESS_ENFORCEMENT: 'legacy',
      STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: brokerBindings.STORYFLOW_GATEWAY_JWT_CURRENT_SECRET,
      NEWAPI_API_KEY: 'fake-newapi-key', NEWAPI_UPSTREAM_BASE_URL: 'https://newapi.test' },
    serviceBindings: { BILLING_AUTHORITY: billingBinding },
    outboundService: (request: WorkerRequest) => {
      const url = new URL(request.url)
      if (url.hostname === 'redirect.test') { followed++; return new Response(null, { status: 500 }) }
      if (url.pathname === flashPath) return Response.json({ text: 'native free Flash' }, { headers: { 'x-oneapi-request-id': 'native-free' } })
      if (url.pathname === modelPath) {
        upstreamCalls++
        return redirectedPath === modelPath ? redirect() : Response.json({ output: [] }, { headers: { 'x-oneapi-request-id': `native-${upstreamCalls}` } })
      }
      assert(url.pathname.startsWith(receiptPath), url.pathname)
      const requestId = url.pathname.slice(receiptPath.length)
      return redirectedPath === receiptPath ? redirect() : Response.json(usage(requestId, receiptCosts[requestId] ?? '2'))
    },
  })
  const native = new Miniflare({ unsafeTriggerHandlers: true, workers: [
    { name: 'broker', modules: true, script: await readFile(join(process.argv[3]!, 'broker.js'), 'utf8'), compatibilityDate: '2026-05-28',
      routes: ['auth.test/*'], d1Databases: ['ACCESS_DB'], bindings: brokerBindings,
      outboundService: async (request: WorkerRequest) => {
        const url = new URL(request.url)
        if (url.hostname === 'redirect.test') { followed++; return new Response(null, { status: 500 }) }
        if (url.pathname === debitPath) debitCalls++
        if (url.pathname === redirectedPath) return redirect()
        return external(request.url, { headers: [...request.headers], body: await request.text() })
      },
    },
    { name: 'flaky-billing', modules: true, compatibilityDate: '2026-05-28',
      routes: ['flaky-billing.test/*'],
      serviceBindings: { REAL_BILLING: { name: 'broker', entrypoint: 'BillingAuthority' } },
      script: `import { WorkerEntrypoint } from 'cloudflare:workers';
        const seen = [];
        let droppedOnce = false;
        export class FlakyBillingAuthority extends WorkerEntrypoint {
          ready() { return this.env.REAL_BILLING.ready(); }
          async admit(input) {
            seen.push(input.id ?? null);
            const decision = await this.env.REAL_BILLING.admit(input);
            if (!droppedOnce) {
              droppedOnce = true;
              if (!('id' in decision)) throw new Error('Expected first admit to commit before RPC drop');
              throw new Error('Network connection lost.');
            }
            return decision;
          }
          recordUsage(id, requestId) { return this.env.REAL_BILLING.recordUsage(id, requestId); }
          recordUnchargedUsage(input, requestId) { return this.env.REAL_BILLING.recordUnchargedUsage(input, requestId); }
          pendingUsage() { return this.env.REAL_BILLING.pendingUsage(); }
          settleUsage(id, requestId, receipt) { return this.env.REAL_BILLING.settleUsage(id, requestId, receipt); }
          deferUsage(id) { return this.env.REAL_BILLING.deferUsage(id); }
        }
        export default { fetch() { return Response.json({ seen, droppedOnce }); } };`,
    },
    modelWorker('model'),
    modelWorker('flaky-model', { name: 'flaky-billing', entrypoint: 'FlakyBillingAuthority' }),
  ] })
  try {
    const nativeDb = await native.getD1Database('ACCESS_DB', 'broker')
    for (const file of migrationFiles) await migrate(nativeDb, file)
    const loginNative = async () => {
      const session = await native.dispatchFetch('https://auth.test/api/client-auth/feishu/exchange', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'authorization', redirectUri: 'http://localhost:6477/callback', codeVerifier: 'desktop-verifier' }),
      })
      assert.equal(session.status, 200)
      return session.json() as Promise<{ modelAccessToken: string; appSessionToken: string }>
    }
    feishuOpenId = 'unbound-user'
    unionId = undefined
    const unbound = await loginNative()
    const free = await native.dispatchFetch(`https://model.test${flashPath}`, {
      method: 'POST', headers: { authorization: `Bearer ${unbound.modelAccessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [] }),
    })
    assert.equal(free.status, 200)
    assert.deepEqual(await free.json(), { text: 'native free Flash' })
    assert.equal(await nativeDb.prepare("SELECT status FROM billing_usage WHERE upstream_id = 'native-free'").first('status'), 'pending')
    feishuOpenId = 'test-author'
    unionId = 'on_author'
    const { modelAccessToken, appSessionToken } = await loginNative()
    const call = (host = 'model.test', token = modelAccessToken, model = 'gpt-5.6-sol') => native.dispatchFetch(`https://${host}${modelPath}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: 'test' }),
    })
    const nativeEntries = async (token: string) => {
      const ledger = await native.dispatchFetch('https://auth.test/api/client-auth/wallet/entries', { headers: { authorization: `Bearer ${token}` } })
      assert.equal(ledger.status, 200)
      return (await ledger.json() as WalletEntriesPage).items.map(item => [item.model, item.amount, item.discountMultiplier])
    }
    const cron = async (host: string) => {
      const response = await native.dispatchFetch(`https://${host}/cdn-cgi/handler/scheduled`)
      assert.equal(response.status, 200, await response.text())
    }
    assert.equal((await call('model.test', modelAccessToken, 'gpt-6.3-astra')).status, 200)
    redirectedPath = modelPath
    const rejected = await call()
    assert.equal(rejected.status, 502)
    assert.equal(rejected.headers.get('location'), null)
    assert.equal(rejected.headers.get('x-should-retry'), 'false')
    assert.deepEqual(await nativeDb.prepare("SELECT status, cost_units FROM billing_usage WHERE upstream_id IS NULL").first(),
      { status: 'unconfirmed', cost_units: null })
    redirectedPath = receiptPath
    await cron('model.test')
    assert.equal(await nativeDb.prepare("SELECT status FROM billing_usage WHERE upstream_id = 'native-1'").first('status'), 'pending')
    await nativeDb.prepare("UPDATE billing_usage SET next_attempt_at = 0 WHERE upstream_id IN ('native-1', 'native-free')").run()
    redirectedPath = ''
    await cron('model.test')
    const recorded = (id: string) => nativeDb.prepare(`SELECT u.status, u.cost_units, u.charge_user, u.receipt,
      c.due_points FROM billing_usage u LEFT JOIN billing_charges c ON c.usage_id = u.id WHERE u.upstream_id = ?`).bind(id).first()
    assert.deepEqual(await recorded('native-free'), {
      status: 'settled', cost_units: 3_000_000_000, charge_user: 0, receipt: JSON.stringify(usage('native-free', '3')), due_points: null,
    })
    assert.deepEqual(await recorded('native-1'), {
      status: 'settled', cost_units: 2_000_000_000, charge_user: 1, receipt: JSON.stringify(usage('native-1', '2')), due_points: 1,
    })
    await cron('auth.test')
    assert.deepEqual(await nativeEntries(appSessionToken), [['gpt-6.3-astra', '-1', 0.5]])
    assert.deepEqual(await nativeEntries(unbound.appSessionToken), [['deepseek-v4-flash', '0', undefined]])
    assert.equal(balance, 9)
    assert.equal((await call()).status, 200)
    redirectedPath = debitPath
    await cron('model.test')
    await cron('auth.test')
    await cron('auth.test')
    assert.equal(await nativeDb.prepare("SELECT status FROM billing_payments WHERE status = 'unknown'").first('status'), 'unknown')
    assert.equal(balance, 9)
    redirectedPath = ''
    const unboundPaid = await call('model.test', unbound.modelAccessToken)
    assert.equal(unboundPaid.status, 402)
    assert.equal(((await unboundPaid.json()) as { error?: { code?: string } }).error?.code, 'wallet_jumeng_unbound')
    assert.equal((await call()).status, 200)
    await cron('model.test')
    assert.deepEqual(await recorded('native-4'), {
      status: 'settled', cost_units: 999_999_999, charge_user: 1, receipt: JSON.stringify(usage('native-4', '0.999999999')), due_points: null,
    })
    await cron('auth.test')
    assert.deepEqual(await nativeEntries(appSessionToken), [['gpt-5.6-sol', '0', 0.5], ['gpt-5.6-sol', null, 0.5], ['gpt-6.3-astra', '-1', 0.5]])
    assert.deepEqual(await nativeEntries(unbound.appSessionToken), [['deepseek-v4-flash', '0', undefined]])
    assert.equal(balance, 9)
    assert.equal(followed, 0)
    assert.equal(upstreamCalls, 4)
    assert.equal(debitCalls, 2)

    // End-to-end gateway -> broker RPC retry after D1 commit produces exactly one billing_usage row and no started orphan.
    const rowsBeforeRetry = (await nativeDb.prepare('SELECT COUNT(*) AS n FROM billing_usage').first<number>('n'))!
    const sharedModelCallId = crypto.randomUUID()
    const flakyReply = await native.dispatchFetch(`https://flaky-model.test${modelPath}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${modelAccessToken}`,
        'content-type': 'application/json',
        'x-storyflow-model-call-id': sharedModelCallId,
        'x-storyflow-attempt': '0',
      },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'rpc-retry-after-commit' }),
    })
    assert.equal(flakyReply.status, 200)
    const flakyStats = await (await native.dispatchFetch('https://flaky-billing.test/')).json() as { seen: Array<string | null>; droppedOnce: boolean }
    assert.equal(flakyStats.droppedOnce, true)
    assert.equal(flakyStats.seen.length, 2)
    assert(typeof flakyStats.seen[0] === 'string' && flakyStats.seen[0] !== sharedModelCallId)
    assert.equal(flakyStats.seen[1], flakyStats.seen[0])
    assert.equal(await nativeDb.prepare('SELECT COUNT(*) AS n FROM billing_usage').first<number>('n'), rowsBeforeRetry + 1)
    assert.equal(await nativeDb.prepare("SELECT COUNT(*) AS n FROM billing_usage WHERE status = 'started'").first<number>('n'), 0)
    assert.deepEqual(
      await nativeDb.prepare('SELECT status, upstream_id FROM billing_usage WHERE id = ?').bind(flakyStats.seen[0]).first(),
      { status: 'pending', upstream_id: 'native-5' },
    )
    // A subsequent client retry sharing x-storyflow-model-call-id still creates a distinct billing row and settles cleanly.
    const clientRetryReply = await native.dispatchFetch(`https://model.test${modelPath}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${modelAccessToken}`,
        'content-type': 'application/json',
        'x-storyflow-model-call-id': sharedModelCallId,
        'x-storyflow-attempt': '1',
      },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'client-retry' }),
    })
    assert.equal(clientRetryReply.status, 200)
    assert.equal(await nativeDb.prepare('SELECT COUNT(*) AS n FROM billing_usage').first<number>('n'), rowsBeforeRetry + 2)
    await cron('model.test')
    assert.equal(await nativeDb.prepare('SELECT status FROM billing_usage WHERE id = ?').bind(flakyStats.seen[0]).first('status'), 'settled')
    assert.equal(await nativeDb.prepare("SELECT status FROM billing_usage WHERE upstream_id = 'native-6'").first('status'), 'settled')
    await cron('auth.test')
    assert.equal(balance, 7)
  } finally { await native.dispose() }
} finally { Date.now = wallClock; await mf.dispose() }

function usage(requestId: string, cost: string, currency = 'JM_POINT') {
  return { success: true, data: { request_id: requestId, formatted_cost: `💎${cost}`, cost_currency: currency } }
}
