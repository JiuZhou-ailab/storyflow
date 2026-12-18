import { describe, expect, it, spyOn, test } from 'bun:test'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types'
import {
  DEFAULT_PAYMENT_DISPATCH_CONCURRENCY,
  MAX_WORKER_PAYMENT_DISPATCH_CONCURRENCY,
  admitBilling,
  isNonRetryableSqliteError,
  isRetryableD1Error,
  isUsageRecordRetryQueue,
  resolvePaymentDispatchConcurrency,
  resolveWorkerPaymentConcurrency,
  walletRequest,
  withD1Retry,
  type PaymentDispatchMessage,
  type QueueMessageLike,
  type UsageRecordRetryMessage,
} from './billing'
import {
  normalizePaymentDispatchMessage,
  paymentDispatchRetryDelaySeconds,
  runPaymentDispatchBatch,
} from './payment-dispatch'
import {
  USAGE_RECORD_RETRY_DELAYS_SECONDS,
  USAGE_RECORD_RETRY_MAX_RETRIES,
  normalizeUsageRecordRetryMessage,
  runUsageRecordRetryBatch,
  usageRecordRetryDelaySeconds,
} from './usage-record-retry'
import { walletProvider } from './wallet-provider'

test('Jumeng lookup, balance and debit each use a ten-second timeout', async () => {
  const timeout = spyOn(AbortSignal, 'timeout')
  const signals: (AbortSignal | null | undefined)[] = []
  try {
    const provider = walletProvider({
      JUMENG_WALLET_BASE_URL: 'https://wallet.test',
      JUMENG_WALLET_INTERNAL_KEY: 'test',
      JUMENG_WALLET_DEDUCTION_TYPE: 'test',
    }, async (_, init) => {
      signals.push(init?.signal)
      return Response.json({ code: 0, traceId: 'test', result: { userId: 7, nickName: 'Author', balance: 1, operation: 'deduct', amount: 1 } })
    })!
    await provider.findUser('author')
    await provider.balance(7)
    await provider.deduct(7, 1, 'request')
    expect(timeout.mock.calls).toEqual([[10_000], [10_000], [10_000]])
    expect(signals).toHaveLength(3)
    signals.forEach((signal, index) => expect(timeout.mock.results[index]!.value).toBe(signal))
  } finally { timeout.mockRestore() }
})

describe('wallet failure diagnostics', () => {
  const subject = 'feishu:private-subject'
  const userId = 75319042
  const balance = 28406193
  const key = 'private-internal-key'
  const sensitive = `${subject} userId=${userId} balance=${balance} key=${key}`

  function walletEnv(first: () => unknown, run?: () => unknown) {
    const statement = { bind: () => statement, first, run }
    return {
      ACCESS_DB: { withSession: () => ({ prepare: () => statement }) } as unknown as D1Database,
      JUMENG_WALLET_BASE_URL: 'https://wallet.test',
      JUMENG_WALLET_INTERNAL_KEY: key,
      JUMENG_WALLET_DEDUCTION_TYPE: 'test',
    }
  }

  async function checkLogs(run: () => Promise<void>, warnings: object[]) {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const log = spyOn(console, 'log').mockImplementation(() => {})
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await run()
      expect(warn.mock.calls).toEqual(warnings.map(warning => [warning]))
      expect(error.mock.calls).toHaveLength(0)
      const output = JSON.stringify([warn.mock.calls, log.mock.calls, error.mock.calls])
      for (const secret of [subject, String(userId), String(balance), key]) expect(output).not.toContain(secret)
    } finally {
      warn.mockRestore()
      log.mockRestore()
      error.mockRestore()
    }
  }

  const cases = [
    { label: 'TimeoutError', reason: 'jumeng_timeout', fetch: async () => { throw new DOMException(sensitive, 'TimeoutError') } },
    { label: 'AbortError', reason: 'jumeng_timeout', fetch: async () => { throw new DOMException(sensitive, 'AbortError') } },
    { label: 'HTTP 503', reason: 'jumeng_http', http_status: 503, fetch: async () => new Response(sensitive, { status: 503 }) },
    { label: 'invalid JSON', reason: 'jumeng_invalid_response', fetch: async () => new Response(sensitive) },
    { label: 'non-numeric balance', reason: 'jumeng_invalid_response', fetch: async () => Response.json({ code: 0, result: { userId, balance: String(balance) } }) },
    { label: 'network error', reason: 'other', fetch: async () => { throw new Error('Network connection lost. ' + sensitive) } },
  ]
  for (const { label, fetch, ...failure } of cases) {
    it(`classifies ${label} as ${failure.reason} on admission and balance lookup`, async () => {
      const env = walletEnv(() => ({ user_id: userId, debt: 0 }))
      await checkLogs(async () => {
        expect(await admitBilling(env, { subject, model: 'test' }, fetch)).toEqual({ code: 'wallet_unavailable' })
        let reads = 0
        const noSnapshot = walletEnv(() => ++reads === 1 ? { user_id: userId } : null)
        const response = await walletRequest(new Request('https://broker.test/api/client-auth/wallet/jumeng'), noSnapshot, subject, fetch)
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({ code: 'wallet_unavailable', error: 'wallet_unavailable' })
      }, [
        { error: 'wallet_admit_unavailable', ...failure },
        { error: 'wallet_balance_unavailable', ...failure },
      ])
    })
  }

  it('keeps D1 retry and final usage write warnings free of sensitive data', async () => {
    let attempts = 0
    const env = walletEnv(() => ({ user_id: userId, debt: 0 }), () => {
      if (++attempts === 1) throw new Error('D1 DB is overloaded ' + sensitive)
      throw new Error(sensitive)
    })
    await checkLogs(async () => {
      const result = await admitBilling(env, { subject, model: 'test' }, async () =>
        Response.json({ code: 0, result: { userId, balance } }))
      expect(result).toEqual({ code: 'wallet_unavailable' })
      expect(attempts).toBe(2)
    }, [
      { error: 'wallet_d1_retry', op: 'admit_insert_usage', attempt: 1, delay_ms: expect.any(Number) },
      { error: 'wallet_admit_unavailable', reason: 'd1' },
    ])
  })

  it('classifies D1 failures on admission and wallet summary without logging errors or causes', async () => {
    const env = walletEnv(() => { throw new Error(sensitive, { cause: new Error(key) }) })
    await checkLogs(async () => {
      expect(await admitBilling(env, { subject, model: 'test' })).toEqual({ code: 'wallet_unavailable' })
      const response = await walletRequest(new Request('https://broker.test/api/client-auth/wallet'), env, subject, fetch)
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ code: 'wallet_unavailable', error: 'wallet_unavailable' })
    }, [
      { error: 'wallet_admit_unavailable', reason: 'd1' },
      { error: 'wallet_request_unavailable', reason: 'd1' },
    ])
  })
})

