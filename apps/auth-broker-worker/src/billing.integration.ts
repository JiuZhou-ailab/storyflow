import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Miniflare } from 'miniflare'
import { handleRequest, type Env } from './index'
import { admitBilling, billingReady, pendingUsage, recordUsage, settleUsage } from './billing'
import type { WalletEntriesPage, WalletTopup, WalletView } from '../../../packages/shared/src/billing'

const mf = new Miniflare({ modules: true, script: 'export default {fetch() { return new Response() }}', d1Databases: ['ACCESS_DB'] })
try {
  const db = await mf.getD1Database('ACCESS_DB')
  for (const file of ['0001_managed_access.sql', '0002_access_audit.sql', '0003_billing.sql']) {
    const sql = await readFile(join(process.argv[2]!, 'migrations', file), 'utf8')
    await db.batch(sql.split(file.startsWith('0001') ? ';' : '-- statement').filter(part => part.trim()).map(part => db.prepare(part)))
  }
  const env: Env = {
    ACCESS_DB: db, STORYFLOW_ACCESS_ENFORCEMENT: 'required', STORYFLOW_BILLING_ENABLED: 'true',
    CRAFT_WEBUI_FEISHU_APP_ID: 'fake-feishu', CRAFT_WEBUI_FEISHU_APP_SECRET: 'fake-feishu-secret', CRAFT_WEBUI_FEISHU_ALLOW_ALL_USERS: 'true',
    STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET: 'fake-app-session-secret', STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: 'fake-model-secret',
    JUMENG_WALLET_BASE_URL: 'https://jumeng.test/gw', JUMENG_WALLET_INTERNAL_KEY: 'fake-internal-key', JUMENG_WALLET_DEDUCTION_TYPE: 'storyflow_topup',
  }
  const originals = new Map<string, unknown>()
  const debitAttempts: string[] = []
  let jumengBalance = 40
  let feishuOpenId = 'test-author'
  let dropDebitResponse = false
  let databaseClock = Date.now()
  let balanceLookups = 0
  const now = Date.now
  Date.now = () => databaseClock
  try {
    const external = async (url: Request | string | URL, init?: RequestInit): Promise<Response> => {
      const path = new URL(url instanceof Request ? url.url : url).pathname
      if (path.endsWith('/oauth/token')) return Response.json({ access_token: 'fake-feishu-token' })
      if (path.endsWith('/user_info')) return Response.json({ data: { open_id: feishuOpenId, tenant_key: 'tenant', mobile: '+8613800001234' } })
      assert.equal(new Headers(init?.headers).get('x-internal-key'), 'fake-internal-key')
      const body = JSON.parse(String(init?.body))
      if (path.endsWith('/getUserBalanceByMobile')) {
        assert.equal(body.mobile, '13800001234')
        return Response.json({ code: '0', result: { userId: 7, nickName: 'Author', balance: jumengBalance } })
      }
      assert.equal(body.userId, 7)
      if (path.endsWith('/pointBalance')) {
        balanceLookups++
        return Response.json({ code: '0', result: { userId: 7, balance: jumengBalance } })
      }
      assert.equal(path, '/gw/storyboard/internal/pointDeduct')
      assert.equal(body.deductionType, 'storyflow_topup')
      assert(Number.isSafeInteger(body.amount) && body.amount > 0)
      debitAttempts.push(body.requestId)
      if (originals.has(body.requestId)) return Response.json(originals.get(body.requestId))
      if (jumengBalance === 0) return Response.json({ code: '500', msg: 'point balance is insufficient' })
      const amount = Math.min(body.amount, jumengBalance)
      jumengBalance -= amount
      const result = { code: '0', result: { amount, balance: jumengBalance, operation: 'deduct' }, traceId: `receipt-${body.requestId}` }
      originals.set(body.requestId, result)
      if (dropDebitResponse) { dropDebitResponse = false; throw new Error('external committed, response lost') }
      return Response.json(result)
    }
    const http = (path: string, method = 'GET', token?: string, body?: object) => handleRequest(new Request(`https://auth.test/api/client-auth/${path}`, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }), env, external)
    const signIn = async () => {
      const response = await http('feishu/exchange', 'POST', undefined, { code: 'authorization', redirectUri: 'http://localhost:6477/callback', codeVerifier: 'desktop-verifier' })
      assert.equal(response.status, 200)
      const data = await response.json() as { appSessionToken: string; user: Record<string, unknown> }
      assert(!('mobile' in data.user))
      return data.appSessionToken
    }
    assert(await billingReady(env))
    assert.equal((await http('wallet')).status, 401)
    const config = await (await http('feishu/config')).json() as { scope: string }
    assert.match(config.scope, /contact:user\.phone:readonly/)
    const token = await signIn()
    const wallet = async () => await (await http('wallet', 'GET', token)).json() as WalletView
    assert.deepEqual(await wallet(), { currency: 'JM_POINT', balance: '0', autoTopup: true, jumeng: { name: 'Author', phoneMasked: '138****1234' }, pendingTopup: false })
    const owner = { subject: 'feishu:test-author', model: 'gpt-5.6-sol' }
    const admit = () => admitBilling(env, owner, external)
    const admitId = async () => {
      const result = await admit()
      assert('id' in result, JSON.stringify(result))
      return result.id
    }
    const usage = (requestId: string, cost: string) => ({ success: true, data: { request_id: requestId, formatted_cost: `💎${cost}` } })
    const first = await admitId()
    assert.equal(balanceLookups, 0)
    assert.deepEqual(debitAttempts, [])
    await recordUsage(env, first, 'run-1')
    assert.deepEqual(await pendingUsage(env), [{ id: first, requestId: 'run-1' }])
    assert.equal(await settleUsage(env, first, 'run-1', usage('wrong-id', '9'), external), false)
    assert.equal((await wallet()).balance, '0')
    dropDebitResponse = true
    assert(await settleUsage(env, first, 'run-1', usage('run-1', '4.125000123'), external))
    assert.equal((await wallet()).balance, '-4.125000123')
    assert.deepEqual(await admit(), { code: 'wallet_recharge_pending' })
    assert.equal(debitAttempts.length, 1)
    databaseClock += 60_001
    const second = await admitId()
    assert.equal(debitAttempts[1], debitAttempts[0])
    assert.equal(jumengBalance, 35)
    assert.equal((await wallet()).balance, '0.874999877')
    assert(await settleUsage(env, first, 'run-1', usage('run-1', '4.125000123'), external))
    await recordUsage(env, second, 'run-2')
    assert(await settleUsage(env, second, 'run-2', usage('run-2', '0.874999877'), external))
    assert.equal((await wallet()).balance, '0')
    assert.equal(debitAttempts.length, 2)
    const third = await admitId()
    await recordUsage(env, third, 'run-3')
    assert(await settleUsage(env, third, 'run-3', usage('run-3', '3'), external))
    assert.equal((await wallet()).balance, '0')
    assert.equal(jumengBalance, 32)
    assert.equal(balanceLookups, 0)
    assert.equal((await http('wallet/auto-topup', 'PATCH', token, { enabled: false })).status, 200)
    assert.deepEqual(await admit(), { code: 'wallet_insufficient_balance' })
    const renewed = await signIn()
    const refreshed = await (await http('wallet', 'GET', renewed)).json() as WalletView
    assert.equal(refreshed.autoTopup, false)
    const recharge = (requestId: string, amount = '10') => http('wallet/topups', 'POST', token, { requestId, amount })
    const manual = await (await recharge('manual-first')).json() as WalletTopup
    assert.equal(manual.status, 'succeeded')
    assert.deepEqual(await (await recharge('manual-first')).json(), manual)
    assert.equal((await recharge('manual-first', '11')).status, 409)
    assert.equal((await recharge('manual-second')).status, 200)
    assert.equal(jumengBalance, 12)
    assert.equal((await wallet()).balance, '20')
    feishuOpenId = 'other-author'
    const other = await signIn()
    assert.equal((await (await http('wallet', 'GET', other)).json() as WalletView).jumeng, null)
    assert.equal((await http(`wallet/topups/${manual.id}`, 'GET', other)).status, 404)
    assert.equal((await http('session/revoke', 'POST', token)).status, 204)
    assert.equal((await http('wallet', 'GET', token)).status, 401)
    const ledger = await (await http('wallet/entries', 'GET', renewed)).json() as WalletEntriesPage
    assert.deepEqual(ledger.items.map(entry => [entry.kind, entry.amount, entry.balanceAfter]), [
      ['manual_topup', '10', '20'], ['manual_topup', '10', '10'], ['auto_topup', '3', '0'], ['model_usage', '-3', '-3'],
      ['model_usage', '-0.874999877', '0'], ['auto_topup', '5', '0.874999877'], ['model_usage', '-4.125000123', '-4.125000123'],
    ])

    // Even when a retry is due, status reads never advance the order or call pointDeduct.
    dropDebitResponse = true
    const submit = () => http('wallet/topups', 'POST', renewed, { requestId: 'manual-read-only', amount: '2' })
    const pending = await (await submit()).json() as WalletTopup
    assert.equal(pending.status, 'pending')
    const attemptsBeforeReads = debitAttempts.length
    databaseClock += 60_001
    for (let attempt = 0; attempt < 2; attempt++) {
      const status = await http(`wallet/topups/${pending.id}`, 'GET', renewed)
      assert.equal(status.status, 202)
      assert.deepEqual(await status.json(), pending)
      const view = await (await http('wallet', 'GET', renewed)).json() as WalletView
      assert.equal(view.balance, '20')
      assert.equal(view.pendingTopup, true)
    }
    assert.equal(debitAttempts.length, attemptsBeforeReads)
    assert.equal((await (await submit()).json() as WalletTopup).status, 'succeeded')
    assert.equal(debitAttempts[attemptsBeforeReads], debitAttempts[attemptsBeforeReads - 1])
    assert.equal(jumengBalance, 10)

    const seedEntries = (prefix: string, count: number) => db.prepare(`WITH RECURSIVE seq(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?
    ) INSERT INTO billing_entries(subject, kind, origin_id, amount_units, balance_after_units, created_at)
      SELECT ?, 'model_usage', ? || n, 0, 22000000000, ? FROM seq`)
      .bind(count, owner.subject, prefix, databaseClock).run()
    await seedEntries('page-entry-', 97)
    const entries = async (cursor?: string) => {
      const response = await http(`wallet/entries${cursor ? `?cursor=${cursor}` : ''}`, 'GET', renewed)
      assert.equal(response.status, 200)
      return await response.json() as WalletEntriesPage
    }
    const page1 = await entries()
    assert.equal(page1.items.length, 50)
    assert.equal(page1.nextCursor, page1.items.at(-1)!.id)
    // A new entry must not displace or duplicate rows from the continuation.
    await seedEntries('new-after-page-one-', 1)
    const page2 = await entries(page1.nextCursor!)
    const page3 = await entries(page2.nextCursor!)
    assert.equal(page2.items.length, 50)
    assert.equal(page3.items.length, 5)
    assert.equal(page3.nextCursor, null)
    const ids = [...page1.items, ...page2.items, ...page3.items].map(entry => Number(entry.id))
    assert.equal(new Set(ids).size, 105)
    assert.deepEqual(ids, [...ids].sort((a, b) => b - a))
  } finally { Date.now = now }
} finally { await mf.dispose() }
