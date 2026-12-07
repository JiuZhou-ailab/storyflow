import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { exportPKCS8, generateKeyPair } from 'jose'
import { Miniflare } from 'miniflare'
import { handleRequest, type Env } from './index'
import { admitBilling, billingReady, deferUsage, maintainPayments, pendingUsage, recordUsage, settleUsage } from './billing'
import type { WalletBalance, WalletEntriesPage, WalletView } from '../../../packages/shared/src/billing'

const mf = new Miniflare({ modules: true, script: 'export default {fetch() { return new Response() }}', d1Databases: ['ACCESS_DB'] })
const wallClock = Date.now
try {
  const db = await mf.getD1Database('ACCESS_DB')
  for (const file of ['0001_managed_access.sql', '0002_access_audit.sql', '0003_billing.sql', '0004_jumeng_union_id.sql', '0005_direct_jumeng_payments.sql', '0006_isolate_pending_payments.sql']) {
    if (file === '0004_jumeng_union_id.sql') {
      await db.batch([
        db.prepare("INSERT INTO billing_wallets(subject, balance_units) VALUES ('feishu:test-author', 8000000000)"),
        db.prepare("INSERT INTO billing_jumeng_bindings(subject, user_id, name, phone_masked) VALUES ('feishu:test-author', 999, 'Legacy binding', 'legacy')"),
        db.prepare("INSERT INTO billing_usage(id, subject, model, status, upstream_id, created_at, next_attempt_at) VALUES ('legacy', 'feishu:test-author', 'legacy-model', 'pending', 'legacy-receipt', 1, 1)"),
      ])
    }
    const sql = await readFile(join(process.argv[2]!, 'migrations', file), 'utf8')
    await db.batch(sql.split(file.startsWith('0001') ? ';' : '-- statement').filter(part => part.trim()).map(part => db.prepare(part)))
  }
  const { privateKey } = await generateKeyPair('ES256', { extractable: true })
  const env: Env = {
    ACCESS_DB: db, STORYFLOW_ACCESS_ENFORCEMENT: 'legacy', STORYFLOW_BILLING_ENABLED: 'true',
    CRAFT_WEBUI_FEISHU_APP_ID: 'fake-feishu', CRAFT_WEBUI_FEISHU_APP_SECRET: 'fake-feishu-secret', CRAFT_WEBUI_FEISHU_ALLOW_ALL_USERS: 'true',
    CRAFT_WEBUI_FEISHU_SCOPE: 'contact:user.id:readonly,contact:user.phone:readonly',
    STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET: 'fake-app-session-secret', STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: 'fake-model-secret',
    STORYFLOW_TOOL_GATEWAY_JWT_PRIVATE_KEY: await exportPKCS8(privateKey),
    STORYFLOW_SKILLS_MARKET_JWT_CURRENT_SECRET: 'fake-market-secret',
    JUMENG_WALLET_BASE_URL: 'https://jumeng.test/gw', JUMENG_WALLET_INTERNAL_KEY: 'fake-internal-key', JUMENG_WALLET_DEDUCTION_TYPE: 'storyflow_topup',
  }
  let clock = Date.now()
  Date.now = () => clock
  let feishuOpenId = 'test-author'
  let unionId: string | undefined = 'on_author'
  let bindings = 0
  let balance = 40
  let omitBalance = false
  let failBalance = false
  let loseReceipt = false
  let onDebit: (() => Promise<void>) | undefined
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
      return Response.json({ code: '0', result: { userId: 7, nickName: 'Author', balance } })
    }
    assert.equal(body.userId, 7)
    if (path.endsWith('/pointBalance')) {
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
    balance -= amount
    if (onDebit) await onDebit()
    if (loseReceipt) { loseReceipt = false; throw new Error('provider deducted before disconnect') }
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
  const readyRequest = () => new Request('https://auth.test/ready')
  assert.equal((await handleRequest(readyRequest(), env, external)).status, 200)
  assert.equal((await handleRequest(readyRequest(), { ...env, ACCESS_DB: undefined }, external)).status, 503)
  assert.equal((await http('wallet')).status, 401)
  assert.equal((await (await http('feishu/config')).json() as { scope: string }).scope, 'contact:user.id:readonly')
  const token = await signIn()
  const view = async (session = token) => {
    const response = await http('wallet', 'GET', session)
    assert.equal(response.status, 200)
    return response.json() as Promise<WalletView>
  }
  const entries = async (session = token, cursor?: string) => {
    const reply = await http(`wallet/entries${cursor ? `?cursor=${cursor}` : ''}`, 'GET', session)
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
  assert(await settleUsage(env, first, 'first', usage('first', '1.100000001')))
  assert(await settleUsage(env, first, 'first', usage('first', '1.100000001')))
  await settle('zero', '0')
  assert.equal(debits.length, 0) // Streaming request admission and receipt writes never call pointDeduct.
  assert.deepEqual((await entries()).items, [])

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
  assert.deepEqual((await entries()).items.map(row => [row.kind, row.amount]), [['model_usage', '-2']])
  const live = await (await http('wallet/jumeng', 'GET', token)).json() as WalletBalance
  assert.deepEqual(live, { balance: '38', asOf: clock, stale: false })
  failBalance = true
  const snapshot = await (await http('wallet/jumeng', 'GET', token)).json() as WalletBalance
  assert.deepEqual(snapshot, { ...live, stale: true })
  assert.deepEqual(await admit(), { code: 'wallet_unavailable' })
  failBalance = false

  balance = 1
  await settle('partial', '2.000000001')
  await maintainPayments(env, external)
  assert.deepEqual(debits.map(debit => debit.points), [2, 3])
  assert.equal((await entries()).items[0]?.amount, '-1')
  assert.equal((await view()).paymentStatus, 'payment_due')
  balance = 1
  assert.deepEqual(await admit(), { code: 'wallet_payment_due' })
  assert.equal(debits.length, 2)
  balance = 2
  assert.deepEqual(await admit(), { code: 'wallet_jumeng_insufficient_balance' })
  assert.deepEqual(debits.map(debit => debit.points), [2, 3, 2])
  assert.deepEqual((await entries()).items.slice(0, 2).map(row => [row.kind, row.amount]), [['debt_collection', '-2'], ['model_usage', '-1']])
  assert.equal((await view()).paymentStatus, 'ready')

  balance = 9
  await settle('unknown', '0.001')
  await settle('backlog', '1.05')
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

  // The documented operator action accepts independent transaction evidence, not a balance delta.
  await db.prepare(`UPDATE billing_payments SET status = 'confirmed', confirmed_points = 1, trace_id = ?,
    finished_at = ?, reconciliation_note = 'operator verified Jumeng transaction' WHERE request_id = ? AND status = 'unknown'`)
    .bind(`receipt-${unknown.id}`, clock, unknown.id).run()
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
  await db.prepare(`UPDATE billing_payments SET status = 'not_applied', finished_at = ?, reconciliation_note = 'provider confirmed no transaction'
    WHERE request_id = 'crashed-claim' AND status = 'unknown'`).bind(clock).run()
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

  // Populate older history to exercise the actual read contract at the page boundary.
  await db.batch(Array.from({ length: 49 }, (_, i) => db.prepare(`INSERT INTO billing_payments
    (request_id, usage_id, subject, user_id, kind, requested_points, status, confirmed_points, started_at, finished_at)
    VALUES (?, ?, ?, 7, 'model_usage', 1, 'confirmed', 1, ?, ?)`)
    .bind(`history-${i}`, first, owner.subject, clock, clock)))
  const page1 = await entries()
  assert.equal(page1.items.length, 50)
  assert(page1.nextCursor)
  const page2 = await entries(token, page1.nextCursor)
  assert.equal(page2.items.length, 5)
  assert.equal(page2.nextCursor, null)
  assert.equal(new Set([...page1.items, ...page2.items].map(row => row.id)).size, 55)

  await settle('debt-before-disconnect', '2')
  balance = 1
  await maintainPayments(env, external)
  balance = 5
  loseReceipt = true
  assert('id' in await admit()) // Old debt collection lost its reply. Positive live balance still allows the send.
  const debtAttempt = debits.at(-1)!
  assert.equal((await view()).paymentStatus, 'payment_unconfirmed')
  await settle('independent-charge', '1.2')
  await maintainPayments(env, external)
  assert.equal(balance, 2)
  assert.equal(debits.filter(debit => debit.id === debtAttempt.id).length, 1)
  assert.equal((await entries()).items[0]?.amount, '-2')
  assert.equal((await entries()).items[1]?.amount, null)
} finally { Date.now = wallClock; await mf.dispose() }

function usage(requestId: string, cost: string, currency = 'JM_POINT') {
  return { success: true, data: { request_id: requestId, formatted_cost: `💎${cost}`, cost_currency: currency } }
}