describe('walletProvider deduct receipt is optional', () => {
  const baseEnv = {
    JUMENG_WALLET_BASE_URL: 'https://wallet.test',
    JUMENG_WALLET_INTERNAL_KEY: 'test',
    JUMENG_WALLET_DEDUCTION_TYPE: 'storyflow_topup',
  }

  function createProvider(handler: () => Response, recorded?: Array<{ blobs?: unknown[]; doubles?: number[] }>) {
    return walletProvider({
      ...baseEnv,
      METRICS: recorded ? { writeDataPoint(point) { if (point) recorded.push(point) } } : undefined,
    }, async () => handler())!
  }

  it('confirms a valid debit without any receipt id and never takes the id from response headers', async () => {
    const cases: Array<{ label: string; response: () => Response; expected: { amount: number; balance: number } }> = [
      {
        label: 'no body.traceId and no headers',
        response: () => Response.json({ code: '0', msg: 'success', result: { amount: 2, balance: 38, operation: 'deduct' } }),
        expected: { amount: 2, balance: 38 },
      },
      {
        label: 'x-trace-id header only (may be shared across debits)',
        response: () => Response.json(
          { code: '0', msg: 'success', result: { amount: 2, balance: 38, operation: 'deduct' } },
          { headers: { 'X-Trace-Id': '  hdr-trace-only  ', 'x-jz-logid': 'jz-log-ignored' } },
        ),
        expected: { amount: 2, balance: 38 },
      },
      {
        label: 'whitespace-only body.traceId',
        response: () => Response.json(
          { code: 0, traceId: '   ', result: { userId: 7, amount: 1, balance: 37, operation: 'deduct' } },
          { headers: { 'x-trace-id': 'hdr-trace-ignored' } },
        ),
        expected: { amount: 1, balance: 37 },
      },
      {
        label: 'null body.traceId',
        response: () => Response.json({ code: '0', traceId: null, result: { amount: 2, balance: 35, operation: 'deduct' } }),
        expected: { amount: 2, balance: 35 },
      },
      {
        label: 'non-string body.traceId',
        response: () => Response.json(
          { code: '0', traceId: 12345, result: { amount: 2, balance: 33, operation: 'deduct' } },
          { headers: { 'x-trace-id': 'hdr-trace-ignored' } },
        ),
        expected: { amount: 2, balance: 33 },
      },
    ]

    for (const { label, response, expected } of cases) {
      const metrics: Array<{ blobs?: unknown[]; doubles?: number[] }> = []
      const provider = createProvider(response, metrics)
      expect(await provider.deduct(7, 2, 'local-req', 'feishu:u1'), label).toEqual({
        status: 'confirmed',
        ...expected,
        traceId: null,
      })
      expect(metrics.at(-1)?.blobs?.[0], label).toBe('jumeng_api')
      expect(metrics.at(-1)?.blobs?.[2], label).toBe('ok')
    }
  })

  it('records the trimmed body.traceId when present, ignoring response headers', async () => {
    const metrics: Array<{ blobs?: unknown[]; doubles?: number[] }> = []
    const provider = createProvider(() => Response.json(
      { code: '0', msg: 'success', traceId: '  body-trace-123  ', result: { amount: 2, balance: 38, operation: 'deduct' } },
      { headers: { 'x-trace-id': 'hdr-trace-ignored' } },
    ), metrics)
    expect(await provider.deduct(7, 2, 'local-req-both', 'feishu:u1')).toEqual({
      status: 'confirmed',
      amount: 2,
      balance: 38,
      traceId: 'body-trace-123',
    })
    expect(metrics.at(-1)?.blobs?.[0]).toBe('jumeng_api')
    expect(metrics.at(-1)?.blobs?.[2]).toBe('ok')
  })

  it('preserves existing insufficient balance and debit validation invariants', async () => {
    const insuffMetrics: Array<{ blobs?: unknown[]; doubles?: number[] }> = []
    const insufficient = createProvider(() => Response.json(
      { code: '500', msg: 'point balance is insufficient' },
      { headers: { 'x-trace-id': 'hdr-insufficient' } },
    ), insuffMetrics)
    expect(await insufficient.deduct(7, 2, 'req-insuff', 'feishu:u1')).toEqual({ status: 'insufficient' })
    expect(insuffMetrics.at(-1)?.blobs?.[0]).toBe('jumeng_api')
    expect(insuffMetrics.at(-1)?.blobs?.[2]).toBe('insufficient')

    const invalidCases: Array<{ label: string; makeResponse: () => Response }> = [
      {
        label: 'non-zero code',
        makeResponse: () => Response.json({ code: '1', traceId: 'body-1', result: { amount: 2, balance: 38, operation: 'deduct' } }, { headers: { 'x-trace-id': 'hdr-1' } }),
      },
      {
        label: 'wrong operation',
        makeResponse: () => Response.json({ code: '0', traceId: 'body-2', result: { amount: 2, balance: 38, operation: 'grant' } }, { headers: { 'x-trace-id': 'hdr-2' } }),
      },
      {
        label: 'non-positive amount',
        makeResponse: () => Response.json({ code: '0', result: { amount: 0, balance: 38, operation: 'deduct' } }, { headers: { 'x-trace-id': 'hdr-3' } }),
      },
      {
        label: 'amount exceeds requested',
        makeResponse: () => Response.json({ code: '0', result: { amount: 3, balance: 38, operation: 'deduct' } }, { headers: { 'x-trace-id': 'hdr-4' } }),
      },
      {
        label: 'mismatched userId',
        makeResponse: () => Response.json({ code: '0', result: { userId: 8, amount: 2, balance: 38, operation: 'deduct' } }, { headers: { 'x-trace-id': 'hdr-5' } }),
      },
      {
        label: 'missing result object',
        makeResponse: () => Response.json({ code: '0', traceId: 'body-6' }, { headers: { 'x-trace-id': 'hdr-6' } }),
      },
    ]
    for (const { label, makeResponse } of invalidCases) {
      const metrics: Array<{ blobs?: unknown[]; doubles?: number[] }> = []
      const provider = createProvider(makeResponse, metrics)
      await expect(provider.deduct(7, 2, 'req-invalid', 'feishu:u1'), label)
        .rejects.toMatchObject({ message: 'Unverified Jumeng debit', httpStatus: 200 })
      expect(metrics.at(-1)?.blobs?.[0], label).toBe('jumeng_api')
      expect(metrics.at(-1)?.blobs?.[2], label).toBe('unavailable')
      expect(metrics.at(-1)?.blobs?.[7], label).toBe('Unverified Jumeng debit')
    }
  })
})

