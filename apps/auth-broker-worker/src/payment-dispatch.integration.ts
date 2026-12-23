import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { exportPKCS8, generateKeyPair } from 'jose'
import { Miniflare, type Request as WorkerRequest } from 'miniflare'
import type { D1Database, D1DatabaseSession, D1PreparedStatement } from '@cloudflare/workers-types'
import { type Env } from './index'
import {
  admitBilling,
  handlePaymentDispatchQueue,
  maintainDebts,
  maintainPayments,
  settleUsage,
  type PaymentDispatchMessage,
  type QueueMessageLike,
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

type RecordedMessage = QueueMessageLike<PaymentDispatchMessage> & {
  acked: number
  retries: Array<number | undefined>
}

function makeQueueMessage(body: PaymentDispatchMessage, id: string, attempts = 1): RecordedMessage {
  const msg: RecordedMessage = {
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
    params: readonly unknown[],
  ) => Promise<unknown>,
): D1Database {
  const rawStmts = new WeakMap<D1PreparedStatement, D1PreparedStatement>()
  const wrapStmt = (stmt: D1PreparedStatement, sql: string, params: readonly unknown[] = []): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrapStmt(stmt.bind(...values), sql, values),
      run: () => onExecute(sql, 'run', () => stmt.run(), params) as ReturnType<D1PreparedStatement['run']>,
      first: ((col?: string) => onExecute(sql, 'first', () => col === undefined ? stmt.first() : stmt.first(col), params)) as D1PreparedStatement['first'],
      all: () => onExecute(sql, 'all', () => stmt.all(), params) as ReturnType<D1PreparedStatement['all']>,
      raw: stmt.raw.bind(stmt),
    } as unknown as D1PreparedStatement
    rawStmts.set(wrapped, stmt)
    return wrapped
  }
  const wrapSession = (session: D1DatabaseSession): D1DatabaseSession => ({
    prepare: (sql: string) => wrapStmt(session.prepare(sql), sql),
    batch: <T = unknown>(stmts: D1PreparedStatement[]) =>
      onExecute('BATCH', 'batch', () => session.batch<T>(stmts.map(s => rawStmts.get(s) ?? s)), []) as Promise<Awaited<ReturnType<D1DatabaseSession['batch']>>>,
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

  for (let i = 1; i <= 6; i++) {
    await seedUser(`feishu:user-${i}`, 100 + i, `User ${i}`)
  }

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

  const balances = new Map<number, number>()
  for (let i = 1; i <= 6; i++) balances.set(100 + i, 100)

  const debits: Array<{ requestId: string; userId: number; amount: number }> = []
  let activeTotal = 0
  let maxActiveTotal = 0
  const activeByUser = new Map<number, number>()
  const maxActiveByUser = new Map<number, number>()
  let onDeduct: ((req: { userId: number; amount: number; requestId: string }) => Promise<void> | void) | undefined
  let failNextDeduct = false
  // Jumeng applies the debit but the response is lost (receipt unknown to Storyflow).
  let loseNextDeductResponse = false

  const providerFetch = async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(input instanceof Request ? input.url : input).pathname
    if (path === '/gw/storyboard/internal/pointBalance') {
      const body = JSON.parse(String(init?.body)) as { userId: number }
      return Response.json({
        code: '0',
        result: { userId: body.userId, balance: balances.get(body.userId) ?? 0 },
      })
    }
    assert.equal(path, '/gw/storyboard/internal/pointDeduct')
    const body = JSON.parse(String(init?.body)) as { userId: number; amount: number; requestId: string; deductionType: string }
    assert.equal(body.deductionType, 'storyflow_topup')
    assert(!debits.some(d => d.requestId === body.requestId), 'Replayed a non-idempotent debit requestId')
    debits.push({ requestId: body.requestId, userId: body.userId, amount: body.amount })

    activeTotal++
    maxActiveTotal = Math.max(maxActiveTotal, activeTotal)
    const userActive = (activeByUser.get(body.userId) ?? 0) + 1
    activeByUser.set(body.userId, userActive)
    maxActiveByUser.set(body.userId, Math.max(maxActiveByUser.get(body.userId) ?? 0, userActive))

    try {
      if (onDeduct) await onDeduct(body)
      if (failNextDeduct) {
        failNextDeduct = false
        throw new Error('provider disconnected during deduct')
      }
      const current = balances.get(body.userId) ?? 0
      if (current === 0) return Response.json({ code: '500', msg: 'point balance is insufficient' })
      const amount = Math.min(body.amount, current)
      balances.set(body.userId, current - amount)
      if (loseNextDeductResponse) {
        loseNextDeductResponse = false
        throw new Error('provider response lost after deduct')
      }
      return Response.json({
        code: '0',
        result: { amount, balance: current - amount, operation: 'deduct' },
        traceId: `trace-${body.requestId}`,
      })
    } finally {
      activeTotal--
      activeByUser.set(body.userId, (activeByUser.get(body.userId) ?? 1) - 1)
    }
  }

  const recordedMetrics: Array<{ blobs?: unknown[]; doubles?: number[]; indexes?: unknown[] }> = []
  const enqueued: PaymentDispatchMessage[] = []
  const baseEnv: Env = {
    ...brokerBindings,
    ACCESS_DB: db,
    METRICS: {
      writeDataPoint(point) {
        if (point) recordedMetrics.push(point)
      },
    },
    PAYMENT_DISPATCH_QUEUE: {
      async send(body) {
        enqueued.push(body)
      },
    },
  }

  let seq = 0
  const insertPendingUsage = async (subject: string, chargeUser = 1) => {
    seq++
    const usageId = `usage-${seq}`
    const requestId = `req-${seq}`
    const now = Date.now()
    await db.prepare(`INSERT INTO billing_usage(id, subject, model, status, upstream_id, created_at, next_attempt_at, charge_user)
      VALUES (?, ?, 'gpt-5.6-sol', 'pending', ?, ?, ?, ?)`).bind(usageId, subject, requestId, now, now, chargeUser).run()
    return { usageId, requestId }
  }

  const settlePaid = async (subject: string, cost = '2', envOverride: Env = baseEnv) => {
    const { usageId, requestId } = await insertPendingUsage(subject, 1)
    assert.equal(await settleUsage(envOverride, usageId, requestId, receipt(requestId, cost)), true)
    return { usageId, requestId }
  }

  const seedDebt = async (subject: string, duePoints = 2, paidPoints = 0) => {
    seq++
    const usageId = `debt-usage-${seq}`
    const requestId = `debt-req-${seq}`
    const now = Date.now()
    const receiptUnits = duePoints * 1_000_000_000
    await db.batch([
      db.prepare(`INSERT INTO billing_usage(id, subject, model, status, upstream_id, created_at, next_attempt_at, charge_user, cost_units)
        VALUES (?, ?, 'gpt-5.6-sol', 'settled', ?, ?, ?, 1, ?)`).bind(usageId, subject, requestId, now, now, receiptUnits * 2),
      db.prepare(`INSERT INTO billing_charges(usage_id, subject, receipt_units, due_points, paid_points, status)
        VALUES (?, ?, ?, ?, ?, 'debt')`).bind(usageId, subject, receiptUnits, duePoints, paidPoints),
    ])
    return { usageId, requestId }
  }

  // 1. Enqueue behavior: paid >= 1 point enqueues once; duplicate settle, free usage, and sub-1-point usage do NOT enqueue.
  enqueued.length = 0
  const paid1 = await settlePaid('feishu:user-1', '2')
  assert.equal(enqueued.length, 1)
  assert.equal(enqueued[0]?.usageId, paid1.usageId)
  assert.equal(enqueued[0]?.subject, 'feishu:user-1')
  assert.equal(enqueued[0]?.version, 1)
  // Duplicate settleUsage does not enqueue again.
  assert.equal(await settleUsage(baseEnv, paid1.usageId, paid1.requestId, receipt(paid1.requestId, '2')), true)
  assert.equal(enqueued.length, 1)
  // Free usage (charge_user = 0) does not enqueue.
  const freeUsage = await insertPendingUsage('feishu:user-1', 0)
  assert.equal(await settleUsage(baseEnv, freeUsage.usageId, freeUsage.requestId, receipt(freeUsage.requestId, '4')), true)
  assert.equal(enqueued.length, 1)
  // Sub-1-point paid usage does not create a charge or enqueue.
  const subOne = await insertPendingUsage('feishu:user-1', 1)
  assert.equal(await settleUsage(baseEnv, subOne.usageId, subOne.requestId, receipt(subOne.requestId, '0.999999999')), true)
  assert.equal(enqueued.length, 1)

  // 2. Duplicate message delivery: same-batch, sequential, and concurrent duplicates never double-deduct.
  const debitsBeforeDup = debits.length
  const dupA = makeQueueMessage(enqueued[0]!, 'dup-a')
  const dupB = makeQueueMessage(enqueued[0]!, 'dup-b')
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [dupA, dupB] }, baseEnv, providerFetch)
  assert.equal(debits.length, debitsBeforeDup + 1)
  assert.equal(dupA.acked, 1)
  assert.equal(dupB.acked, 1)
  assert.equal(dupA.retries.length, 0)
  assert.equal(dupB.retries.length, 0)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(paid1.usageId).first('status'), 'settled')

  // Sequential redelivery after settlement.
  const seqDup = makeQueueMessage(enqueued[0]!, 'dup-seq', 2)
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [seqDup] }, baseEnv, providerFetch)
  assert.equal(debits.length, debitsBeforeDup + 1)
  assert.equal(seqDup.acked, 1)
  assert.equal(seqDup.retries.length, 0)

  // Concurrent duplicate delivery while first consumer is mid-deduct.
  enqueued.length = 0
  const paidConcurrentDup = await settlePaid('feishu:user-1', '2')
  const cDup1 = makeQueueMessage(enqueued[0]!, 'cdup-1')
  const cDup2 = makeQueueMessage(enqueued[0]!, 'cdup-2')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  onDeduct = () => { entered.resolve(); return release.promise }
  const firstConsumer = handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [cDup1] }, baseEnv, providerFetch)
  try {
    await entered.promise
    await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [cDup2] }, baseEnv, providerFetch)
    assert.equal(cDup2.acked, 1)
    assert.equal(cDup2.retries.length, 0)
    assert.equal(debits.length, debitsBeforeDup + 2)
  } finally {
    release.resolve()
    onDeduct = undefined
    await firstConsumer
  }
  assert.equal(cDup1.acked, 1)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(paidConcurrentDup.usageId).first('status'), 'settled')

  // 3. Queue vs fallback Cron racing on the same charge (both directions): exactly 1 deduct.
  enqueued.length = 0
  const raceQueueFirst = await settlePaid('feishu:user-2', '2')
  const debitsBeforeRace = debits.length
  const raceEntered1 = Promise.withResolvers<void>()
  const raceRelease1 = Promise.withResolvers<void>()
  onDeduct = () => { raceEntered1.resolve(); return raceRelease1.promise }
  const rqMsg = makeQueueMessage(enqueued[0]!, 'race-q1')
  const queuePromise = handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [rqMsg] }, baseEnv, providerFetch)
  try {
    await raceEntered1.promise
    await maintainPayments(baseEnv, providerFetch)
    assert.equal(debits.length, debitsBeforeRace + 1)
  } finally {
    raceRelease1.resolve()
    onDeduct = undefined
    await queuePromise
  }
  assert.equal(rqMsg.acked, 1)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(raceQueueFirst.usageId).first('status'), 'settled')

  // Direction B: Cron claims first, Queue arrives concurrently.
  enqueued.length = 0
  const raceCronFirst = await settlePaid('feishu:user-2', '2')
  const raceEntered2 = Promise.withResolvers<void>()
  const raceRelease2 = Promise.withResolvers<void>()
  onDeduct = () => { raceEntered2.resolve(); return raceRelease2.promise }
  const rcMsg = makeQueueMessage(enqueued[0]!, 'race-c1')
  const cronPromise = maintainPayments(baseEnv, providerFetch)
  try {
    await raceEntered2.promise
    await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [rcMsg] }, baseEnv, providerFetch)
    assert.equal(rcMsg.acked, 1)
    assert.equal(rcMsg.retries.length, 0)
    assert.equal(debits.length, debitsBeforeRace + 2)
  } finally {
    raceRelease2.resolve()
    onDeduct = undefined
    await cronPromise
  }
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(raceCronFirst.usageId).first('status'), 'settled')

  // 4. Same user multiple charges strictly serialized (in-batch FIFO AND cross-consumer lock retry).
  enqueued.length = 0
  maxActiveByUser.set(103, 0)
  const serial1 = await settlePaid('feishu:user-3', '2')
  const serial2 = await settlePaid('feishu:user-3', '4')
  const serial3 = await settlePaid('feishu:user-3', '6')
  const observedPoints: number[] = []
  onDeduct = async req => {
    if (req.userId === 103) {
      observedPoints.push(req.amount)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  const serialMsgs = enqueued.map((body, idx) => makeQueueMessage(body, `serial-${idx}`))
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: serialMsgs }, baseEnv, providerFetch)
  onDeduct = undefined
  assert.deepEqual(observedPoints, [1, 2, 3])
  assert.equal(maxActiveByUser.get(103), 1)
  serialMsgs.forEach(m => { assert.equal(m.acked, 1); assert.equal(m.retries.length, 0) })
  for (const s of [serial1, serial2, serial3]) {
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(s.usageId).first('status'), 'settled')
  }

  // Cross-consumer same-user in-flight lock: second consumer retries instead of dropping or racing.
  enqueued.length = 0
  maxActiveByUser.set(103, 0)
  const lock1 = await settlePaid('feishu:user-3', '2')
  const lock2 = await settlePaid('feishu:user-3', '4')
  const lock3 = await settlePaid('feishu:user-3', '6')
  const [lockBody1, lockBody2, lockBody3] = enqueued
  const lockEntered = Promise.withResolvers<void>()
  const lockRelease = Promise.withResolvers<void>()
  onDeduct = () => { lockEntered.resolve(); return lockRelease.promise }
  const mLock1 = makeQueueMessage(lockBody1!, 'lock-1')
  const mLock2 = makeQueueMessage(lockBody2!, 'lock-2', 1)
  const mLock3 = makeQueueMessage(lockBody3!, 'lock-3', 2)
  const lockConsumer1 = handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [mLock1] }, baseEnv, providerFetch)
  try {
    await lockEntered.promise
    await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [mLock2, mLock3] }, baseEnv, providerFetch)
    assert.equal(mLock2.acked, 0)
    assert.deepEqual(mLock2.retries, [5])
    assert.equal(mLock3.acked, 0)
    assert.deepEqual(mLock3.retries, [10])
    assert.equal(maxActiveByUser.get(103), 1)
  } finally {
    lockRelease.resolve()
    onDeduct = undefined
    await lockConsumer1
  }
  assert.equal(mLock1.acked, 1)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(lock1.usageId).first('status'), 'settled')
  // Retry succeeds once lock1 finished.
  const mLock2Retry = makeQueueMessage(lockBody2!, 'lock-2', 2)
  const mLock3Retry = makeQueueMessage(lockBody3!, 'lock-3', 3)
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [mLock2Retry, mLock3Retry] }, baseEnv, providerFetch)
  assert.equal(mLock2Retry.acked, 1)
  assert.equal(mLock3Retry.acked, 1)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(lock2.usageId).first('status'), 'settled')
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(lock3.usageId).first('status'), 'settled')

  // 5. Concurrency limit enforcement:
  //    5a) Custom low cap (2) in a single consumer batch.
  enqueued.length = 0
  for (let i = 1; i <= 6; i++) await settlePaid(`feishu:user-${i}`, '2')
  maxActiveTotal = 0
  onDeduct = async () => { await new Promise(resolve => setTimeout(resolve, 25)) }
  const cap2Msgs = enqueued.map((body, idx) => makeQueueMessage(body, `cap2-${idx}`))
  await handlePaymentDispatchQueue(
    { queue: 'storyflow-payment-dispatch', messages: cap2Msgs },
    { ...baseEnv, PAYMENT_DISPATCH_CONCURRENCY: '2' },
    providerFetch,
  )
  onDeduct = undefined
  assert.equal(maxActiveTotal, 2)
  cap2Msgs.forEach(m => assert.equal(m.acked, 1))

  //    5b) Custom global cap (6) across 3 concurrent consumers (3 x 4 = 12 distinct users):
  //        exact 6 run concurrently; excess 6 are deferred with retry and then settle cleanly.
  for (let i = 7; i <= 40; i++) {
    await seedUser(`feishu:user-${i}`, 100 + i, `User ${i}`)
    balances.set(100 + i, 100)
  }
  enqueued.length = 0
  for (let i = 1; i <= 12; i++) await settlePaid(`feishu:user-${i}`, '2')
  const cap6AllMsgs = enqueued.map((body, idx) => makeQueueMessage(body, `cap6-${idx}`))
  const cap6Full = Promise.withResolvers<void>()
  const cap6Release = Promise.withResolvers<void>()
  let cap6Entered = 0
  maxActiveTotal = 0
  onDeduct = () => {
    cap6Entered++
    if (cap6Entered === 6) cap6Full.resolve()
    return cap6Release.promise
  }
  const cap6Env: Env = { ...baseEnv, PAYMENT_DISPATCH_CONCURRENCY: '6' }
  // Start 2 consumers first (8 messages -> 6 claim, 2 defer) and a 3rd consumer (4 messages -> all 4 defer).
  const cap6Consumers = [
    handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: cap6AllMsgs.slice(0, 4) }, cap6Env, providerFetch),
    handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: cap6AllMsgs.slice(4, 8) }, cap6Env, providerFetch),
    handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: cap6AllMsgs.slice(8, 12) }, cap6Env, providerFetch),
  ]
  try {
    await cap6Full.promise
    // Give the remaining 6 deferred claims a moment to inspect and queue retries while 6 are held in flight.
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(maxActiveTotal, 6)
    assert.equal(cap6Entered, 6)
  } finally {
    cap6Release.resolve()
    onDeduct = undefined
    await Promise.all(cap6Consumers)
  }
  const cap6Deferred = cap6AllMsgs.filter(m => m.retries.length > 0)
  assert.equal(cap6AllMsgs.filter(m => m.acked === 1).length, 6)
  assert.equal(cap6Deferred.length, 6)
  // Re-deliver the 6 queued messages once slots are free.
  const cap6RetryMsgs = cap6Deferred.map((m, idx) => makeQueueMessage(m.body, `cap6-retry-${idx}`, 2))
  await Promise.all([
    handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: cap6RetryMsgs.slice(0, 4) }, cap6Env, providerFetch),
    handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: cap6RetryMsgs.slice(4, 6) }, cap6Env, providerFetch),
  ])
  cap6RetryMsgs.forEach(m => { assert.equal(m.acked, 1); assert.equal(m.retries.length, 0) })

  //    5c) Default global cap (unset -> 32) across 10 concurrent consumers (10 x 4 = 40 distinct users)
  //        PLUS fallback Cron overlapping at full 32 capacity: maxActiveTotal stays strictly === 32,
  //        excess 8 queue via retry, Cron adds 0 extra debits, then the 8 queued charges settle cleanly.
  enqueued.length = 0
  const cap32Usages: string[] = []
  for (let i = 1; i <= 40; i++) {
    const settled = await settlePaid(`feishu:user-${i}`, '2')
    cap32Usages.push(settled.usageId)
  }
  const cap32AllMsgs = enqueued.map((body, idx) => makeQueueMessage(body, `cap32-${idx}`))
  const cap32Full = Promise.withResolvers<void>()
  const cap32Release = Promise.withResolvers<void>()
  let cap32Entered = 0
  maxActiveTotal = 0
  onDeduct = () => {
    cap32Entered++
    if (cap32Entered === 32) cap32Full.resolve()
    return cap32Release.promise
  }
  // Launch 8 consumers first to saturate all 32 slots, then 2 extra consumers + fallback Cron while saturated.
  const first8Consumers = Array.from({ length: 8 }, (_, idx) =>
    handlePaymentDispatchQueue(
      { queue: 'storyflow-payment-dispatch', messages: cap32AllMsgs.slice(idx * 4, (idx + 1) * 4) },
      baseEnv,
      providerFetch,
    ))
  try {
    await cap32Full.promise
    assert.equal(maxActiveTotal, 32)
    // Excess 2 consumers (8 charges) + fallback Cron MUST NOT exceed 32 concurrent Jumeng calls!
    const extra2Consumers = [
      handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: cap32AllMsgs.slice(32, 36) }, baseEnv, providerFetch),
      handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: cap32AllMsgs.slice(36, 40) }, baseEnv, providerFetch),
    ]
    await Promise.all([...extra2Consumers, maintainPayments(baseEnv, providerFetch)])
    assert.equal(maxActiveTotal, 32)
    assert.equal(cap32Entered, 32)
    for (const excess of cap32AllMsgs.slice(32, 40)) {
      assert.equal(excess.acked, 0)
      assert.deepEqual(excess.retries, [5])
    }
  } finally {
    cap32Release.resolve()
    onDeduct = undefined
    await Promise.all(first8Consumers)
  }
  for (const first32 of cap32AllMsgs.slice(0, 32)) {
    assert.equal(first32.acked, 1)
  }
  // Re-deliver the 8 queued messages -> all 40 charges settled.
  const cap32RetryMsgs = cap32AllMsgs.slice(32, 40).map((m, idx) => makeQueueMessage(m.body, `cap32-retry-${idx}`, 2))
  await Promise.all([
    handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: cap32RetryMsgs.slice(0, 4) }, baseEnv, providerFetch),
    handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: cap32RetryMsgs.slice(4, 8) }, baseEnv, providerFetch),
  ])
  cap32RetryMsgs.forEach(m => { assert.equal(m.acked, 1); assert.equal(m.retries.length, 0) })
  for (const usageId of cap32Usages) {
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(usageId).first('status'), 'settled')
  }

  //    5d) Combined Queue + Cron cap with low config (PAYMENT_DISPATCH_CONCURRENCY=2):
  //        fallback Cron yields when 2 Queue payments are in flight, then collects remaining charges at maxActiveTotal=2.
  enqueued.length = 0
  const capEnv: Env = { ...baseEnv, PAYMENT_DISPATCH_CONCURRENCY: '2' }
  await settlePaid('feishu:user-1', '2', capEnv)
  await settlePaid('feishu:user-2', '2', capEnv)
  const cronRem1 = await settlePaid('feishu:user-3', '2', capEnv)
  const cronRem2 = await settlePaid('feishu:user-4', '2', capEnv)
  const cronRem3 = await settlePaid('feishu:user-5', '2', capEnv)
  const twoInFlight = Promise.withResolvers<void>()
  const releaseTwo = Promise.withResolvers<void>()
  let enteredCount = 0
  maxActiveTotal = 0
  onDeduct = () => {
    enteredCount++
    if (enteredCount === 2) twoInFlight.resolve()
    return releaseTwo.promise
  }
  const q2Msgs = enqueued.slice(0, 2).map((body, idx) => makeQueueMessage(body, `q2-${idx}`))
  const q2Promise = handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: q2Msgs }, capEnv, providerFetch)
  const debitsAtFull = debits.length + 2
  try {
    await twoInFlight.promise
    await maintainPayments(capEnv, providerFetch)
    assert.equal(debits.length, debitsAtFull) // Cron launched 0 extra concurrent debits while Queue saturated cap=2!
    assert.equal(maxActiveTotal, 2)
  } finally {
    releaseTwo.resolve()
    onDeduct = undefined
    await q2Promise
  }
  maxActiveTotal = 0
  onDeduct = async () => { await new Promise(resolve => setTimeout(resolve, 20)) }
  await maintainPayments(capEnv, providerFetch)
  onDeduct = undefined
  assert.equal(maxActiveTotal, 2)
  for (const rem of [cronRem1, cronRem2, cronRem3]) {
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(rem.usageId).first('status'), 'settled')
  }

  //    5e) Queue saturates the default 32-debit global cap FIRST -> synchronous admitBilling debt collection
  //        on a 33rd account MUST NOT exceed 32 concurrent Jumeng debits; it leaves the debt intact and returns
  //        wallet_payment_collecting, then collects & admits cleanly once a slot opens (persisting sending before deduct).
  enqueued.length = 0
  for (let i = 1; i <= 40; i++) balances.set(100 + i, 100)
  const qFirstSettled = await Promise.all(
    Array.from({ length: 32 }, (_, idx) => settlePaid(`feishu:user-${idx + 1}`, '2')),
  )
  const qFirstUsages = qFirstSettled.map(s => s.usageId)
  const qFirstMsgs = enqueued.map((body, idx) => makeQueueMessage(body, `qfirst-${idx}`))
  const user33Debt = await seedDebt('feishu:user-33', 2)
  const qFirstFull = Promise.withResolvers<void>()
  const qFirstRelease = Promise.withResolvers<void>()
  let qFirstEntered = 0
  maxActiveTotal = 0
  onDeduct = () => {
    qFirstEntered++
    if (qFirstEntered === 32) qFirstFull.resolve()
    return qFirstRelease.promise
  }
  const qFirstConsumers = Array.from({ length: 8 }, (_, idx) =>
    handlePaymentDispatchQueue(
      { queue: 'storyflow-payment-dispatch', messages: qFirstMsgs.slice(idx * 4, (idx + 1) * 4) },
      baseEnv,
      providerFetch,
    ))
  try {
    await qFirstFull.promise
    assert.equal(maxActiveTotal, 32)
    const debitsAtCap32 = debits.length
    await maintainPayments(baseEnv, providerFetch)
    await maintainDebts(baseEnv, 0, providerFetch)
    assert.equal(maxActiveTotal, 32)
    assert.equal(debits.length, debitsAtCap32)

    const blockedDebtAdmit = await admitBilling(baseEnv, { subject: 'feishu:user-33', model: 'gpt-5.6-sol' }, providerFetch)
    assert.deepEqual(blockedDebtAdmit, { code: 'wallet_payment_collecting' })
    assert.equal(maxActiveTotal, 32)
    assert.equal(debits.length, debitsAtCap32)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(user33Debt.usageId).first('status'), 'debt')
    assert.equal(await db.prepare('SELECT paid_points FROM billing_charges WHERE usage_id = ?').bind(user33Debt.usageId).first('paid_points'), 0)
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_payments WHERE usage_id = ?').bind(user33Debt.usageId).first<number>('n'), 0)
  } finally {
    qFirstRelease.resolve()
    onDeduct = undefined
    await Promise.all(qFirstConsumers)
  }
  qFirstMsgs.forEach(m => { assert.equal(m.acked, 1); assert.equal(m.retries.length, 0) })
  for (const usageId of qFirstUsages) {
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(usageId).first('status'), 'settled')
  }
  // Once queue slots are free, synchronous debt collection persists 'sending' before calling deduct, clears debt, and admits.
  let observedDebtSendingBeforeDeduct = false
  const debitsBeforeUser33Recover = debits.length
  onDeduct = async req => {
    if (req.userId === 133) {
      const row = await db.prepare('SELECT status, kind FROM billing_payments WHERE request_id = ?')
        .bind(req.requestId).first<{ status: string; kind: string }>()
      observedDebtSendingBeforeDeduct = row?.status === 'sending' && row?.kind === 'debt_collection'
    }
  }
  const recoveredUser33Admit = await admitBilling(baseEnv, { subject: 'feishu:user-33', model: 'gpt-5.6-sol' }, providerFetch)
  onDeduct = undefined
  assert('id' in recoveredUser33Admit, JSON.stringify(recoveredUser33Admit))
  assert.equal(observedDebtSendingBeforeDeduct, true)
  assert.equal(debits.length, debitsBeforeUser33Recover + 1)
  assert.equal(balances.get(133), 98)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(user33Debt.usageId).first('status'), 'settled')
  assert.equal(await db.prepare('SELECT paid_points FROM billing_charges WHERE usage_id = ?').bind(user33Debt.usageId).first('paid_points'), 2)

  //    5f) Synchronous admitBilling debt collection claims FIRST -> Queue, fallback Cron, and other
  //        synchronous debt collections share the same global concurrency cap AND per-account serialization.
  //        Verify both default cap (32) and custom low cap (PAYMENT_DISPATCH_CONCURRENCY=2).
  enqueued.length = 0
  const debtFirst33 = await seedDebt('feishu:user-33', 2)
  const debtFirst34 = await seedDebt('feishu:user-34', 2)
  const user33SameAccountPending = await settlePaid('feishu:user-33', '2')
  const user33PendingMsg = makeQueueMessage(enqueued.pop()!, 'debt-first-u33-pending')
  const debtFirstSettled = await Promise.all(
    Array.from({ length: 32 }, (_, idx) => settlePaid(`feishu:user-${idx + 1}`, '2')),
  )
  const debtFirstQueueUsages = debtFirstSettled.map(s => s.usageId)
  const debtFirstQueueMsgs = enqueued.map((body, idx) => makeQueueMessage(body, `debt-first-q-${idx}`))
  const debtFirstSlotClaimed = Promise.withResolvers<void>()
  const debtFirstFull32 = Promise.withResolvers<void>()
  const debtFirstRelease = Promise.withResolvers<void>()
  let debtFirstEntered = 0
  maxActiveTotal = 0
  maxActiveByUser.set(133, 0)
  onDeduct = req => {
    debtFirstEntered++
    if (req.userId === 133) debtFirstSlotClaimed.resolve()
    if (debtFirstEntered === 32) debtFirstFull32.resolve()
    return debtFirstRelease.promise
  }
  const user33DebtAdmitPromise = admitBilling(baseEnv, { subject: 'feishu:user-33', model: 'gpt-5.6-sol' }, providerFetch)
  let debtFirstQueueConsumers: Promise<void>[] = []
  try {
    await debtFirstSlotClaimed.promise
    assert.equal(activeTotal, 1)
    // Same-account queue message while user-33's debt_collection is sending MUST serialize via billing_one_payment_in_flight.
    await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [user33PendingMsg] }, baseEnv, providerFetch)
    assert.equal(user33PendingMsg.acked, 0)
    assert.deepEqual(user33PendingMsg.retries, [5])
    assert.equal(maxActiveByUser.get(133), 1)

    // Launch 8 consumers for 32 other accounts: only 31 slots remain (1 debt + 31 queue = 32); 1 queue message must defer.
    debtFirstQueueConsumers = Array.from({ length: 8 }, (_, idx) =>
      handlePaymentDispatchQueue(
        { queue: 'storyflow-payment-dispatch', messages: debtFirstQueueMsgs.slice(idx * 4, (idx + 1) * 4) },
        baseEnv,
        providerFetch,
      ))
    await debtFirstFull32.promise
    for (let attempt = 0; attempt < 200; attempt++) {
      if (debtFirstQueueMsgs.some(m => m.retries.length > 0)) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(debtFirstQueueMsgs.filter(m => m.retries.length > 0).length, 1)
    assert.equal(maxActiveTotal, 32)

    const debitsAtDebtFirstFull = debits.length
    // Another account's synchronous debt collection AND fallback Cron MUST NOT exceed 32 while 1 debt + 31 queue are in flight.
    const blockedUser34Admit = await admitBilling(baseEnv, { subject: 'feishu:user-34', model: 'gpt-5.6-sol' }, providerFetch)
    assert.deepEqual(blockedUser34Admit, { code: 'wallet_payment_collecting' })
    await maintainPayments(baseEnv, providerFetch)
    assert.equal(maxActiveTotal, 32)
    assert.equal(debits.length, debitsAtDebtFirstFull)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(debtFirst34.usageId).first('status'), 'debt')
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_payments WHERE usage_id = ?').bind(debtFirst34.usageId).first<number>('n'), 0)
  } finally {
    debtFirstRelease.resolve()
    onDeduct = undefined
    await Promise.all([user33DebtAdmitPromise, ...debtFirstQueueConsumers])
  }
  const user33DebtAdmitResult = await user33DebtAdmitPromise
  assert('id' in user33DebtAdmitResult, JSON.stringify(user33DebtAdmitResult))
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(debtFirst33.usageId).first('status'), 'settled')
  assert.equal(maxActiveByUser.get(133), 1)
  const debtFirstDeferred = debtFirstQueueMsgs.filter(m => m.retries.length > 0)
  assert.equal(debtFirstQueueMsgs.filter(m => m.acked === 1).length, 31)
  assert.equal(debtFirstDeferred.length, 1)
  assert.deepEqual(debtFirstDeferred[0]!.retries, [5])

  // Re-deliver the 1 deferred queue message + user-33's serialized pending message, and retry user-34's debt collection.
  const debtFirstRetryMsgs = [
    makeQueueMessage(debtFirstDeferred[0]!.body, 'debt-first-q-retry', 2),
    makeQueueMessage(user33PendingMsg.body, 'debt-first-u33-retry', 2),
  ]
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: debtFirstRetryMsgs }, baseEnv, providerFetch)
  debtFirstRetryMsgs.forEach(m => { assert.equal(m.acked, 1); assert.equal(m.retries.length, 0) })
  for (const usageId of [...debtFirstQueueUsages, user33SameAccountPending.usageId]) {
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(usageId).first('status'), 'settled')
  }
  const recoveredUser34Admit = await admitBilling(baseEnv, { subject: 'feishu:user-34', model: 'gpt-5.6-sol' }, providerFetch)
  assert('id' in recoveredUser34Admit, JSON.stringify(recoveredUser34Admit))
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(debtFirst34.usageId).first('status'), 'settled')

  //    5f-2) Custom low cap (PAYMENT_DISPATCH_CONCURRENCY=2) saturated solely by synchronous debt collections:
  //          queue dispatch, another debt collection, and fallback cron all respect the configured cap of 2.
  enqueued.length = 0
  const lowCapEnv: Env = { ...baseEnv, PAYMENT_DISPATCH_CONCURRENCY: '2' }
  const lowDebt35 = await seedDebt('feishu:user-35', 2)
  const lowDebt36 = await seedDebt('feishu:user-36', 2)
  const lowDebt38 = await seedDebt('feishu:user-38', 2)
  const lowPending37 = await settlePaid('feishu:user-37', '2', lowCapEnv)
  const lowPending37Msg = makeQueueMessage(enqueued[0]!, 'low-cap-u37')
  const lowTwoEntered = Promise.withResolvers<void>()
  const lowTwoRelease = Promise.withResolvers<void>()
  let lowEntered = 0
  maxActiveTotal = 0
  onDeduct = () => {
    lowEntered++
    if (lowEntered === 2) lowTwoEntered.resolve()
    return lowTwoRelease.promise
  }
  const lowAdmit35 = admitBilling(lowCapEnv, { subject: 'feishu:user-35', model: 'gpt-5.6-sol' }, providerFetch)
  const lowAdmit36 = admitBilling(lowCapEnv, { subject: 'feishu:user-36', model: 'gpt-5.6-sol' }, providerFetch)
  try {
    await lowTwoEntered.promise
    assert.equal(maxActiveTotal, 2)
    const debitsAtLowCap = debits.length
    await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [lowPending37Msg] }, lowCapEnv, providerFetch)
    assert.equal(lowPending37Msg.acked, 0)
    assert.deepEqual(lowPending37Msg.retries, [5])
    const blockedLow38 = await admitBilling(lowCapEnv, { subject: 'feishu:user-38', model: 'gpt-5.6-sol' }, providerFetch)
    assert.deepEqual(blockedLow38, { code: 'wallet_payment_collecting' })
    await maintainPayments(lowCapEnv, providerFetch)
    assert.equal(maxActiveTotal, 2)
    assert.equal(debits.length, debitsAtLowCap)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(lowDebt38.usageId).first('status'), 'debt')
  } finally {
    lowTwoRelease.resolve()
    onDeduct = undefined
    await Promise.all([lowAdmit35, lowAdmit36])
  }
  assert('id' in await lowAdmit35)
  assert('id' in await lowAdmit36)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(lowDebt35.usageId).first('status'), 'settled')
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(lowDebt36.usageId).first('status'), 'settled')
  const lowPending37Retry = makeQueueMessage(lowPending37Msg.body, 'low-cap-u37-retry', 2)
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [lowPending37Retry] }, lowCapEnv, providerFetch)
  assert.equal(lowPending37Retry.acked, 1)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(lowPending37.usageId).first('status'), 'settled')
  assert('id' in await admitBilling(lowCapEnv, { subject: 'feishu:user-38', model: 'gpt-5.6-sol' }, providerFetch))
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(lowDebt38.usageId).first('status'), 'settled')

  //    5g) Unknown outcome on synchronous debt collection is never auto-replayed by subsequent admitBilling or Cron.
  const unknownDebt39 = await seedDebt('feishu:user-39', 2)
  const debitsBeforeDebtUnk = debits.length
  failNextDeduct = true
  const admitAfterDebtUnk = await admitBilling(baseEnv, { subject: 'feishu:user-39', model: 'gpt-5.6-sol' }, providerFetch)
  assert('id' in admitAfterDebtUnk, JSON.stringify(admitAfterDebtUnk))
  assert.equal(debits.length, debitsBeforeDebtUnk + 1)
  assert.equal(await db.prepare('SELECT status FROM billing_payments WHERE usage_id = ?').bind(unknownDebt39.usageId).first('status'), 'unknown')
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(unknownDebt39.usageId).first('status'), 'debt')
  assert('id' in await admitBilling(baseEnv, { subject: 'feishu:user-39', model: 'gpt-5.6-sol' }, providerFetch))
  await maintainPayments(baseEnv, providerFetch)
  assert.equal(debits.length, debitsBeforeDebtUnk + 1)

  //    5h) Slow D1 retries on synchronous debt collection refresh started_at and active-window cutoff on each
  //        attempt while keeping requestId stable. After 3 x 29s retries + 29s 4th attempt, advancing past 120s
  //        from the FIRST attempt MUST keep the claim active in the 32-debit cap and protected from Cron sweep.
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM billing_payments WHERE status = 'sending'").first<number>('n'), 0)
  const realDateNow = Date.now
  const realConsoleWarn = console.warn
  try {
    let fakeNow = realDateNow() - 15 * 60 * 1000
    Date.now = () => fakeNow
    const slowRetryT0 = fakeNow
    enqueued.length = 0
    for (let i = 1; i <= 40; i++) balances.set(100 + i, 100)
    const slowRetryDebt = await seedDebt('feishu:user-33', 2)
    const slowRetryQueueSettled = await Promise.all(
      Array.from({ length: 32 }, (_, idx) => settlePaid(`feishu:user-${idx + 1}`, '2')),
    )
    const slowRetryQueueMsgs = enqueued.map((body, idx) => makeQueueMessage(body, `slow-retry-q-${idx}`))
    const slowClaimObserved: Array<{ requestId: string; startedAt: number; cutoff: number }> = []
    let slowClaimAttempts = 0
    const slowRetryEnv: Env = {
      ...baseEnv,
      ACCESS_DB: wrapD1(db, async (sql, _kind, proceed, params) => {
        if (sql.includes('INSERT INTO billing_payments') && sql.includes('c.status = ?')) {
          slowClaimAttempts++
          slowClaimObserved.push({
            requestId: String(params[0]),
            startedAt: Number(params[2]),
            cutoff: Number(params[6]),
          })
          fakeNow += 29_000
          if (slowClaimAttempts < 4) throw new Error('Network connection lost.')
        }
        return proceed()
      }),
    }
    const slowDebtEntered = Promise.withResolvers<void>()
    const slowCap32Full = Promise.withResolvers<void>()
    const slowCap32Release = Promise.withResolvers<void>()
    let slowEntered = 0
    maxActiveTotal = 0
    onDeduct = req => {
      slowEntered++
      if (req.userId === 133) slowDebtEntered.resolve()
      if (slowEntered === 32) slowCap32Full.resolve()
      return slowCap32Release.promise
    }
    const slowDebtPromise = admitBilling(slowRetryEnv, { subject: 'feishu:user-33', model: 'gpt-5.6-sol' }, providerFetch)
    let slowQueueConsumers: Promise<void>[] = []
    try {
      await slowDebtEntered.promise
      assert.equal(slowClaimAttempts, 4)
      assert.equal(new Set(slowClaimObserved.map(o => o.requestId)).size, 1)
      for (let i = 0; i < slowClaimObserved.length; i++) {
        assert.equal(slowClaimObserved[i]!.cutoff, slowClaimObserved[i]!.startedAt - 120_000)
        if (i > 0) assert(slowClaimObserved[i]!.startedAt > slowClaimObserved[i - 1]!.startedAt)
      }
      // Advance past 120s since the FIRST attempt; the refreshed 4th-attempt started_at is only ~33.5s old.
      fakeNow = slowRetryT0 + 120_500
      slowQueueConsumers = Array.from({ length: 8 }, (_, idx) =>
        handlePaymentDispatchQueue(
          { queue: 'storyflow-payment-dispatch', messages: slowRetryQueueMsgs.slice(idx * 4, (idx + 1) * 4) },
          baseEnv,
          providerFetch,
        ))
      await slowCap32Full.promise
      for (let attempt = 0; attempt < 200; attempt++) {
        if (slowRetryQueueMsgs.some(m => m.retries.length > 0)) break
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      await maintainPayments(baseEnv, providerFetch)
      assert.equal(maxActiveTotal, 32)
      assert.equal(slowRetryQueueMsgs.filter(m => m.retries.length > 0).length, 1)
      assert.equal(
        await db.prepare('SELECT status FROM billing_payments WHERE usage_id = ?').bind(slowRetryDebt.usageId).first('status'),
        'sending',
      )
    } finally {
      slowCap32Release.resolve()
      onDeduct = undefined
      await Promise.all([slowDebtPromise, ...slowQueueConsumers])
    }
    assert('id' in await slowDebtPromise)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(slowRetryDebt.usageId).first('status'), 'settled')
    assert.equal(await db.prepare('SELECT status FROM billing_payments WHERE usage_id = ?').bind(slowRetryDebt.usageId).first('status'), 'confirmed')
    const slowDeferred = slowRetryQueueMsgs.filter(m => m.retries.length > 0)
    assert.equal(slowRetryQueueMsgs.filter(m => m.acked === 1).length, 31)
    assert.equal(slowDeferred.length, 1)
    const slowRetryMsg = makeQueueMessage(slowDeferred[0]!.body, 'slow-retry-q-redeliver', 2)
    await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [slowRetryMsg] }, baseEnv, providerFetch)
    assert.equal(slowRetryMsg.acked, 1)
    for (const s of slowRetryQueueSettled) {
      assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(s.usageId).first('status'), 'settled')
    }

    //    5i) Same-account slow retry interleaved with Cron (cap = 1): refreshed started_at keeps billing_one_payment_in_flight
    //        intact past 120s from the first attempt so Cron cannot sweep it to unknown or allow a second concurrent debit.
    fakeNow = realDateNow() - 10 * 60 * 1000
    enqueued.length = 0
    balances.set(135, 100)
    const sameUserSlowDebt = await seedDebt('feishu:user-35', 2)
    const sameUserPending = await settlePaid('feishu:user-35', '2')
    const sameUserPendingMsg = makeQueueMessage(enqueued[0]!, 'slow-same-user-pending')
    let sameUserClaimAttempts = 0
    const sameUserCap1Env: Env = { ...baseEnv, PAYMENT_DISPATCH_CONCURRENCY: '1' }
    const sameUserSlowEnv: Env = {
      ...sameUserCap1Env,
      ACCESS_DB: wrapD1(db, async (sql, _kind, proceed) => {
        if (sql.includes('INSERT INTO billing_payments') && sql.includes('c.status = ?')) {
          sameUserClaimAttempts++
          fakeNow += 29_000
          if (sameUserClaimAttempts < 4) throw new Error('Network connection lost.')
        }
        return proceed()
      }),
    }
    const sameUserEntered = Promise.withResolvers<void>()
    const sameUserRelease = Promise.withResolvers<void>()
    maxActiveTotal = 0
    maxActiveByUser.set(135, 0)
    onDeduct = () => {
      sameUserEntered.resolve()
      return sameUserRelease.promise
    }
    const sameUserDebtPromise = admitBilling(sameUserSlowEnv, { subject: 'feishu:user-35', model: 'gpt-5.6-sol' }, providerFetch)
    try {
      await sameUserEntered.promise
      assert.equal(sameUserClaimAttempts, 4)
      // Advance 4.1s so total elapsed since first attempt is 120.1s > 120s, then interleave Cron and same-user Queue.
      fakeNow += 4_100
      await maintainPayments(sameUserCap1Env, providerFetch)
      await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [sameUserPendingMsg] }, sameUserCap1Env, providerFetch)
      assert.equal(maxActiveTotal, 1)
      assert.equal(maxActiveByUser.get(135), 1)
      assert.equal(sameUserPendingMsg.acked, 0)
      assert.deepEqual(sameUserPendingMsg.retries, [5])
      assert.equal(
        await db.prepare('SELECT status FROM billing_payments WHERE usage_id = ?').bind(sameUserSlowDebt.usageId).first('status'),
        'sending',
      )
    } finally {
      sameUserRelease.resolve()
      onDeduct = undefined
      await sameUserDebtPromise
    }
    assert('id' in await sameUserDebtPromise)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(sameUserSlowDebt.usageId).first('status'), 'settled')
    assert.equal(await db.prepare('SELECT paid_points FROM billing_charges WHERE usage_id = ?').bind(sameUserSlowDebt.usageId).first('paid_points'), 2)
    assert.equal(await db.prepare('SELECT status FROM billing_payments WHERE usage_id = ?').bind(sameUserSlowDebt.usageId).first('status'), 'confirmed')
    // Second same-account charge now collects cleanly in order.
    const sameUserPendingRetry = makeQueueMessage(sameUserPendingMsg.body, 'slow-same-user-pending-retry', 2)
    await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [sameUserPendingRetry] }, sameUserCap1Env, providerFetch)
    assert.equal(sameUserPendingRetry.acked, 1)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(sameUserPending.usageId).first('status'), 'settled')
    assert.equal(balances.get(135), 97)

    //    5j) Single claim taking so long that remaining confirmation window cannot cover full 10s WALLET_TIMEOUT_MS:
    //        safely abort before calling pointDeduct and delete the unissued claim only while it is still 'sending'.
    //        A claim Cron already swept to 'unknown' stays for evidence-based reconciliation. Partial debt and
    //        pending status are preserved either way.
    const windowExhaustedLogs: Array<Record<string, unknown>> = []
    console.warn = (...args: unknown[]) => {
      const [first] = args
      if (first && typeof first === 'object' && (first as { error?: unknown }).error === 'wallet_payment_claim_window_exhausted') {
        windowExhaustedLogs.push(first as Record<string, unknown>)
      }
      realConsoleWarn(...args)
    }
    fakeNow = realDateNow() - 8 * 60 * 1000
    balances.set(136, 100)
    const partialDebt = await seedDebt('feishu:user-36', 5, 2) // 2/5 paid, 3 points remaining
    const debitsBeforeWindowGuard = debits.length
    const metricsBeforeWindowGuard = recordedMetrics.length

    // 5j-1a: 110s single INSERT stall -> exactly 10s remaining (not strictly > 10s) -> release unissued claim, 0 pointDeduct.
    const stall110Env: Env = {
      ...baseEnv,
      ACCESS_DB: wrapD1(db, async (sql, _kind, proceed) => {
        const res = await proceed()
        if (sql.includes('INSERT INTO billing_payments') && sql.includes('c.status = ?')) {
          fakeNow += 110_000
        }
        return res
      }),
    }
    assert.deepEqual(
      await admitBilling(stall110Env, { subject: 'feishu:user-36', model: 'gpt-5.6-sol' }, providerFetch),
      { code: 'wallet_payment_collecting' },
    )
    assert.equal(debits.length, debitsBeforeWindowGuard)
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_payments WHERE usage_id = ?').bind(partialDebt.usageId).first<number>('n'), 0)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(partialDebt.usageId).first('status'), 'debt')
    assert.equal(await db.prepare('SELECT paid_points FROM billing_charges WHERE usage_id = ?').bind(partialDebt.usageId).first('paid_points'), 2)
    assert(
      recordedMetrics.slice(metricsBeforeWindowGuard).some(p =>
        p.blobs?.[0] === 'billing_payment'
        && p.blobs?.[2] === 'error'
        && p.blobs?.[7] === 'wallet_payment_claim_window_exhausted'
        && p.blobs?.[9] === 'admit'),
      'Expected claim window exhausted metric',
    )
    assert.equal(windowExhaustedLogs.at(-1)?.released, true)
    assert.equal(windowExhaustedLogs.at(-1)?.point_deduct_sent, false)

    // 5j-1b: 125s single INSERT stall + Cron sweeps the unissued row to unknown before INSERT returns.
    //        The worker must not delete an 'unknown' row: it stays (same id and request_id) for reconciliation,
    //        isolates only its own charge, and 0 pointDeduct is sent.
    const sweptClaim: { requestId?: string } = {}
    const stall125CronEnv: Env = {
      ...baseEnv,
      ACCESS_DB: wrapD1(db, async (sql, _kind, proceed, params) => {
        const res = await proceed()
        if (sql.includes('INSERT INTO billing_payments') && sql.includes('c.status = ?')) {
          sweptClaim.requestId = String(params[0])
          fakeNow += 125_000
          await maintainPayments(baseEnv, providerFetch)
        }
        return res
      }),
    }
    const sweptAdmit = await admitBilling(stall125CronEnv, { subject: 'feishu:user-36', model: 'gpt-5.6-sol' }, providerFetch)
    // The isolated charge no longer blocks admission, exactly like any other unknown attempt.
    assert('id' in sweptAdmit, JSON.stringify(sweptAdmit))
    assert.equal(debits.length, debitsBeforeWindowGuard)
    const sweptRow = await db.prepare('SELECT id, request_id, status FROM billing_payments WHERE usage_id = ?')
      .bind(partialDebt.usageId).all<{ id: number; request_id: string; status: string }>()
    assert.equal(sweptRow.results.length, 1)
    assert.equal(sweptRow.results[0]!.request_id, sweptClaim.requestId)
    assert.equal(sweptRow.results[0]!.status, 'unknown')
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(partialDebt.usageId).first('status'), 'debt')
    assert.equal(await db.prepare('SELECT paid_points FROM billing_charges WHERE usage_id = ?').bind(partialDebt.usageId).first('paid_points'), 2)
    assert.deepEqual(
      [windowExhaustedLogs.at(-1)?.request_id, windowExhaustedLogs.at(-1)?.released, windowExhaustedLogs.at(-1)?.payment_status, windowExhaustedLogs.at(-1)?.point_deduct_sent],
      [sweptClaim.requestId, false, 'unknown', false],
    )
    // Neither admission, Cron nor the unique unresolved-charge index lets the charge be claimed again meanwhile.
    assert('id' in await admitBilling(baseEnv, { subject: 'feishu:user-36', model: 'gpt-5.6-sol' }, providerFetch))
    await maintainPayments(baseEnv, providerFetch)
    assert.equal(debits.length, debitsBeforeWindowGuard)

    // Operator reconciles with the logged evidence (no pointDeduct sent) using the documented id + request_id update.
    const sweptReconciled = await db.prepare(`UPDATE billing_payments SET status = 'not_applied', finished_at = ?,
      reconciliation_note = 'test: claim window exhausted, pointDeduct never sent'
      WHERE id = ? AND request_id = ? AND status = 'unknown' RETURNING id`)
      .bind(fakeNow, sweptRow.results[0]!.id, sweptRow.results[0]!.request_id).all()
    assert.equal(sweptReconciled.results.length, 1)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(partialDebt.usageId).first('status'), 'debt')

    // Synchronous collection then deducts ONLY the remaining 3 points and admits cleanly.
    const recoveredPartialAdmit = await admitBilling(baseEnv, { subject: 'feishu:user-36', model: 'gpt-5.6-sol' }, providerFetch)
    assert('id' in recoveredPartialAdmit, JSON.stringify(recoveredPartialAdmit))
    assert.equal(debits.length, debitsBeforeWindowGuard + 1)
    assert.equal(debits.at(-1)!.amount, 3)
    assert.equal(balances.get(136), 97)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(partialDebt.usageId).first('status'), 'settled')
    assert.equal(await db.prepare('SELECT paid_points FROM billing_charges WHERE usage_id = ?').bind(partialDebt.usageId).first('paid_points'), 5)

    // 5j-2: Queue dispatch claim stalling 115s also releases unissued row without flipping pending -> debt, and retries.
    enqueued.length = 0
    balances.set(137, 100)
    const queueStallCharge = await settlePaid('feishu:user-37', '2')
    const queueStallMsg = makeQueueMessage(enqueued[0]!, 'queue-stall-1')
    const debitsBeforeQueueStall = debits.length
    const queueStallEnv: Env = {
      ...baseEnv,
      ACCESS_DB: wrapD1(db, async (sql, _kind, proceed) => {
        const res = await proceed()
        if (sql.includes('INSERT INTO billing_payments') && sql.includes("c.status = 'pending'")) {
          fakeNow += 115_000
        }
        return res
      }),
    }
    await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [queueStallMsg] }, queueStallEnv, providerFetch)
    assert.equal(debits.length, debitsBeforeQueueStall)
    assert.equal(queueStallMsg.acked, 0)
    assert.deepEqual(queueStallMsg.retries, [1])
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_payments WHERE usage_id = ?').bind(queueStallCharge.usageId).first<number>('n'), 0)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(queueStallCharge.usageId).first('status'), 'pending')
    const queueStallRetry = makeQueueMessage(queueStallMsg.body, 'queue-stall-1-retry', 2)
    await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [queueStallRetry] }, baseEnv, providerFetch)
    assert.equal(queueStallRetry.acked, 1)
    assert.equal(debits.length, debitsBeforeQueueStall + 1)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(queueStallCharge.usageId).first('status'), 'settled')

    // 5j-3: Queue claim stalling 125s while Cron sweeps it to unknown: the row stays for reconciliation, 0 pointDeduct,
    //       the charge stays pending (not flipped to debt) and the message is acked instead of replayed.
    enqueued.length = 0
    const queueSweptCharge = await settlePaid('feishu:user-37', '2')
    const queueSweptMsg = makeQueueMessage(enqueued[0]!, 'queue-swept-1')
    const debitsBeforeQueueSwept = debits.length
    const balanceBeforeQueueSwept = balances.get(137)!
    let queueSweptRequestId: string | undefined
    const queueSweptEnv: Env = {
      ...baseEnv,
      ACCESS_DB: wrapD1(db, async (sql, _kind, proceed, params) => {
        const res = await proceed()
        if (sql.includes('INSERT INTO billing_payments') && sql.includes("c.status = 'pending'")) {
          queueSweptRequestId = String(params[0])
          fakeNow += 125_000
          await maintainPayments(baseEnv, providerFetch)
        }
        return res
      }),
    }
    await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [queueSweptMsg] }, queueSweptEnv, providerFetch)
    assert.equal(debits.length, debitsBeforeQueueSwept)
    assert.equal(queueSweptMsg.acked, 1)
    assert.deepEqual(queueSweptMsg.retries, [])
    const queueSweptRows = (await db.prepare('SELECT id, request_id, status FROM billing_payments WHERE usage_id = ?')
      .bind(queueSweptCharge.usageId).all<{ id: number; request_id: string; status: string }>()).results
    assert.equal(queueSweptRows.length, 1)
    assert.equal(queueSweptRows[0]!.request_id, queueSweptRequestId)
    assert.equal(queueSweptRows[0]!.status, 'unknown')
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(queueSweptCharge.usageId).first('status'), 'pending')
    assert.deepEqual(
      [windowExhaustedLogs.at(-1)?.request_id, windowExhaustedLogs.at(-1)?.dispatch_source, windowExhaustedLogs.at(-1)?.released, windowExhaustedLogs.at(-1)?.payment_status],
      [queueSweptRequestId, 'queue', false, 'unknown'],
    )
    const queueSweptDup = makeQueueMessage(queueSweptMsg.body, 'queue-swept-1-dup', 2)
    await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [queueSweptDup] }, baseEnv, providerFetch)
    assert.equal(queueSweptDup.acked, 1)
    await maintainPayments(baseEnv, providerFetch)
    assert.equal(debits.length, debitsBeforeQueueSwept)
    // Reconciled as not_applied (bound to its request_id), the unpaid charge becomes known debt collected once.
    const queueSweptReconciled = await db.prepare(`UPDATE billing_payments SET status = 'not_applied', finished_at = ?,
      reconciliation_note = 'test: claim window exhausted, pointDeduct never sent'
      WHERE id = ? AND request_id = ? AND status = 'unknown' RETURNING id`)
      .bind(fakeNow, queueSweptRows[0]!.id, queueSweptRows[0]!.request_id).all()
    assert.equal(queueSweptReconciled.results.length, 1)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(queueSweptCharge.usageId).first('status'), 'debt')
    assert('id' in await admitBilling(baseEnv, { subject: 'feishu:user-37', model: 'gpt-5.6-sol' }, providerFetch))
    const queueSweptDue = (await db.prepare('SELECT due_points FROM billing_charges WHERE usage_id = ?').bind(queueSweptCharge.usageId).first<number>('due_points'))!
    assert.equal(debits.length, debitsBeforeQueueSwept + 1)
    assert.equal(debits.at(-1)!.amount, queueSweptDue)
    assert.equal(balances.get(137), balanceBeforeQueueSwept - queueSweptDue)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(queueSweptCharge.usageId).first('status'), 'settled')

    //    5k) A released 'sending' claim frees its INTEGER PRIMARY KEY, so the next claim can reuse the id. Stale
    //        reconciliation evidence about the released attempt A must not resolve the new unknown attempt B:
    //        the documented update binds the inspected request_id and returns no rows.
    balances.set(140, 100)
    const reuseDebt = await seedDebt('feishu:user-40', 2)
    const debitsBeforeReuse = debits.length
    let releasedAttempt: { id: number; requestId: string } | undefined
    const stall112Env: Env = {
      ...baseEnv,
      ACCESS_DB: wrapD1(db, async (sql, _kind, proceed, params) => {
        const res = await proceed()
        if (sql.includes('INSERT INTO billing_payments') && sql.includes('c.status = ?')) {
          // An operator inspects attempt A while it is held.
          const requestId = String(params[0])
          const id = await db.prepare('SELECT id FROM billing_payments WHERE request_id = ?').bind(requestId).first<number>('id')
          releasedAttempt = { id: id!, requestId }
          fakeNow += 112_000
        }
        return res
      }),
    }
    assert.deepEqual(
      await admitBilling(stall112Env, { subject: 'feishu:user-40', model: 'gpt-5.6-sol' }, providerFetch),
      { code: 'wallet_payment_collecting' },
    )
    assert(releasedAttempt)
    assert.equal(debits.length, debitsBeforeReuse)
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_payments WHERE usage_id = ?').bind(reuseDebt.usageId).first<number>('n'), 0)
    assert.equal(windowExhaustedLogs.at(-1)?.request_id, releasedAttempt.requestId)
    assert.equal(windowExhaustedLogs.at(-1)?.released, true)

    // Attempt B for the same debt reuses A's id; Jumeng applies it but the response is lost -> unknown.
    loseNextDeductResponse = true
    const reuseAdmit = await admitBilling(baseEnv, { subject: 'feishu:user-40', model: 'gpt-5.6-sol' }, providerFetch)
    assert('id' in reuseAdmit, JSON.stringify(reuseAdmit))
    assert.equal(loseNextDeductResponse, false)
    assert.equal(debits.length, debitsBeforeReuse + 1)
    assert.equal(balances.get(140), 98)
    const attemptB = (await db.prepare('SELECT id, request_id, status FROM billing_payments WHERE usage_id = ?')
      .bind(reuseDebt.usageId).first<{ id: number; request_id: string; status: string }>())!
    assert.equal(attemptB.id, releasedAttempt.id, 'precondition: the released id is reused')
    assert.notEqual(attemptB.request_id, releasedAttempt.requestId)
    assert.equal(attemptB.status, 'unknown')

    // Stale evidence for A ("no pointDeduct sent") or a mistaken confirmation must not touch B.
    const staleNotApplied = await db.prepare(`UPDATE billing_payments SET status = 'not_applied', finished_at = ?,
      reconciliation_note = 'test: stale evidence for released attempt'
      WHERE id = ? AND request_id = ? AND status = 'unknown' RETURNING id`)
      .bind(fakeNow, releasedAttempt.id, releasedAttempt.requestId).all()
    assert.equal(staleNotApplied.results.length, 0)
    const staleConfirmed = await db.prepare(`UPDATE billing_payments SET status = 'confirmed', confirmed_points = 2, finished_at = ?,
      reconciliation_note = 'test: stale evidence for released attempt'
      WHERE id = ? AND request_id = ? AND status = 'unknown' RETURNING id`)
      .bind(fakeNow, releasedAttempt.id, releasedAttempt.requestId).all()
    assert.equal(staleConfirmed.results.length, 0)
    assert.equal(await db.prepare('SELECT status FROM billing_payments WHERE id = ?').bind(attemptB.id).first('status'), 'unknown')
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(reuseDebt.usageId).first('status'), 'debt')
    assert.equal(await db.prepare('SELECT paid_points FROM billing_charges WHERE usage_id = ?').bind(reuseDebt.usageId).first('paid_points'), 0)

    // B stays isolated: later admissions and Cron never deduct it again.
    assert('id' in await admitBilling(baseEnv, { subject: 'feishu:user-40', model: 'gpt-5.6-sol' }, providerFetch))
    await maintainPayments(baseEnv, providerFetch)
    assert.equal(debits.length, debitsBeforeReuse + 1)
    assert.equal(balances.get(140), 98)

    // Evidence for B itself, bound to B's request_id, settles the charge exactly once.
    const confirmedB = await db.prepare(`UPDATE billing_payments SET status = 'confirmed', confirmed_points = 2, trace_id = ?, finished_at = ?,
      reconciliation_note = 'test: operator verified Jumeng transaction'
      WHERE id = ? AND request_id = ? AND status = 'unknown' RETURNING id`)
      .bind(`trace-${attemptB.request_id}`, fakeNow, attemptB.id, attemptB.request_id).all()
    assert.equal(confirmedB.results.length, 1)
    assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(reuseDebt.usageId).first('status'), 'settled')
    assert.equal(await db.prepare('SELECT paid_points FROM billing_charges WHERE usage_id = ?').bind(reuseDebt.usageId).first('paid_points'), 2)
    assert('id' in await admitBilling(baseEnv, { subject: 'feishu:user-40', model: 'gpt-5.6-sol' }, providerFetch))
    assert.equal(debits.length, debitsBeforeReuse + 1)
    assert.equal(balances.get(140), 98)

    // 5l) The second debit starts before 8s and finishes at or beyond the cutoff.
    // Admission must record both receipts and leave the third debt unclaimed.
    for (const { userId, firstMs, secondMs } of [
      { userId: 141, firstMs: 7_999, secondMs: 1 },
      { userId: 142, firstMs: 7_900, secondMs: 9_900 },
    ]) {
      const subject = `feishu:debt-cutoff-${userId}`
      await seedUser(subject, userId, 'Slow wallet')
      balances.set(userId, 100)
      for (let i = 0; i < 3; i++) await seedDebt(subject, 2)

      const start = fakeNow
      const debitStartMs: number[] = []
      onDeduct = () => {
        debitStartMs.push(fakeNow - start)
        fakeNow += debitStartMs.length === 1 ? firstMs : secondMs
      }
      try {
        assert.deepEqual(await admitBilling(baseEnv, { subject, model: 'gpt-5.6-sol' }, providerFetch), { code: 'wallet_payment_collecting' })
      } finally {
        onDeduct = undefined
      }
      assert.deepEqual(debitStartMs, [0, firstMs])
      const charges = await db.prepare(`SELECT c.status, c.paid_points, p.status AS payment, p.confirmed_points,
          p.started_at, p.finished_at
        FROM billing_charges c LEFT JOIN billing_payments p ON p.usage_id = c.usage_id
        WHERE c.subject = ? ORDER BY c.rowid`).bind(subject).all()
      assert.deepEqual(charges.results, [
        { status: 'settled', paid_points: 2, payment: 'confirmed', confirmed_points: 2, started_at: start, finished_at: start + firstMs },
        { status: 'settled', paid_points: 2, payment: 'confirmed', confirmed_points: 2, started_at: start + firstMs, finished_at: start + firstMs + secondMs },
        { status: 'debt', paid_points: 0, payment: null, confirmed_points: null, started_at: null, finished_at: null },
      ])
    }

    // #539: two crossing-cutoff accounts recover without another admission. The unknown
    // debt for user 39 is still isolated, even though that account is fully funded.
    const beforeRecovery = debits.length
    await maintainDebts(baseEnv, 0, providerFetch)
    assert.deepEqual(debits.slice(beforeRecovery).map(row => row.userId).sort(), [141, 142])

    const subject = 'feishu:backlog'
    const input = { subject, model: 'gpt-5.6-sol' }
    await seedUser(subject, 143, 'Backlog')
    for (let i = 0; i < 23; i++) await seedDebt(subject, i < 7 ? 2 : 1)
    const debitCount = () => debits.filter(d => d.userId === 143).length
    balances.set(143, 29)
    await maintainDebts(baseEnv, 0, providerFetch)
    assert.equal(debitCount(), 0, 'cannot cover all 30 points')
    assert.deepEqual(await admitBilling(baseEnv, input, providerFetch), { code: 'wallet_payment_due' })

    balances.set(143, 15_000)
    const slowDebtRead = wrapD1(db, async (sql, _kind, proceed) => {
      if (sql.includes('AS remainder')) fakeNow += 14_001
      return proceed()
    })
    await maintainDebts({ ...baseEnv, ACCESS_DB: slowDebtRead }, 0, providerFetch)
    assert.equal(debitCount(), 0, 'reserve a full wallet timeout before a background claim')
    onDeduct = () => { fakeNow += 1_000 }
    try {
      assert.deepEqual(await admitBilling(baseEnv, input, providerFetch), { code: 'wallet_payment_collecting' })
      assert.equal(debitCount(), 8)
    } finally { onDeduct = undefined }

    // Hold a background claim across a duplicate tick and a manual retry.
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    onDeduct = () => { entered.resolve(); return release.promise }
    const recovery = maintainDebts(baseEnv, 0, providerFetch)
    try {
      await Promise.race([entered.promise, recovery.then(() => { throw new Error('No debt claimed') })])
      await maintainDebts(baseEnv, 0, providerFetch)
      assert.deepEqual(await admitBilling(baseEnv, input, providerFetch), { code: 'wallet_payment_collecting' })
      assert.equal(debitCount(), 9)
    } finally {
      onDeduct = undefined
      release.resolve()
      await recovery
    }
    assert.equal(debitCount(), 16)
    await maintainDebts(baseEnv, 300_000, providerFetch)
    assert.equal(debitCount(), 23)
    assert.equal(balances.get(143), 14_970)
    assert.equal(await db.prepare(`SELECT COUNT(DISTINCT usage_id) AS n FROM billing_payments
      WHERE user_id = 143 AND kind = 'debt_collection' AND status = 'confirmed'`).first<number>('n'), 23)
    assert('id' in await admitBilling(baseEnv, input, providerFetch))
    assert.equal(debitCount(), 23)

    // Rotation reaches a newly funded account behind four indefinitely empty wallets.
    for (let i = 0; i < 5; i++) {
      const debtor = `feishu:batch-${i}`
      await seedUser(debtor, 150 + i, 'Batch')
      await seedDebt(debtor, 5, 2)
    }
    balances.set(154, 10)
    await maintainDebts(baseEnv, 0, providerFetch)
    assert.equal(balances.get(154), 10)
    loseNextDeductResponse = true
    await maintainDebts(baseEnv, 300_000, providerFetch)
    assert.equal(balances.get(154), 7)
    await maintainDebts(baseEnv, 900_000, providerFetch)
    assert.equal(balances.get(154), 7)
    assert.equal(await db.prepare('SELECT status FROM billing_payments WHERE user_id = 154').first('status'), 'unknown')
  } finally {
    Date.now = realDateNow
    console.warn = realConsoleWarn
  }

  // 6. Enqueue failure during settleUsage falls back cleanly to Cron without losing the charge.
  const failingQueueEnv: Env = {
    ...baseEnv,
    PAYMENT_DISPATCH_QUEUE: {
      async send() { throw new Error('Cloudflare Queue unavailable') },
    },
  }
  const debitsBeforeFailEnqueue = debits.length
  const metricsBeforeFailEnqueue = recordedMetrics.length
  const fallbackCharge = await settlePaid('feishu:user-6', '2', failingQueueEnv)
  assert.equal(debits.length, debitsBeforeFailEnqueue)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(fallbackCharge.usageId).first('status'), 'pending')
  assert(
    recordedMetrics.slice(metricsBeforeFailEnqueue).some(p =>
      p.blobs?.[0] === 'billing_payment'
      && p.blobs?.[2] === 'error'
      && p.blobs?.[7] === 'wallet_payment_dispatch_enqueue_failed'
      && p.blobs?.[9] === 'queue'),
    'Expected enqueue failure metric',
  )
  await maintainPayments(failingQueueEnv, providerFetch)
  assert.equal(debits.length, debitsBeforeFailEnqueue + 1)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(fallbackCharge.usageId).first('status'), 'settled')

  // 7a. Unknown outcome is NEVER retried by queue, duplicate delivery, or fallback Cron; subsequent independent charge succeeds.
  enqueued.length = 0
  const unk1 = await settlePaid('feishu:user-6', '2')
  const unk2 = await settlePaid('feishu:user-6', '2')
  const [unkBody1, unkBody2] = enqueued
  const debitsBeforeUnk = debits.length
  failNextDeduct = true
  const mUnk1 = makeQueueMessage(unkBody1!, 'unk-1')
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [mUnk1] }, baseEnv, providerFetch)
  assert.equal(debits.length, debitsBeforeUnk + 1)
  assert.equal(mUnk1.acked, 1) // MUST ack, never retry after provider.deduct() was attempted!
  assert.equal(mUnk1.retries.length, 0)
  assert.equal(await db.prepare('SELECT status FROM billing_payments WHERE usage_id = ?').bind(unk1.usageId).first('status'), 'unknown')
  assert(recordedMetrics.some(p => p.blobs?.[0] === 'billing_payment' && p.blobs?.[2] === 'unknown' && p.blobs?.[9] === 'queue'))

  // Duplicate queue message for the unknown charge is acked with zero replay.
  const mUnk1Dup = makeQueueMessage(unkBody1!, 'unk-1-dup', 2)
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [mUnk1Dup] }, baseEnv, providerFetch)
  assert.equal(mUnk1Dup.acked, 1)
  assert.equal(mUnk1Dup.retries.length, 0)
  assert.equal(debits.length, debitsBeforeUnk + 1)

  // Independent next charge unk2 for the SAME user succeeds via queue; unk1 stays untouched.
  const mUnk2 = makeQueueMessage(unkBody2!, 'unk-2')
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [mUnk2] }, baseEnv, providerFetch)
  assert.equal(mUnk2.acked, 1)
  assert.equal(debits.length, debitsBeforeUnk + 2)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(unk2.usageId).first('status'), 'settled')
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(unk1.usageId).first('status'), 'pending')

  // Fallback Cron also skips unk1 without replaying.
  await maintainPayments(baseEnv, providerFetch)
  assert.equal(debits.length, debitsBeforeUnk + 2)

  // 7b. D1 overload BEFORE claim triggers retry without calling provider.deduct(); next attempt succeeds once.
  enqueued.length = 0
  const overloadCharge = await settlePaid('feishu:user-5', '2')
  const overloadBody = enqueued[0]!
  const debitsBeforeOverload = debits.length
  let injectedOverload = false
  const overloadEnv: Env = {
    ...baseEnv,
    ACCESS_DB: wrapD1(db, async (sql, _kind, proceed) => {
      if (sql.includes('INSERT INTO billing_payments') && !injectedOverload) {
        injectedOverload = true
        throw new Error('D1_ERROR: D1 DB is overloaded. Too many requests queued.')
      }
      return proceed()
    }),
  }
  const mOverload1 = makeQueueMessage(overloadBody, 'overload-1', 1)
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [mOverload1] }, overloadEnv, providerFetch)
  assert.equal(injectedOverload, true)
  assert.equal(debits.length, debitsBeforeOverload) // Never called deduct!
  assert.equal(mOverload1.acked, 0)
  assert.deepEqual(mOverload1.retries, [5])

  const mOverload2 = makeQueueMessage(overloadBody, 'overload-1', 2)
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [mOverload2] }, baseEnv, providerFetch)
  assert.equal(mOverload2.acked, 1)
  assert.equal(debits.length, debitsBeforeOverload + 1)
  assert.equal(await db.prepare('SELECT status FROM billing_charges WHERE usage_id = ?').bind(overloadCharge.usageId).first('status'), 'settled')

  // 7c. Non-retryable D1 commit failure AFTER provider.deduct() acks the message and never replays.
  enqueued.length = 0
  const commitFailCharge = await settlePaid('feishu:user-4', '2')
  const commitFailBody = enqueued[0]!
  const debitsBeforeCommitFail = debits.length
  const commitFailEnv: Env = {
    ...baseEnv,
    ACCESS_DB: wrapD1(db, async (sql, _kind, proceed) => {
      if (sql.includes("UPDATE billing_payments SET status = 'confirmed'")) {
        throw new Error('SQLITE_ERROR: simulated commit write error')
      }
      return proceed()
    }),
  }
  const mCommitFail = makeQueueMessage(commitFailBody, 'commit-fail-1')
  await handlePaymentDispatchQueue({ queue: 'storyflow-payment-dispatch', messages: [mCommitFail] }, commitFailEnv, providerFetch)
  assert.equal(debits.length, debitsBeforeCommitFail + 1)
  assert.equal(mCommitFail.acked, 1) // Must NEVER retry once deduct ran!
  assert.equal(mCommitFail.retries.length, 0)
  assert.equal(await db.prepare('SELECT status FROM billing_payments WHERE usage_id = ?').bind(commitFailCharge.usageId).first('status'), 'sending')

  // 8. Native Miniflare real Cloudflare Queue end-to-end delivery (NO auth-broker cron call!) + local latency measurement.
  let nativeBalance = 50
  let nativeUpstreamCalls = 0
  const nativeDeductEvents: Array<{ at: number; amount: number; requestId: string }> = []
  const nativeSettleReadyAt: number[] = []
  let nativeDeductDone = Promise.withResolvers<void>()
  const expectedNativeDebits = 5

  const brokerScript = await readFile(join(process.argv[3]!, 'broker.js'), 'utf8')
  const modelScript = await readFile(join(process.argv[3]!, 'model.js'), 'utf8')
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
        },
        bindings: {
          ...brokerBindings,
          PAYMENT_DISPATCH_CONCURRENCY: '32',
        },
        outboundService: async (request: WorkerRequest) => {
          const url = new URL(request.url)
          if (url.pathname.endsWith('/oauth/token')) return Response.json({ access_token: 'fake-token' })
          if (url.pathname.endsWith('/user_info')) {
            return Response.json({ data: { open_id: 'native-queue-user', union_id: 'on_native_queue' } })
          }
          const body = JSON.parse(await request.text()) as { userId?: number; amount?: number; requestId?: string; feishuUuid?: string }
          if (url.pathname.endsWith('/getUserBalanceByMobile')) {
            return Response.json({ code: '0', result: { userId: 77, nickName: 'Queue Author', balance: nativeBalance } })
          }
          if (url.pathname.endsWith('/pointBalance')) {
            return Response.json({ code: '0', result: { userId: 77, balance: nativeBalance } })
          }
          assert.equal(url.pathname, '/gw/storyboard/internal/pointDeduct')
          assert.equal(body.userId, 77)
          nativeBalance -= body.amount!
          nativeDeductEvents.push({ at: Date.now(), amount: body.amount!, requestId: body.requestId! })
          if (nativeDeductEvents.length >= expectedNativeDebits) nativeDeductDone.resolve()
          return Response.json({
            code: '0',
            result: { amount: body.amount, balance: nativeBalance, operation: 'deduct' },
            traceId: `native-trace-${body.requestId}`,
          })
        },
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
        serviceBindings: { BILLING_AUTHORITY: { name: 'broker', entrypoint: 'BillingAuthority' } },
        outboundService: (request: WorkerRequest) => {
          const url = new URL(request.url)
          if (url.pathname === '/v1/chat/completions') {
            return Response.json({ text: 'free flash' }, { headers: { 'x-oneapi-request-id': 'native-q-free' } })
          }
          if (url.pathname === '/v1/responses') {
            nativeUpstreamCalls++
            return Response.json({ output: [] }, { headers: { 'x-oneapi-request-id': `native-q-${nativeUpstreamCalls}` } })
          }
          assert(url.pathname.startsWith('/v1/chat/completions/usage/'), url.pathname)
          const reqId = url.pathname.slice('/v1/chat/completions/usage/'.length)
          if (reqId !== 'native-q-free') nativeSettleReadyAt.push(Date.now())
          return Response.json(receipt(reqId, '2'))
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

    // 1 free Flash call + 5 sequential paid calls settled one by one so we get clean per-charge queue latency samples.
    const freeRes = await native.dispatchFetch('https://model.test/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${modelAccessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [] }),
    })
    assert.equal(freeRes.status, 200)

    const latenciesMs: number[] = []
    for (let i = 0; i < expectedNativeDebits; i++) {
      const paidRes = await native.dispatchFetch('https://model.test/v1/responses', {
        method: 'POST',
        headers: { authorization: `Bearer ${modelAccessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: `turn-${i}` }),
      })
      assert.equal(paidRes.status, 200)

      const countBefore = nativeDeductEvents.length
      const singleDone = Promise.withResolvers<void>()
      const poll = setInterval(() => {
        if (nativeDeductEvents.length > countBefore) singleDone.resolve()
      }, 5)
      try {
        const settleStart = Date.now()
        // Trigger ONLY model-gateway receipt cron — NEVER auth-broker cron!
        const modelCron = await native.dispatchFetch('https://model.test/cdn-cgi/handler/scheduled')
        assert.equal(modelCron.status, 200, await modelCron.text())
        const settleDone = Date.now()
        await Promise.race([
          singleDone.promise,
          new Promise((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for queue debit #${i + 1}`)), 5_000)),
        ])
        const deductAt = nativeDeductEvents[countBefore]!.at
        latenciesMs.push(Math.max(0, deductAt - settleStart))
        // Also ensure deduct didn't happen before settlement started.
        assert(deductAt >= settleStart, `Expected deductAt (${deductAt}) >= settleStart (${settleStart})`)
        assert(settleDone >= settleStart)
      } finally {
        clearInterval(poll)
      }
    }

    await Promise.race([
      nativeDeductDone.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for all native queue debits')), 5_000)),
    ])
    // Give Miniflare a brief tick to finish committing the last payment row to D1.
    for (let attempt = 0; attempt < 50; attempt++) {
      const settledCount = await nativeDb.prepare("SELECT COUNT(*) AS n FROM billing_charges WHERE status = 'settled'").first<number>('n')
      if (settledCount === expectedNativeDebits) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    assert.equal(nativeDeductEvents.length, expectedNativeDebits)
    assert.equal(nativeBalance, 50 - expectedNativeDebits)
    assert.equal(await nativeDb.prepare("SELECT COUNT(*) AS n FROM billing_charges WHERE status = 'settled'").first<number>('n'), expectedNativeDebits)
    assert.equal(await nativeDb.prepare("SELECT COUNT(*) AS n FROM billing_charges WHERE status = 'pending'").first<number>('n'), 0)

    const entriesRes = await native.dispatchFetch('https://auth.test/api/client-auth/wallet/entries', {
      headers: { authorization: `Bearer ${appSessionToken}` },
    })
    assert.equal(entriesRes.status, 200)
    const entriesBody = await entriesRes.json() as WalletEntriesPage
    assert.equal(entriesBody.items.filter(item => item.amount === '-1').length, expectedNativeDebits)
    assert.equal(entriesBody.items.filter(item => item.model === 'deepseek-v4-flash' && item.amount === '0').length, 1)

    const sorted = [...latenciesMs].sort((a, b) => a - b)
    console.log(`LOCAL_QUEUE_DISPATCH_LATENCY_MS=${JSON.stringify({
      samples: latenciesMs,
      minMs: sorted[0],
      p50Ms: sorted[Math.floor(sorted.length / 2)],
      maxMs: sorted[sorted.length - 1],
    })}`)
  } finally {
    await native.dispose()
  }
} finally {
  await mf.dispose()
}
