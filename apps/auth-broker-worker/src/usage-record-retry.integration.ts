import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { exportPKCS8, generateKeyPair } from 'jose'
import { Miniflare, type Request as WorkerRequest } from 'miniflare'
import type { D1Database, D1DatabaseSession, D1PreparedStatement } from '@cloudflare/workers-types'
import { type Env } from './index'
import {
  admitBilling,
  deferUsage,
  handlePaymentDispatchQueue,
  handleUsageRecordRetryQueue,
  pendingUsage,
  recordUnchargedUsage,
  recordUsage,
  settleUsage,
  type PaymentDispatchMessage,
  type QueueMessageLike,
  type UsageRecordRetryMessage,
} from './billing'
import type { WalletEntriesPage } from '../../../packages/shared/src/billing'

const migrationFiles = [
  '0001_managed_access.sql',
  '0002_access_audit.sql',
  '0003_billing.sql',
  '0004_jumeng_union_id.sql',
  '0005_direct_jumeng_payments.sql',
  '0006_isolate_pending_payments.sql',
  '0007_record_hosted_usage_costs.sql',
  '0008_wallet_history.sql',
  '0009_release_gemini_canary.sql',
  '0010_billing_query_indexes.sql',
]

async function migrate(db: Awaited<ReturnType<Miniflare['getD1Database']>>, file: string) {
  const sql = await readFile(join(process.argv[2]!, 'migrations', file), 'utf8')
  await db.batch(
    sql.split(file.startsWith('0001') ? ';' : '-- statement')
      .filter(part => part.trim())
      .map(part => db.prepare(part)),
  )
}

function receipt(requestId: string, cost: string) {
  return { success: true, data: { request_id: requestId, formatted_cost: `💎${cost}`, cost_currency: 'JM_POINT' } }
}

type RecordedMessage<T> = QueueMessageLike<T> & {
  acked: number
  retries: Array<number | undefined>
}

function makeQueueMessage<T>(body: T, id: string, attempts = 1): RecordedMessage<T> {
  const msg: RecordedMessage<T> = {
    id,
    attempts,
    body,
    acked: 0,
    retries: [],
    ack() { msg.acked++ },
    retry(options?: { delaySeconds?: number }) { msg.retries.push(options?.delaySeconds) },
  }
  return msg
}