describe('billing D1 overload retry helpers', () => {
  it('classifies transient D1 overload and reset errors as retryable', () => {
    expect(isRetryableD1Error(new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window'))).toBe(true)
    expect(isRetryableD1Error(new Error('D1_ERROR: D1 DB is overloaded. Too many requests queued.'))).toBe(true)
    expect(isRetryableD1Error(new Error('D1_ERROR: Requests queued for too long. (code 7429)'))).toBe(true)
    expect(isRetryableD1Error(new Error('Network connection lost.'))).toBe(true)
    expect(isRetryableD1Error(new Error('Internal error while starting up D1 DB storage caused object to be reset'))).toBe(true)
    expect(isRetryableD1Error(new Error('D1 DB reset because its code was updated'))).toBe(true)
    expect(isRetryableD1Error(new Error('Cannot resolve D1 DB due to transient issue'))).toBe(true)
    expect(isRetryableD1Error(new Error('SQLITE_BUSY: database is locked'))).toBe(true)
    expect(isRetryableD1Error(Object.assign(new Error('wrapped'), {
      cause: new Error('D1 DB is overloaded'),
    }))).toBe(true)
    expect(isRetryableD1Error(Object.assign(new Error('transient'), { overloaded: true }))).toBe(true)

    const cyclic: { message: string; cause?: unknown } = { message: 'D1 DB is overloaded' }
    cyclic.cause = cyclic
    expect(isRetryableD1Error(cyclic)).toBe(true)
  })

  it('rejects non-retryable SQLite constraint, syntax, and non-D1 errors', () => {
    expect(isRetryableD1Error(new Error('D1_ERROR: UNIQUE constraint failed: billing_usage.id: SQLITE_CONSTRAINT'))).toBe(false)
    expect(isRetryableD1Error(new Error('D1_ERROR: CHECK constraint failed: billing_charges: SQLITE_CONSTRAINT'))).toBe(false)
    expect(isRetryableD1Error(new Error('D1_ERROR: no such table: billing_usage: SQLITE_ERROR'))).toBe(false)
    expect(isRetryableD1Error(new Error('Jumeng wallet unavailable'))).toBe(false)
    expect(isRetryableD1Error(new Error('Wallet database unavailable'))).toBe(false)
    expect(isRetryableD1Error(new Error('RPC unavailable'))).toBe(false)
    expect(isRetryableD1Error(Object.assign(new Error('D1 DB is overloaded'), {
      cause: new Error('UNIQUE constraint failed: SQLITE_CONSTRAINT'),
    }))).toBe(false)
    expect(isRetryableD1Error(null)).toBe(false)
    expect(isRetryableD1Error(undefined)).toBe(false)
  })

  it('retries with fresh first-primary sessions and jittered exponential backoff', async () => {
    const sessions: string[] = []
    const delays: number[] = []
    const attempts: number[] = []
    const db = {
      withSession(bookmark?: string) {
        sessions.push(bookmark ?? '')
        return {} as D1DatabaseSession
      },
    } as unknown as D1Database

    const result = await withD1Retry(
      { ACCESS_DB: db },
      'unit_test_op',
      async (_session, attempt) => {
        attempts.push(attempt)
        if (attempt < 2) throw new Error('D1_ERROR: D1 DB is overloaded. Too many requests queued.')
        return 'ok'
      },
      {
        baseDelaysMs: [100, 300, 900],
        random: () => 0.5,
        sleep: async ms => { delays.push(ms) },
      },
    )

    expect(result).toBe('ok')
    expect(attempts).toEqual([0, 1, 2])
    expect(sessions).toEqual(['first-primary', 'first-primary', 'first-primary'])
    expect(delays).toEqual([75, 225])
  })

  it('stops immediately on non-retryable errors and throws once retries are exhausted', async () => {
    let calls = 0
    const db = { withSession: () => ({} as D1DatabaseSession) } as unknown as D1Database
    await expect(withD1Retry(
      { ACCESS_DB: db },
      'non_retryable',
      async () => {
        calls++
        throw new Error('SQLITE_CONSTRAINT: UNIQUE constraint failed')
      },
      { sleep: async () => {} },
    )).rejects.toThrow('SQLITE_CONSTRAINT')
    expect(calls).toBe(1)

    let exhaustedCalls = 0
    const delays: number[] = []
    await expect(withD1Retry(
      { ACCESS_DB: db },
      'exhausted',
      async () => {
        exhaustedCalls++
        throw new Error('D1 DB is overloaded')
      },
      { maxRetries: 2, baseDelaysMs: [100, 200, 400], random: () => 1, sleep: async ms => { delays.push(ms) } },
    )).rejects.toThrow('D1 DB is overloaded')
    expect(exhaustedCalls).toBe(3)
    expect(delays).toEqual([100, 200])
  })
})

describe('payment dispatch queue scheduler and config helpers', () => {
  function makeMessage(
    body: unknown,
    id: string,
    attempts = 1,
  ): QueueMessageLike<PaymentDispatchMessage> & { acked: number; retries: Array<number | undefined> } {
    const record = {
      id,
      attempts,
      body: body as PaymentDispatchMessage,
      acked: 0,
      retries: [] as Array<number | undefined>,
      ack() { record.acked++ },
      retry(options?: { delaySeconds?: number }) { record.retries.push(options?.delaySeconds) },
    }
    return record
  }

  it('resolves global PAYMENT_DISPATCH_CONCURRENCY with default 32 and clamps per-worker concurrency to 4', () => {
    expect(DEFAULT_PAYMENT_DISPATCH_CONCURRENCY).toBe(32)
    expect(MAX_WORKER_PAYMENT_DISPATCH_CONCURRENCY).toBe(4)
    expect(resolvePaymentDispatchConcurrency({})).toBe(32)
    expect(resolvePaymentDispatchConcurrency({ PAYMENT_DISPATCH_CONCURRENCY: undefined })).toBe(32)
    expect(resolvePaymentDispatchConcurrency({ PAYMENT_DISPATCH_CONCURRENCY: '' })).toBe(32)
    expect(resolvePaymentDispatchConcurrency({ PAYMENT_DISPATCH_CONCURRENCY: '0' })).toBe(32)
    expect(resolvePaymentDispatchConcurrency({ PAYMENT_DISPATCH_CONCURRENCY: '-2' })).toBe(32)
    expect(resolvePaymentDispatchConcurrency({ PAYMENT_DISPATCH_CONCURRENCY: '2.5' })).toBe(32)
    expect(resolvePaymentDispatchConcurrency({ PAYMENT_DISPATCH_CONCURRENCY: 'abc' })).toBe(32)
    expect(resolvePaymentDispatchConcurrency({ PAYMENT_DISPATCH_CONCURRENCY: '1' })).toBe(1)
    expect(resolvePaymentDispatchConcurrency({ PAYMENT_DISPATCH_CONCURRENCY: ' 2 ' })).toBe(2)
    expect(resolvePaymentDispatchConcurrency({ PAYMENT_DISPATCH_CONCURRENCY: '16' })).toBe(16)
    expect(resolvePaymentDispatchConcurrency({ PAYMENT_DISPATCH_CONCURRENCY: '32' })).toBe(32)
    expect(resolvePaymentDispatchConcurrency({ PAYMENT_DISPATCH_CONCURRENCY: 64 })).toBe(64)

    expect(resolveWorkerPaymentConcurrency(1)).toBe(1)
    expect(resolveWorkerPaymentConcurrency(2)).toBe(2)
    expect(resolveWorkerPaymentConcurrency(4)).toBe(4)
    expect(resolveWorkerPaymentConcurrency(32)).toBe(4)
  })

  it('validates dispatch messages and computes bounded exponential retry delays', () => {
    expect(normalizePaymentDispatchMessage({ version: 1, usageId: 'u1', subject: 'feishu:a', enqueuedAt: 100 })).toEqual({
      version: 1,
      usageId: 'u1',
      subject: 'feishu:a',
      enqueuedAt: 100,
    })
    expect(normalizePaymentDispatchMessage(null)).toBeNull()
    expect(normalizePaymentDispatchMessage({ version: 2, usageId: 'u1', subject: 'feishu:a', enqueuedAt: 100 })).toBeNull()
    expect(normalizePaymentDispatchMessage({ version: 1, usageId: '', subject: 'feishu:a', enqueuedAt: 100 })).toBeNull()
    expect(normalizePaymentDispatchMessage({ version: 1, usageId: 'u1', subject: 'feishu:a', enqueuedAt: -1 })).toBeNull()

    expect(paymentDispatchRetryDelaySeconds(1)).toBe(5)
    expect(paymentDispatchRetryDelaySeconds(2)).toBe(10)
    expect(paymentDispatchRetryDelaySeconds(3)).toBe(20)
    expect(paymentDispatchRetryDelaySeconds(4)).toBe(40)
    expect(paymentDispatchRetryDelaySeconds(5)).toBe(60)
    expect(paymentDispatchRetryDelaySeconds(99)).toBe(60)
  })

  it('coalesces duplicate usageIds within one batch, acks invalid payloads, and yields when batch budget is exhausted', async () => {
    const invalid = makeMessage({ bad: true }, 'm-invalid')
    const dup1 = makeMessage({ version: 1, usageId: 'u1', subject: 'feishu:a', enqueuedAt: 1 }, 'm-u1-a')
    const dup2 = makeMessage({ version: 1, usageId: 'u1', subject: 'feishu:a', enqueuedAt: 1 }, 'm-u1-b')
    const u2 = makeMessage({ version: 1, usageId: 'u2', subject: 'feishu:a', enqueuedAt: 2 }, 'm-u2')
    const claimed: string[] = []

    const realNow = Date.now
    let clock = 1_000_000
    Date.now = () => clock
    try {
      await runPaymentDispatchBatch({
        queue: 'storyflow-payment-dispatch',
        messages: [invalid, dup1, dup2, u2],
      }, {
        maxGlobalConcurrency: 2,
        batchBudgetMs: 15_000, // reserves 10_000ms timeout -> 5_000ms claim window
        claimAndDeduct: async msg => {
          claimed.push(msg.usageId)
          clock += 6_000
          return true
        },
        inspectMissedClaim: async () => null,
        isRetryableError: () => false,
      })
    } finally {
      Date.now = realNow
    }

    expect(claimed).toEqual(['u1'])
    expect(invalid.acked).toBe(1)
    expect(dup1.acked).toBe(1)
    expect(dup2.acked).toBe(1)
    expect(u2.acked).toBe(0)
    expect(u2.retries).toEqual([5])
  })

  it('waits for all in-flight lanes to finish recording claimed outcomes before rethrowing unexpected errors', async () => {
    const mA = makeMessage({ version: 1, usageId: 'uA', subject: 'feishu:a', enqueuedAt: 1 }, 'm-a')
    const mB = makeMessage({ version: 1, usageId: 'uB', subject: 'feishu:b', enqueuedAt: 1 }, 'm-b')
    const bStarted = Promise.withResolvers<void>()
    let bFinished = false

    await expect(runPaymentDispatchBatch({
      queue: 'storyflow-payment-dispatch',
      messages: [mA, mB],
    }, {
      maxGlobalConcurrency: 2,
      claimAndDeduct: async msg => {
        if (msg.usageId === 'uB') {
          bStarted.resolve()
          await new Promise(resolve => setTimeout(resolve, 25))
          bFinished = true
          return true
        }
        await bStarted.promise
        throw new Error('unexpected fatal bug')
      },
      inspectMissedClaim: async () => null,
      isRetryableError: () => false,
    })).rejects.toThrow('unexpected fatal bug')

    expect(bFinished).toBe(true)
    expect(mB.acked).toBe(1)
    expect(mA.acked).toBe(0)
  })
})

describe('usage registration retry queue scheduling (#306)', () => {
  type RecordedUsageMsg = QueueMessageLike<UsageRecordRetryMessage> & {
    acked: number
    retries: Array<number | undefined>
  }

  function makeUsageMsg(body: unknown, id: string, attempts = 1): RecordedUsageMsg {
    const msg: RecordedUsageMsg = {
      id,
      attempts,
      body: body as UsageRecordRetryMessage,
      acked: 0,
      retries: [],
      ack() { msg.acked++ },
      retry(options?: { delaySeconds?: number }) { msg.retries.push(options?.delaySeconds) },
    }
    return msg
  }

  const basePaidBody: UsageRecordRetryMessage = {
    version: 1,
    kind: 'paid',
    usageId: 'usage-paid-1',
    subject: 'feishu:u1',
    model: 'gpt-5.6-sol',
    receiptId: 'jz-receipt-1',
    billingTier: 'paid',
    modelCallId: '4f4666b0-d5b8-4d5b-9c87-9c58f829f9d4',
    recordedAt: 1_700_000_000_000,
    enqueuedAt: 1_700_000_001_000,
  }

  it('validates queue names, retry message schema, and ~3h cumulative backoff delays', () => {
    expect(isUsageRecordRetryQueue('storyflow-usage-record-retry')).toBe(true)
    expect(isUsageRecordRetryQueue('storyflow-usage-record-retry-staging')).toBe(true)
    expect(isUsageRecordRetryQueue('storyflow-payment-dispatch')).toBe(false)
    expect(isUsageRecordRetryQueue('storyflow-payment-dispatch-staging')).toBe(false)

    expect(normalizeUsageRecordRetryMessage(basePaidBody)).toEqual(basePaidBody)
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, model: 'qwen3:32b' })).toEqual({
      ...basePaidBody,
      model: 'qwen3:32b',
    })
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, model: 'claude-3-5-sonnet@20241022' })).toEqual({
      ...basePaidBody,
      model: 'claude-3-5-sonnet@20241022',
    })
    expect(normalizeUsageRecordRetryMessage({
      ...basePaidBody,
      kind: 'uncharged',
      billingTier: 'free',
      receiptId: null,
      modelCallId: 'invalid-uuid',
      logReceiptId: 'jz-log-only',
    })).toEqual({
      ...basePaidBody,
      kind: 'uncharged',
      billingTier: 'free',
      receiptId: null,
      modelCallId: null,
      logReceiptId: 'jz-log-only',
    })

    // Reject malformed payloads, tier mismatches, invalid IDs, and control characters.
    expect(normalizeUsageRecordRetryMessage(null)).toBeNull()
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, version: 2 })).toBeNull()
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, kind: 'paid', billingTier: 'free' })).toBeNull()
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, kind: 'uncharged', billingTier: 'paid' })).toBeNull()
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, usageId: '../bad' })).toBeNull()
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, receiptId: '../bad' })).toBeNull()
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, receiptId: '' })).toBeNull()
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, subject: 'feishu:u1\nline2' })).toBeNull()
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, model: '' })).toBeNull()
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, model: 'bad\nmodel' })).toBeNull()
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, model: 'm'.repeat(257) })).toBeNull()
    expect(normalizeUsageRecordRetryMessage({ ...basePaidBody, recordedAt: -1 })).toBeNull()

    expect(Array.from({ length: 11 }, (_, i) => usageRecordRetryDelaySeconds(i + 1))).toEqual([
      ...USAGE_RECORD_RETRY_DELAYS_SECONDS,
      USAGE_RECORD_RETRY_DELAYS_SECONDS[USAGE_RECORD_RETRY_DELAYS_SECONDS.length - 1]!,
    ])
    const cumulativeSeconds = USAGE_RECORD_RETRY_DELAYS_SECONDS.reduce((sum, s) => sum + s, 0)
    expect(cumulativeSeconds).toBeGreaterThanOrEqual(2.5 * 3600)
  })

  it('deduplicates identical batch messages, acks malformed/non-retryable items, and yields on D1 overload while giving final attempts a try', async () => {
    const errSpy = spyOn(console, 'error').mockImplementation(() => {})
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = spyOn(console, 'log').mockImplementation(() => {})
    try {
      // 1. Batch deduplication + malformed message isolation (preserving safe reconciliation fields only).
      const replayed: string[] = []
      const bad = makeUsageMsg({
        version: 99,
        usageId: 'usage-bad-1',
        receiptId: 'jz-bad-1',
        modelCallId: '4f4666b0-d5b8-4d5b-9c87-9c58f829f9d4',
        model: 'secret\npayload-never-log',
      }, 'bad-1')
      const dup1 = makeUsageMsg(basePaidBody, 'dup-1', 1)
      const dup2 = makeUsageMsg(basePaidBody, 'dup-2', 1)
      await runUsageRecordRetryBatch(
        { queue: 'storyflow-usage-record-retry', messages: [bad, dup1, dup2] },
        {
          replay: async msg => {
            replayed.push(msg.usageId)
            return { outcome: 'recorded', status: 'pending' }
          },
          isRetryableD1Error,
          isNonRetryableSqliteError,
        },
      )
      expect(bad.acked).toBe(1)
      expect(dup1.acked).toBe(1)
      expect(dup2.acked).toBe(1)
      expect(replayed).toEqual(['usage-paid-1'])
      expect(errSpy).toHaveBeenCalledWith({
        error: 'wallet_usage_record_retry_invalid_message',
        message_id: 'bad-1',
        attempts: 1,
        usage_id: 'usage-bad-1',
        receipt_id: 'jz-bad-1',
        model_call_id: '4f4666b0-d5b8-4d5b-9c87-9c58f829f9d4',
      })
      expect(JSON.stringify(errSpy.mock.calls)).not.toContain('payload-never-log')

      // 1b. Expired late-headers replay outcome acks cleanly with warning and zero retries.
      warnSpy.mockClear()
      const expiredMsg = makeUsageMsg({ ...basePaidBody, usageId: 'usage-late-1' }, 'late-1', 1)
      await runUsageRecordRetryBatch(
        { queue: 'storyflow-usage-record-retry', messages: [expiredMsg] },
        {
          replay: async () => ({ outcome: 'expired', status: 'unconfirmed' }),
          isRetryableD1Error,
          isNonRetryableSqliteError,
        },
      )
      expect(expiredMsg.acked).toBe(1)
      expect(expiredMsg.retries).toEqual([])
      expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({
        event: 'wallet_usage_record_retry_expired',
        usage_id: 'usage-late-1',
        status: 'unconfirmed',
        reason: 'late_headers',
      }))

      // 2. Non-retryable SQLite error acks without blocking later messages; never leaks raw SQL message.
      errSpy.mockClear()
      const sqliteMsg = makeUsageMsg({ ...basePaidBody, usageId: 'usage-sqlite' }, 'sql-1')
      const okAfter = makeUsageMsg({ ...basePaidBody, usageId: 'usage-ok-after' }, 'ok-2')
      const calledOrder: string[] = []
      await runUsageRecordRetryBatch(
        { queue: 'storyflow-usage-record-retry', messages: [sqliteMsg, okAfter] },
        {
          replay: async msg => {
            calledOrder.push(msg.usageId)
            if (msg.usageId === 'usage-sqlite') {
              throw new Error('SQLITE_CONSTRAINT: secret-payload-never-log')
            }
            return { outcome: 'already_recorded', status: 'settled' }
          },
          isRetryableD1Error,
          isNonRetryableSqliteError,
        },
      )
      expect(calledOrder).toEqual(['usage-sqlite', 'usage-ok-after'])
      expect(sqliteMsg.acked).toBe(1)
      expect(sqliteMsg.retries).toEqual([])
      expect(okAfter.acked).toBe(1)
      expect(JSON.stringify(errSpy.mock.calls)).not.toContain('secret-payload-never-log')
      expect(errSpy).toHaveBeenCalledWith(expect.objectContaining({
        error: 'wallet_usage_record_retry_failed',
        usage_id: 'usage-sqlite',
        reason: 'sqlite_error',
      }))

      // 3. Transient D1 overload retries current item, yields non-final sibling without hitting D1,
      //    still tries a final-attempt item, and logs sanitized exhaustion on final failure.
      errSpy.mockClear()
      warnSpy.mockClear()
      const m1 = makeUsageMsg({ ...basePaidBody, usageId: 'usage-ov-1' }, 'ov-1', 1)
      const m1Dup = makeUsageMsg({ ...basePaidBody, usageId: 'usage-ov-1' }, 'ov-1-dup', 1)
      const m2 = makeUsageMsg({ ...basePaidBody, usageId: 'usage-ov-2' }, 'ov-2', 2)
      const mFinal = makeUsageMsg({ ...basePaidBody, usageId: 'usage-ov-final' }, 'ov-final', USAGE_RECORD_RETRY_MAX_RETRIES + 1)
      const overloadCalls: string[] = []
      await runUsageRecordRetryBatch(
        { queue: 'storyflow-usage-record-retry', messages: [m1, m1Dup, m2, mFinal] },
        {
          replay: async msg => {
            overloadCalls.push(msg.usageId)
            throw new Error('D1_ERROR: D1 DB is overloaded sensitive-d1-detail')
          },
          isRetryableD1Error,
          isNonRetryableSqliteError,
        },
      )
      expect(overloadCalls).toEqual(['usage-ov-1', 'usage-ov-final'])
      expect(m1.retries).toEqual([10])
      expect(m1Dup.acked).toBe(1) // duplicate acked so retries do not amplify
      expect(m1Dup.retries).toEqual([])
      expect(m2.retries).toEqual([30])
      expect(mFinal.retries).toEqual([3600])
      expect(errSpy).toHaveBeenCalledWith(expect.objectContaining({
        error: 'wallet_usage_record_retry_exhausted',
        usage_id: 'usage-ov-final',
        receipt_id: 'jz-receipt-1',
        user: 'feishu:u1',
        attempts: USAGE_RECORD_RETRY_MAX_RETRIES + 1,
        reason: 'transient_d1',
      }))
      expect(JSON.stringify([errSpy.mock.calls, warnSpy.mock.calls])).not.toContain('sensitive-d1-detail')
    } finally {
      errSpy.mockRestore()
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })
})

