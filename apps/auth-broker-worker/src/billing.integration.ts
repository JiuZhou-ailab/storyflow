import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { exportPKCS8, generateKeyPair } from 'jose'
import { Miniflare, type Request as WorkerRequest } from 'miniflare'
import { handleRequest, type Env } from './index'
import { admitBilling, billingReady, deferUsage, maintainPayments, pendingUsage, recordUsage, settleUsage } from './billing'
import type { WalletBalance, WalletEntriesPage, WalletView } from '../../../packages/shared/src/billing'

const costMigration = '0007_record_hosted_usage_costs.sql'
const migrationFiles = ['0001_managed_access.sql', '0002_access_audit.sql', '0003_billing.sql', '0004_jumeng_union_id.sql', '0005_direct_jumeng_payments.sql', '0006_isolate_pending_payments.sql', costMigration, '0008_wallet_history.sql']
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
    await migrate(db, file)
  }
  const { privateKey } = await generateKeyPair('ES256', { extractable: true })
  const brokerBindings = {
    STORYFLOW_ACCESS_ENFORCEMENT: 'legacy', STORYFLOW_BILLING_ENABLED: 'true',
    CRAFT_WEBUI_FEISHU_APP_ID: 'fake-feishu', CRAFT_WEBUI_FEISHU_APP_SECRET: 'fake-feishu-secret', CRAFT_WEBUI_FEISHU_ALLOW_ALL_USERS: 'true',
    CRAFT_WEBUI_FEISHU_SCOPE: 'contact:user.id:readonly,contact:user.phone:readonly',
    STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET: 'fake-app-session-secret', STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: 'fake-model-secret',
    STORYFLOW_TOOL_GATEWAY_JWT_PRIVATE_KEY: await exportPKCS8(privateKey),
    STORYFLOW_SKILLS_MARKET_JWT_CURRENT_SECRET: 'fake-market-secret',
    JUMENG_WALLET_BASE_URL: 'https://jumeng.test/gw', JUMENG_WALLET_INTERNAL_KEY: 'fake-internal-key', JUMENG_WALLET_DEDUCTION_TYPE: 'storyflow_topup',
  }
  const env: Env = { ...brokerBindings, ACCESS_DB: db }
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
  assert(await billingReady({ ACCESS_DB: db, STORYFLOW_BILLING_ENABLED: 'false' }))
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

  // Debit receipt trace_id resolution: body.traceId > x-trace-id header > unknown (never substitute request_id or replay).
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
  const receiptCosts: Record<string, string> = { 'native-free': '3', 'native-4': '3', 'native-5': '0.999999999' }
  const redirect = () => new Response(null, { status: 307, headers: { location: 'https://redirect.test/replay', 'x-oneapi-request-id': 'redirect-receipt' } })
  const modelScript = await readFile(join(process.argv[3]!, 'model.js'), 'utf8')
  const modelWorker = (name: string, billingEnabled: string) => ({
    name, modules: true, script: modelScript, compatibilityDate: '2026-05-28',
    routes: [`${name}.test/*`],
    bindings: { STORYFLOW_ACCESS_ENFORCEMENT: 'legacy', STORYFLOW_BILLING_ENABLED: billingEnabled,
      STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: brokerBindings.STORYFLOW_GATEWAY_JWT_CURRENT_SECRET,
      NEWAPI_API_KEY: 'fake-newapi-key', NEWAPI_UPSTREAM_BASE_URL: 'https://newapi.test' },
    serviceBindings: { BILLING_AUTHORITY: { name: 'broker', entrypoint: 'BillingAuthority' } },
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
    modelWorker('model', 'true'),
    modelWorker('cost-only', 'false'),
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
    const call = (host = 'model.test', token = modelAccessToken) => native.dispatchFetch(`https://${host}${modelPath}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'test' }),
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
    assert.equal((await call()).status, 200)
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
    assert.deepEqual(await nativeEntries(appSessionToken), [['gpt-5.6-sol', '-1', 0.5]])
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
    assert.equal((await call('cost-only.test', unbound.modelAccessToken)).status, 200)
    await cron('cost-only.test')
    assert.deepEqual(await recorded('native-4'), {
      status: 'settled', cost_units: 3_000_000_000, charge_user: 0, receipt: JSON.stringify(usage('native-4', '3')), due_points: null,
    })
    assert.equal((await call()).status, 200)
    await cron('model.test')
    assert.deepEqual(await recorded('native-5'), {
      status: 'settled', cost_units: 999_999_999, charge_user: 1, receipt: JSON.stringify(usage('native-5', '0.999999999')), due_points: null,
    })
    await cron('auth.test')
    assert.deepEqual(await nativeEntries(appSessionToken), [['gpt-5.6-sol', '0', 0.5], ['gpt-5.6-sol', null, 0.5], ['gpt-5.6-sol', '-1', 0.5]])
    assert.deepEqual(await nativeEntries(unbound.appSessionToken), [['gpt-5.6-sol', '0', undefined], ['deepseek-v4-flash', '0', undefined]])
    assert.equal(balance, 9)
    assert.equal(followed, 0)
    assert.equal(upstreamCalls, 5)
    assert.equal(debitCalls, 2)
  } finally { await native.dispose() }
} finally { Date.now = wallClock; await mf.dispose() }

function usage(requestId: string, cost: string, currency = 'JM_POINT') {
  return { success: true, data: { request_id: requestId, formatted_cost: `💎${cost}`, cost_currency: currency } }
}