function wrapD1(
  db: D1Database,
  onExecute: (
    sql: string,
    kind: 'run' | 'first' | 'all' | 'batch',
    proceed: () => Promise<unknown>,
  ) => Promise<unknown>,
): D1Database {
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

const mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response() } }', d1Databases: ['ACCESS_DB'] })
try {
  const db = await mf.getD1Database('ACCESS_DB')
  for (const file of migrationFiles) await migrate(db, file)

  const seedUser = async (subject: string, userId: number, name: string) => {
    await db.batch([
      db.prepare('INSERT INTO billing_wallets(subject) VALUES (?) ON CONFLICT DO NOTHING').bind(subject),
      db.prepare('INSERT INTO billing_jumeng_bindings(subject, user_id, name) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
        .bind(subject, userId, name),
    ])
  }
  await seedUser('feishu:retry-user-1', 201, 'Retry Author')

  const { privateKey } = await generateKeyPair('ES256', { extractable: true })
  const brokerBindings = {
    STORYFLOW_ACCESS_ENFORCEMENT: 'legacy',
    CRAFT_WEBUI_FEISHU_APP_ID: 'fake-feishu',
    CRAFT_WEBUI_FEISHU_APP_SECRET: 'fake-feishu-secret',
    CRAFT_WEBUI_FEISHU_ALLOW_ALL_USERS: 'true',
    STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET: 'fake-app-session-secret',
    STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: 'fake-model-secret',
    STORYFLOW_TOOL_GATEWAY_JWT_PRIVATE_KEY: await exportPKCS8(privateKey),
    STORYFLOW_SKILLS_MARKET_JWT_CURRENT_SECRET: 'fake-market-secret',
    JUMENG_WALLET_BASE_URL: 'https://jumeng.test/gw',
    JUMENG_WALLET_INTERNAL_KEY: 'fake-internal-key',
    JUMENG_WALLET_DEDUCTION_TYPE: 'storyflow_topup',
  }

  let balance = 100
  const debits: Array<{ requestId: string; amount: number }> = []
  const providerFetch = async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(input instanceof Request ? input.url : input).pathname
    if (path === '/gw/storyboard/internal/pointBalance') {
      return Response.json({ code: '0', result: { userId: 201, balance } })
    }
    assert.equal(path, '/gw/storyboard/internal/pointDeduct')
    const body = JSON.parse(String(init?.body)) as { amount: number; requestId: string }
    debits.push({ requestId: body.requestId, amount: body.amount })
    balance -= body.amount
    return Response.json({
      code: '0',
      result: { amount: body.amount, balance, operation: 'deduct' },
      traceId: `trace-${body.requestId}`,
    })
  }

  const paymentEnqueued: PaymentDispatchMessage[] = []
  const baseEnv: Env = {
    ...brokerBindings,
    ACCESS_DB: db,
    PAYMENT_DISPATCH_QUEUE: {
      async send(body) { paymentEnqueued.push(body) },
    },
  }

  // S1. Paid usage whose sync recordUsage failed recovers via queue, settles, and debits exactly once;
  //     duplicate delivery (both before and after settlement) is idempotent with zero double-debit.
  const admit1 = await admitBilling(baseEnv, { subject: 'feishu:retry-user-1', model: 'gpt-5.6-sol' }, providerFetch)
  assert('id' in admit1)
  assert.equal(await db.prepare('SELECT status FROM billing_usage WHERE id = ?').bind(admit1.id).first('status'), 'started')

  const retryMsg1: UsageRecordRetryMessage = {
    version: 1,
    kind: 'paid',
    usageId: admit1.id,
    subject: 'feishu:retry-user-1',
    model: 'gpt-5.6-sol',
    receiptId: 'jz-s1',
    billingTier: 'paid',
    modelCallId: null,
    recordedAt: Date.now(),
    enqueuedAt: Date.now(),
  }
  const m1a = makeQueueMessage(retryMsg1, 's1-a')
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m1a] }, baseEnv)
  assert.equal(m1a.acked, 1)
  assert.deepEqual(await db.prepare('SELECT status, upstream_id FROM billing_usage WHERE id = ?').bind(admit1.id).first(), {
    status: 'pending',
    upstream_id: 'jz-s1',
  })

  // Duplicate delivery while pending is idempotent and does not advance/reset next_attempt_at.
  await db.prepare('UPDATE billing_usage SET next_attempt_at = 12345 WHERE id = ?').bind(admit1.id).run()
  const m1b = makeQueueMessage(retryMsg1, 's1-b', 2)
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m1b] }, baseEnv)
  assert.equal(m1b.acked, 1)
  assert.equal(await db.prepare('SELECT next_attempt_at FROM billing_usage WHERE id = ?').bind(admit1.id).first('next_attempt_at'), 12345)

  // Settle + payment dispatch debits once.
  const due1 = await pendingUsage(baseEnv)
  assert(due1.some(row => row.id === admit1.id && row.requestId === 'jz-s1'))
  assert.equal(await settleUsage(baseEnv, admit1.id, 'jz-s1', receipt('jz-s1', '2')), true)
  assert.equal(paymentEnqueued.length, 1)
  const pMsg1 = makeQueueMessage(paymentEnqueued.shift()!, 'pay-s1')
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [pMsg1] }, baseEnv, providerFetch)
  assert.equal(pMsg1.acked, 1)
  assert.equal(debits.length, 1)
  assert.equal(balance, 99)

  // Re-delivery AFTER settlement must remain settled with zero extra charges or debits.
  const m1c = makeQueueMessage(retryMsg1, 's1-c', 3)
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m1c] }, baseEnv)
  assert.equal(m1c.acked, 1)
  assert.equal(await db.prepare('SELECT status FROM billing_usage WHERE id = ?').bind(admit1.id).first('status'), 'settled')
  assert.equal(debits.length, 1)

  // S2. Outage longer than LATE_HEADERS (20m) when registration started BEFORE the 20m deadline:
  //     pendingUsage expires started -> unconfirmed (upstream_id IS NULL, next_attempt_at preserved at created_at + 20m);
  //     queue replay rescues it back to pending, settles, and debits once.
  const admit2 = await admitBilling(baseEnv, { subject: 'feishu:retry-user-1', model: 'gpt-5.6-sol' }, providerFetch)
  assert('id' in admit2)
  const s2Now = Date.now()
  const s2CreatedAt = s2Now - 25 * 60 * 1000
  const s2Deadline = s2CreatedAt + 20 * 60 * 1000
  await db.prepare('UPDATE billing_usage SET created_at = ?, next_attempt_at = ? WHERE id = ?')
    .bind(s2CreatedAt, s2Deadline, admit2.id).run()
  await pendingUsage(baseEnv)
  assert.deepEqual(await db.prepare('SELECT status, upstream_id, next_attempt_at FROM billing_usage WHERE id = ?').bind(admit2.id).first(), {
    status: 'unconfirmed',
    upstream_id: null,
    next_attempt_at: s2Deadline,
  })
  const m2 = makeQueueMessage<UsageRecordRetryMessage>({
    version: 1,
    kind: 'paid',
    usageId: admit2.id,
    subject: 'feishu:retry-user-1',
    model: 'gpt-5.6-sol',
    receiptId: 'jz-s2-late',
    billingTier: 'paid',
    modelCallId: null,
    recordedAt: s2CreatedAt + 5_000, // registration started 5s after admit (well before the 20m deadline)
    enqueuedAt: s2CreatedAt + 6_000,
  }, 's2-late')
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m2] }, baseEnv)
  assert.equal(m2.acked, 1)
  assert.deepEqual(await db.prepare('SELECT status, upstream_id FROM billing_usage WHERE id = ?').bind(admit2.id).first(), {
    status: 'pending',
    upstream_id: 'jz-s2-late',
  })
  assert.equal(await settleUsage(baseEnv, admit2.id, 'jz-s2-late', receipt('jz-s2-late', '4')), true)
  const pMsg2 = makeQueueMessage(paymentEnqueued.shift()!, 'pay-s2')
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [pMsg2] }, baseEnv, providerFetch)
  assert.equal(pMsg2.acked, 1)
  assert.equal(debits.length, 2)
  assert.equal(balance, 97)

  // S2b. Upstream headers arrived PAST the 20m LATE_HEADERS deadline (created_at = now-40m, next_attempt_at = now-20m,
  //      recordedAt = now-5m): replay MUST match sync recordUsage and leave the row unconfirmed / uncharged (0 debits),
  //      both when cron already swept it to unconfirmed and when it is still in started.
  const debitsBeforeLate = debits.length
  const balanceBeforeLate = balance
  const lateNow = Date.now()
  const lateCreatedAt = lateNow - 40 * 60 * 1000
  const lateDeadline = lateCreatedAt + 20 * 60 * 1000
  const lateRecordedAt = lateNow - 5 * 60 * 1000

  const admit2LateSwept = await admitBilling(baseEnv, { subject: 'feishu:retry-user-1', model: 'gpt-5.6-sol' }, providerFetch)
  assert('id' in admit2LateSwept)
  await db.prepare('UPDATE billing_usage SET created_at = ?, next_attempt_at = ? WHERE id = ?')
    .bind(lateCreatedAt, lateDeadline, admit2LateSwept.id).run()
  await pendingUsage(baseEnv)
  assert.equal(await db.prepare('SELECT status FROM billing_usage WHERE id = ?').bind(admit2LateSwept.id).first('status'), 'unconfirmed')

  const m2LateSwept = makeQueueMessage<UsageRecordRetryMessage>({
    version: 1,
    kind: 'paid',
    usageId: admit2LateSwept.id,
    subject: 'feishu:retry-user-1',
    model: 'gpt-5.6-sol',
    receiptId: 'jz-s2b-late-swept',
    billingTier: 'paid',
    modelCallId: null,
    recordedAt: lateRecordedAt,
    enqueuedAt: lateRecordedAt + 1_000,
  }, 's2b-late-swept')
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m2LateSwept] }, baseEnv)
  assert.equal(m2LateSwept.acked, 1)
  assert.deepEqual(await db.prepare('SELECT status, upstream_id FROM billing_usage WHERE id = ?').bind(admit2LateSwept.id).first(), {
    status: 'unconfirmed',
    upstream_id: null,
  })
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_charges WHERE usage_id = ?').bind(admit2LateSwept.id).first('n'), 0)

  const admit2LateStarted = await admitBilling(baseEnv, { subject: 'feishu:retry-user-1', model: 'gpt-5.6-sol' }, providerFetch)
  assert('id' in admit2LateStarted)
  await db.prepare('UPDATE billing_usage SET created_at = ?, next_attempt_at = ? WHERE id = ?')
    .bind(lateCreatedAt, lateDeadline, admit2LateStarted.id).run()
  const m2LateStarted = makeQueueMessage<UsageRecordRetryMessage>({
    version: 1,
    kind: 'paid',
    usageId: admit2LateStarted.id,
    subject: 'feishu:retry-user-1',
    model: 'gpt-5.6-sol',
    receiptId: 'jz-s2b-late-started',
    billingTier: 'paid',
    modelCallId: null,
    recordedAt: lateRecordedAt,
    enqueuedAt: lateRecordedAt + 1_000,
  }, 's2b-late-started')
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m2LateStarted] }, baseEnv)
  assert.equal(m2LateStarted.acked, 1)
  assert.deepEqual(await db.prepare('SELECT status, upstream_id FROM billing_usage WHERE id = ?').bind(admit2LateStarted.id).first(), {
    status: 'unconfirmed',
    upstream_id: null,
  })
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_charges WHERE usage_id = ?').bind(admit2LateStarted.id).first('n'), 0)

  const dueAfterLate = await pendingUsage(baseEnv)
  assert(!dueAfterLate.some(row => row.id === admit2LateSwept.id || row.id === admit2LateStarted.id))
  assert.equal(paymentEnqueued.length, 0)
  assert.equal(debits.length, debitsBeforeLate)
  assert.equal(balance, balanceBeforeLate)

  // A row already expired after 24h WITH an upstream_id (deferUsage) must NEVER be overwritten to pending again.
  const admit2Expired = await admitBilling(baseEnv, { subject: 'feishu:retry-user-1', model: 'gpt-5.6-sol' }, providerFetch)
  assert('id' in admit2Expired)
  await recordUsage(baseEnv, admit2Expired.id, 'jz-s2-24h')
  await db.prepare('UPDATE billing_usage SET created_at = 0 WHERE id = ?').bind(admit2Expired.id).run()
  await deferUsage(baseEnv, admit2Expired.id)
  assert.deepEqual(await db.prepare('SELECT status, upstream_id FROM billing_usage WHERE id = ?').bind(admit2Expired.id).first(), {
    status: 'unconfirmed',
    upstream_id: 'jz-s2-24h',
  })
  const m2Expired = makeQueueMessage<UsageRecordRetryMessage>({
    version: 1,
    kind: 'paid',
    usageId: admit2Expired.id,
    subject: 'feishu:retry-user-1',
    model: 'gpt-5.6-sol',
    receiptId: 'jz-s2-24h',
    billingTier: 'paid',
    modelCallId: null,
    recordedAt: 0,
    enqueuedAt: 0,
  }, 's2-24h-dup')
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m2Expired] }, baseEnv)
  assert.equal(m2Expired.acked, 1)
  assert.equal(await db.prepare('SELECT status FROM billing_usage WHERE id = ?').bind(admit2Expired.id).first('status'), 'unconfirmed')

  // S3. Mid-commit drop on sync recordUsage + queue retry -> already_recorded, zero duplicate work.
  const admit3 = await admitBilling(baseEnv, { subject: 'feishu:retry-user-1', model: 'gpt-5.6-sol' }, providerFetch)
  assert('id' in admit3)
  await recordUsage(baseEnv, admit3.id, 'jz-s3-midcommit')
  const m3 = makeQueueMessage<UsageRecordRetryMessage>({
    version: 1,
    kind: 'paid',
    usageId: admit3.id,
    subject: 'feishu:retry-user-1',
    model: 'gpt-5.6-sol',
    receiptId: 'jz-s3-midcommit',
    billingTier: 'paid',
    modelCallId: null,
    recordedAt: Date.now(),
    enqueuedAt: Date.now(),
  }, 's3-mid')
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m3] }, baseEnv)
  assert.equal(m3.acked, 1)
  assert.equal(await db.prepare('SELECT status FROM billing_usage WHERE id = ?').bind(admit3.id).first('status'), 'pending')

  // S4. Duplicate upstream receipt conflict marks the conflicting started row unconfirmed and acks.
  const admit4 = await admitBilling(baseEnv, { subject: 'feishu:retry-user-1', model: 'gpt-5.6-sol' }, providerFetch)
  assert('id' in admit4)
  const m4 = makeQueueMessage<UsageRecordRetryMessage>({
    version: 1,
    kind: 'paid',
    usageId: admit4.id,
    subject: 'feishu:retry-user-1',
    model: 'gpt-5.6-sol',
    receiptId: 'jz-s3-midcommit', // already owned by admit3
    billingTier: 'paid',
    modelCallId: null,
    recordedAt: Date.now(),
    enqueuedAt: Date.now(),
  }, 's4-conflict')
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m4] }, baseEnv)
  assert.equal(m4.acked, 1)
  assert.deepEqual(await db.prepare('SELECT status, upstream_id FROM billing_usage WHERE id = ?').bind(admit4.id).first(), {
    status: 'unconfirmed',
    upstream_id: null,
  })

  // S5. Paid redirect / missing receipt (receiptId=null) marks started -> unconfirmed idempotently.
  const admit5 = await admitBilling(baseEnv, { subject: 'feishu:retry-user-1', model: 'gpt-5.6-sol' }, providerFetch)
  assert('id' in admit5)
  const m5a = makeQueueMessage<UsageRecordRetryMessage>({
    version: 1,
    kind: 'paid',
    usageId: admit5.id,
    subject: 'feishu:retry-user-1',
    model: 'gpt-5.6-sol',
    receiptId: null,
    logReceiptId: 'jz-redirect-never-settle',
    billingTier: 'paid',
    modelCallId: null,
    recordedAt: Date.now(),
    enqueuedAt: Date.now(),
  }, 's5-a')
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m5a] }, baseEnv)
  assert.equal(m5a.acked, 1)
  assert.deepEqual(await db.prepare('SELECT status, upstream_id FROM billing_usage WHERE id = ?').bind(admit5.id).first(), {
    status: 'unconfirmed',
    upstream_id: null,
  })
  const m5b = makeQueueMessage(m5a.body, 's5-b', 2)
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m5b] }, baseEnv)
  assert.equal(m5b.acked, 1)

  // S6. Uncharged (free with receipt, free without receipt + mid-commit drop, canary) replay idempotently without charging.
  const freeUsageId = crypto.randomUUID()
  const mFree1 = makeQueueMessage<UsageRecordRetryMessage>({
    version: 1,
    kind: 'uncharged',
    usageId: freeUsageId,
    subject: 'feishu:unbound-free-user',
    model: 'deepseek-v4-flash',
    receiptId: 'jz-free-s6',
    billingTier: 'free',
    modelCallId: null,
    recordedAt: Date.now() - 10_000,
    enqueuedAt: Date.now(),
  }, 's6-free-1')
  const mFree2 = makeQueueMessage(mFree1.body, 's6-free-2', 2)
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [mFree1] }, baseEnv)
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [mFree2] }, baseEnv)
  assert.equal(mFree1.acked, 1)
  assert.equal(mFree2.acked, 1)
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_usage WHERE id = ?').bind(freeUsageId).first('n'), 1)
  assert.equal(await settleUsage(baseEnv, freeUsageId, 'jz-free-s6', receipt('jz-free-s6', '3')), true)
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_charges WHERE usage_id = ?').bind(freeUsageId).first('n'), 0)
  assert.equal(paymentEnqueued.length, 0)

  // Free with receiptId=null: sync recordUnchargedUsage already committed (mid-commit drop), queue replay with same usageId inserts 0 duplicates!
  const freeNullUsageId = crypto.randomUUID()
  await recordUnchargedUsage(baseEnv, { subject: 'feishu:unbound-free-user', model: 'deepseek-v4-flash' }, null, freeNullUsageId)
  const mFreeNull = makeQueueMessage<UsageRecordRetryMessage>({
    version: 1,
    kind: 'uncharged',
    usageId: freeNullUsageId,
    subject: 'feishu:unbound-free-user',
    model: 'deepseek-v4-flash',
    receiptId: null,
    billingTier: 'free',
    modelCallId: null,
    recordedAt: Date.now(),
    enqueuedAt: Date.now(),
  }, 's6-free-null')
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [mFreeNull] }, baseEnv)
  assert.equal(mFreeNull.acked, 1)
  assert.equal(
    await db.prepare("SELECT COUNT(*) AS n FROM billing_usage WHERE subject = 'feishu:unbound-free-user' AND upstream_id IS NULL").first('n'),
    1,
  )

  // Canary replay
  const canaryUsageId = crypto.randomUUID()
  const mCanary = makeQueueMessage<UsageRecordRetryMessage>({
    version: 1,
    kind: 'uncharged',
    usageId: canaryUsageId,
    subject: 'release-canary',
    model: 'gpt-5.6-sol',
    receiptId: 'jz-canary-s6',
    billingTier: 'canary',
    modelCallId: null,
    recordedAt: Date.now(),
    enqueuedAt: Date.now(),
  }, 's6-canary')
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [mCanary] }, baseEnv)
  assert.equal(mCanary.acked, 1)
  assert.deepEqual(await db.prepare('SELECT subject, status, charge_user FROM billing_usage WHERE id = ?').bind(canaryUsageId).first(), {
    subject: 'release-canary',
    status: 'pending',
    charge_user: 0,
  })

  // S6b. Model IDs containing ':' or '@' (e.g. qwen3:32b, claude-sonnet@20241022) survive retry replay intact.
  for (const [idx, modelName] of ['qwen3:32b', 'claude-sonnet@20241022'].entries()) {
    const specialId = crypto.randomUUID()
    const specialReceipt = `jz-special-model-${idx}`
    const msgSpecial = makeQueueMessage<UsageRecordRetryMessage>({
      version: 1,
      kind: 'uncharged',
      usageId: specialId,
      subject: 'feishu:unbound-free-user',
      model: modelName,
      receiptId: specialReceipt,
      billingTier: 'free',
      modelCallId: null,
      recordedAt: Date.now(),
      enqueuedAt: Date.now(),
    }, `s6b-${idx}`)
    await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [msgSpecial] }, baseEnv)
    assert.equal(msgSpecial.acked, 1)
    assert.deepEqual(
      await db.prepare('SELECT model, status, upstream_id, charge_user FROM billing_usage WHERE id = ?').bind(specialId).first(),
      { model: modelName, status: 'pending', upstream_id: specialReceipt, charge_user: 0 },
    )
  }

  // S7. D1 overload inside consumer retries with delay, then recovers cleanly once D1 returns.
  const admit7 = await admitBilling(baseEnv, { subject: 'feishu:retry-user-1', model: 'gpt-5.6-sol' }, providerFetch)
  assert('id' in admit7)
  let injectedOverload = false
  const overloadEnv: Env = {
    ...baseEnv,
    ACCESS_DB: wrapD1(db, async (sql, _kind, proceed) => {
      if (sql.includes('UPDATE OR IGNORE billing_usage') && !injectedOverload) {
        injectedOverload = true
        throw new Error('D1_ERROR: D1 DB is overloaded. Too many requests queued.')
      }
      return proceed()
    }),
  }
  const msg7Body: UsageRecordRetryMessage = {
    version: 1,
    kind: 'paid',
    usageId: admit7.id,
    subject: 'feishu:retry-user-1',
    model: 'gpt-5.6-sol',
    receiptId: 'jz-s7-overload',
    billingTier: 'paid',
    modelCallId: null,
    recordedAt: Date.now(),
    enqueuedAt: Date.now(),
  }
  const m7a = makeQueueMessage(msg7Body, 's7-a', 1)
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m7a] }, overloadEnv)
  assert.equal(injectedOverload, true)
  assert.equal(m7a.acked, 0)
  assert.deepEqual(m7a.retries, [10])
  assert.equal(await db.prepare('SELECT status FROM billing_usage WHERE id = ?').bind(admit7.id).first('status'), 'started')

  const m7b = makeQueueMessage(msg7Body, 's7-a', 2)
  await handleUsageRecordRetryQueue({ queue: 'storyflow-usage-record-retry', messages: [m7b] }, baseEnv)
  assert.equal(m7b.acked, 1)
  assert.equal(await db.prepare('SELECT status FROM billing_usage WHERE id = ?').bind(admit7.id).first('status'), 'pending')

  // S8. Native Miniflare end-to-end with real bundled model-gateway + auth-broker + BOTH real Cloudflare Queues
  //     (storyflow-usage-record-retry AND storyflow-payment-dispatch).
  //     Injects synchronous recordUsage/recordUnchargedUsage failure at the Service Binding boundary so model-gateway
  //     must recover exclusively through the durable Cloudflare Queue, then settle and debit exactly once with zero
  //     upstream model replay.
  let nativeBalance = 40
  let nativePaidModelPosts = 0
  let nativeFreeModelPosts = 0
  let nativeDeductCalls = 0
  const nativeDeductDone = Promise.withResolvers<void>()

  const brokerScript = await readFile(join(process.argv[3]!, 'broker.js'), 'utf8')
  const modelScript = await readFile(join(process.argv[3]!, 'model.js'), 'utf8')
  const faultyBillingProxyScript = `
    import { WorkerEntrypoint } from 'cloudflare:workers';
    export class BillingAuthority extends WorkerEntrypoint {
      ready() { return this.env.REAL_BILLING.ready(); }
      admit(input) { return this.env.REAL_BILLING.admit(input); }
      async recordUsage() { throw new Error('D1_ERROR: D1 DB is overloaded. Simulated sync recordUsage outage'); }
      async recordUnchargedUsage() { throw new Error('D1_ERROR: D1 DB is overloaded. Simulated sync recordUnchargedUsage outage'); }
      pendingUsage() { return this.env.REAL_BILLING.pendingUsage(); }
      settleUsage(id, reqId, r) { return this.env.REAL_BILLING.settleUsage(id, reqId, r); }
      deferUsage(id) { return this.env.REAL_BILLING.deferUsage(id); }
    }
    export default { fetch() { return new Response('ok'); } };
  `

  const native = new Miniflare({
    unsafeTriggerHandlers: true,
    workers: [
      {
        name: 'broker',
        modules: true,
        script: brokerScript,
        compatibilityDate: '2026-05-28',
        routes: ['auth.test/*'],
        d1Databases: ['ACCESS_DB'],
        queueProducers: { PAYMENT_DISPATCH_QUEUE: 'storyflow-payment-dispatch' },
        queueConsumers: {
          'storyflow-payment-dispatch': {
            maxBatchSize: 4,
            maxBatchTimeout: 0,
            maxRetries: 5,
            retryDelay: 10,
          },
          'storyflow-usage-record-retry': {
            maxBatchSize: 10,
            maxBatchTimeout: 0,
            maxRetries: 10,
            retryDelay: 15,
          },
        },
        bindings: {
          ...brokerBindings,
          PAYMENT_DISPATCH_CONCURRENCY: '32',
        },
        outboundService: async (request: WorkerRequest) => {
          const url = new URL(request.url)
          if (url.pathname.endsWith('/oauth/token')) return Response.json({ access_token: 'fake-token' })
          if (url.pathname.endsWith('/user_info')) {
            return Response.json({ data: { open_id: 'native-usage-retry-user', union_id: 'on_usage_retry' } })
          }
          const body = JSON.parse(await request.text()) as { amount?: number; requestId?: string }
          if (url.pathname.endsWith('/getUserBalanceByMobile')) {
            return Response.json({ code: '0', result: { userId: 88, nickName: 'Recovery Author', balance: nativeBalance } })
          }
          if (url.pathname.endsWith('/pointBalance')) {
            return Response.json({ code: '0', result: { userId: 88, balance: nativeBalance } })
          }
          assert.equal(url.pathname, '/gw/storyboard/internal/pointDeduct')
          nativeDeductCalls++
          nativeBalance -= body.amount!
          nativeDeductDone.resolve()
          return Response.json({
            code: '0',
            result: { amount: body.amount, balance: nativeBalance, operation: 'deduct' },
            traceId: `native-recovery-trace-${body.requestId}`,
          })
        },
      },
      {
        name: 'faulty-billing-proxy',
        modules: true,
        script: faultyBillingProxyScript,
        compatibilityDate: '2026-05-28',
        serviceBindings: { REAL_BILLING: { name: 'broker', entrypoint: 'BillingAuthority' } },
      },
      {
        name: 'model',
        modules: true,
        script: modelScript,
        compatibilityDate: '2026-05-28',
        routes: ['model.test/*'],
        bindings: {
          STORYFLOW_ACCESS_ENFORCEMENT: 'legacy',
          STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: brokerBindings.STORYFLOW_GATEWAY_JWT_CURRENT_SECRET,
          NEWAPI_API_KEY: 'fake-newapi-key',
          NEWAPI_UPSTREAM_BASE_URL: 'https://newapi.test',
        },
        serviceBindings: { BILLING_AUTHORITY: { name: 'faulty-billing-proxy', entrypoint: 'BillingAuthority' } },
        queueProducers: { USAGE_RECORD_RETRY_QUEUE: 'storyflow-usage-record-retry' },
        outboundService: (request: WorkerRequest) => {
          const url = new URL(request.url)
          if (url.pathname === '/v1/responses') {
            nativePaidModelPosts++
            return Response.json({ output: ['paid-ok'] }, { headers: { 'x-oneapi-request-id': 'native-retry-paid-1' } })
          }
          if (url.pathname === '/v1/chat/completions') {
            nativeFreeModelPosts++
            return Response.json({ text: 'free-ok' }, { headers: { 'x-oneapi-request-id': 'native-retry-free-1' } })
          }
          assert(url.pathname.startsWith('/v1/chat/completions/usage/'), url.pathname)
          const reqId = url.pathname.slice('/v1/chat/completions/usage/'.length)
          return Response.json(receipt(reqId, reqId === 'native-retry-paid-1' ? '2' : '3'))
        },
      },
    ],
  })

  try {
    const nativeDb = await native.getD1Database('ACCESS_DB', 'broker')
    for (const file of migrationFiles) await migrate(nativeDb, file)

    const loginRes = await native.dispatchFetch('https://auth.test/api/client-auth/feishu/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'auth', redirectUri: 'http://localhost:6477/callback', codeVerifier: 'verifier' }),
    })
    assert.equal(loginRes.status, 200)
    const { modelAccessToken, appSessionToken } = await loginRes.json() as { modelAccessToken: string; appSessionToken: string }

    // Issue 1 paid call + 1 free call while sync recordUsage / recordUnchargedUsage are failing.
    const paidRes = await native.dispatchFetch('https://model.test/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${modelAccessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'hello' }),
    })
    assert.equal(paidRes.status, 200)
    assert.deepEqual(await paidRes.json(), { output: ['paid-ok'] })

    const freeRes = await native.dispatchFetch('https://model.test/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${modelAccessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [] }),
    })
    assert.equal(freeRes.status, 200)
    assert.deepEqual(await freeRes.json(), { text: 'free-ok' })

    // Wait for native Cloudflare Queue storyflow-usage-record-retry to deliver both rows to broker D1.
    for (let attempt = 0; attempt < 200; attempt++) {
      const pendingRows = await nativeDb.prepare(
        "SELECT upstream_id FROM billing_usage WHERE status = 'pending' AND upstream_id IN ('native-retry-paid-1', 'native-retry-free-1')",
      ).all<{ upstream_id: string }>()
      if (pendingRows.results.length === 2) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const recoveredRows = await nativeDb.prepare(
      'SELECT upstream_id, status, charge_user FROM billing_usage ORDER BY charge_user DESC',
    ).all<{ upstream_id: string; status: string; charge_user: number }>()
    assert.deepEqual(recoveredRows.results, [
      { upstream_id: 'native-retry-paid-1', status: 'pending', charge_user: 1 },
      { upstream_id: 'native-retry-free-1', status: 'pending', charge_user: 0 },
    ])

    // Trigger model-gateway receipt cron to settle both recovered rows -> paid row triggers payment-dispatch queue!
    const modelCron = await native.dispatchFetch('https://model.test/cdn-cgi/handler/scheduled')
    assert.equal(modelCron.status, 200, await modelCron.text())

    await Promise.race([
      nativeDeductDone.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for native payment dispatch debit')), 5_000)),
    ])
    for (let attempt = 0; attempt < 100; attempt++) {
      const settledCharges = await nativeDb.prepare("SELECT COUNT(*) AS n FROM billing_charges WHERE status = 'settled'").first<number>('n')
      if (settledCharges === 1) break
      await new Promise(resolve => setTimeout(resolve, 15))
    }

    // Verify exact conservation: 1 paid POST, 1 free POST, 1 debit of 1 point, both usages settled!
    assert.equal(nativePaidModelPosts, 1)
    assert.equal(nativeFreeModelPosts, 1)
    assert.equal(nativeDeductCalls, 1)
    assert.equal(nativeBalance, 39)
    assert.equal(await nativeDb.prepare("SELECT COUNT(*) AS n FROM billing_usage WHERE status = 'settled'").first('n'), 2)
    assert.equal(await nativeDb.prepare("SELECT COUNT(*) AS n FROM billing_charges WHERE status = 'settled'").first('n'), 1)

    const entriesRes = await native.dispatchFetch('https://auth.test/api/client-auth/wallet/entries', {
      headers: { authorization: `Bearer ${appSessionToken}` },
    })
    assert.equal(entriesRes.status, 200)
    const entries = await entriesRes.json() as WalletEntriesPage
    assert.equal(entries.items.filter(item => item.model === 'gpt-5.6-sol' && item.amount === '-1').length, 1)
    assert.equal(entries.items.filter(item => item.model === 'deepseek-v4-flash' && item.amount === '0').length, 1)
  } finally {
    await native.dispose()
  }
} finally {
  await mf.dispose()
}