// Use Node for the Miniflare/undici transport, as in managed-access.test.ts.
async function runMiniflareAcceptance(entryFile: string, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  try {
    const runner = join(directory, 'acceptance.mjs')
    await build({
      entryPoints: [new URL(entryFile, import.meta.url).pathname], outfile: runner,
      bundle: true, format: 'esm', platform: 'node',
      plugins: [{ name: 'native-miniflare', setup(builder) {
        builder.onResolve({ filter: /^miniflare$/ }, () => ({ path: import.meta.resolve('miniflare').replace('file://', ''), external: true }))
      } }],
    })
    await Promise.all([
      ['./worker.ts', 'broker.js'],
      ['../../model-gateway-worker/src/index.ts', 'model.js'],
    ].map(([entry, name]) => build({
      entryPoints: [new URL(entry!, import.meta.url).pathname], outfile: join(directory, name!),
      bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'],
    })))
    const result = Bun.spawnSync(['node', runner, new URL('..', import.meta.url).pathname, directory], { stdout: 'pipe', stderr: 'pipe' })
    const output = result.stdout.toString() + result.stderr.toString()
    if (result.exitCode !== 0) throw new Error(output)
    return output
  } finally { await rm(directory, { recursive: true, force: true }) }
}

test('direct wallet invoices exact usage and reconciles uncertain debits without replay', async () => {
  await runMiniflareAcceptance('./billing.integration.ts', 'storyflow-wallet-')
}, 30_000)

test('event-driven payment dispatch queue serializes per account, caps concurrency, and falls back to cron without replay', async () => {
  const output = await runMiniflareAcceptance('./payment-dispatch.integration.ts', 'storyflow-payment-dispatch-')
  const latencyLine = output.split('\n').find(line => line.startsWith('LOCAL_QUEUE_DISPATCH_LATENCY_MS='))
  expect(latencyLine).toBeDefined()
  console.log(latencyLine)
}, 90_000)

test('usage registration retry queue recovers paid and uncharged failures idempotently without replaying model calls or payments', async () => {
  await runMiniflareAcceptance('./usage-record-retry.integration.ts', 'storyflow-usage-retry-')
}, 90_000)
