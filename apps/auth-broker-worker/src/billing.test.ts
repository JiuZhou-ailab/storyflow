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
  isRetryableD1Error,
  resolvePaymentDispatchConcurrency,
  resolveWorkerPaymentConcurrency,
  walletRequest,
  withD1Retry,
  type PaymentDispatchMessage,
  type QueueMessageLike,
} from './billing'
import {
  normalizePaymentDispatchMessage,
  paymentDispatchRetryDelaySeconds,
  runPaymentDispatchBatch,
} from './payment-dispatch'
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

  it('rejects invalid caller-provided admission IDs before D1 or Jumeng without logging the raw ID', async () => {
    let dbCalls = 0
    const env = walletEnv(() => { dbCalls++; return { user_id: userId, debt: 0 } })
    await checkLogs(async () => {
      const result = await admitBilling(env, { subject, model: 'test', id: `invalid/${sensitive}` }, async () => {
        throw new Error('Jumeng must not be called for invalid admission IDs')
      })
      expect(result).toEqual({ code: 'wallet_unavailable' })
      expect(dbCalls).toBe(0)
    }, [])
  })
})

describe('walletProvider deduct receipt traceId resolution', () => {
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

  it('confirms debit from x-trace-id header (case-insensitive, trimmed) when body.traceId is absent or blank', async () => {
    const metrics: Array<{ blobs?: unknown[]; doubles?: number[] }> = []
    const lowerHeader = createProvider(() => Response.json(
      { code: '0', msg: 'success', result: { amount: 2, balance: 38, operation: 'deduct' } },
      { headers: { 'x-trace-id': '  hdr-trace-lower  ', 'x-jz-logid': 'jz-log-ignored' } },
    ), metrics)
    expect(await lowerHeader.deduct(7, 2, 'local-req-1', 'feishu:u1')).toEqual({
      status: 'confirmed',
      amount: 2,
      balance: 38,
      traceId: 'hdr-trace-lower',
    })
    expect(metrics.at(-1)?.blobs?.[0]).toBe('jumeng_api')
    expect(metrics.at(-1)?.blobs?.[2]).toBe('ok')

    const mixedCaseHeader = createProvider(() => Response.json(
      { code: '0', msg: 'success', traceId: '   ', result: { amount: 1, balance: 37, operation: 'deduct' } },
      { headers: { 'X-Trace-Id': '\thdr-trace-mixed\n' } },
    ))
    expect(await mixedCaseHeader.deduct(7, 2, 'local-req-2')).toEqual({
      status: 'confirmed',
      amount: 1,
      balance: 37,
      traceId: 'hdr-trace-mixed',
    })

    const nullBodyTrace = createProvider(() => Response.json(
      { code: 0, traceId: null, result: { userId: 7, amount: 2, balance: 35, operation: 'deduct' } },
      { headers: { 'X-TRACE-ID': 'hdr-trace-upper' } },
    ))
    expect(await nullBodyTrace.deduct(7, 2, 'local-req-3')).toEqual({
      status: 'confirmed',
      amount: 2,
      balance: 35,
      traceId: 'hdr-trace-upper',
    })
  })

  it('prefers trimmed body.traceId when both body and x-trace-id header are present', async () => {
    const provider = createProvider(() => Response.json(
      { code: '0', msg: 'success', traceId: '  body-trace-123  ', result: { amount: 2, balance: 38, operation: 'deduct' } },
      { headers: { 'x-trace-id': 'hdr-trace-ignored' } },
    ))
    expect(await provider.deduct(7, 2, 'local-req-both')).toEqual({
      status: 'confirmed',
      amount: 2,
      balance: 38,
      traceId: 'body-trace-123',
    })
  })

  it('rejects as Unverified Jumeng debit when traceId is missing or whitespace-only in both body and header', async () => {
    const cases: Array<{ label: string; response: () => Response }> = [
      {
        label: 'neither body.traceId nor x-trace-id header',
        response: () => Response.json({ code: '0', msg: 'success', result: { amount: 2, balance: 38, operation: 'deduct' } }),
      },
      {
        label: 'only x-jz-logid header without x-trace-id',
        response: () => Response.json(
          { code: '0', msg: 'success', result: { amount: 2, balance: 38, operation: 'deduct' } },
          { headers: { 'x-jz-logid': 'jz-log-only' } },
        ),
      },
      {
        label: 'whitespace-only body.traceId and missing header',
        response: () => Response.json({ code: '0', traceId: '   ', result: { amount: 2, balance: 38, operation: 'deduct' } }),
      },
      {
        label: 'missing body.traceId and whitespace-only x-trace-id header',
        response: () => Response.json(
          { code: '0', result: { amount: 2, balance: 38, operation: 'deduct' } },
          { headers: { 'x-trace-id': '  \t  ' } },
        ),
      },
      {
        label: 'whitespace-only in both body.traceId and x-trace-id header',
        response: () => Response.json(
          { code: '0', traceId: '\t ', result: { amount: 2, balance: 38, operation: 'deduct' } },
          { headers: { 'X-Trace-Id': '   ' } },
        ),
      },
    ]

    for (const { label, response } of cases) {
      const metrics: Array<{ blobs?: unknown[]; doubles?: number[] }> = []
      const provider = createProvider(response, metrics)
      await expect(provider.deduct(7, 2, 'local-req-never-substitute', 'feishu:u1'), label)
        .rejects.toMatchObject({ message: 'Unverified Jumeng debit', httpStatus: 200 })
      expect(metrics.at(-1)?.blobs?.[0], label).toBe('jumeng_api')
      expect(metrics.at(-1)?.blobs?.[2], label).toBe('unavailable')
      expect(metrics.at(-1)?.blobs?.[7], label).toBe('Unverified Jumeng debit')
    }
  })

  it('preserves existing insufficient balance and debit validation invariants with x-trace-id header', async () => {
    const insufficient = createProvider(() => Response.json(
      { code: '500', msg: 'point balance is insufficient' },
      { headers: { 'x-trace-id': 'hdr-insufficient' } },
    ))
    expect(await insufficient.deduct(7, 2, 'req-insuff')).toEqual({ status: 'insufficient' })

    const invalidCases: Array<() => Response> = [
      () => Response.json({ code: '1', result: { amount: 2, balance: 38, operation: 'deduct' } }, { headers: { 'x-trace-id': 'hdr-1' } }),
      () => Response.json({ code: '0', result: { amount: 2, balance: 38, operation: 'grant' } }, { headers: { 'x-trace-id': 'hdr-2' } }),
      () => Response.json({ code: '0', result: { amount: 0, balance: 38, operation: 'deduct' } }, { headers: { 'x-trace-id': 'hdr-3' } }),
      () => Response.json({ code: '0', result: { amount: 3, balance: 38, operation: 'deduct' } }, { headers: { 'x-trace-id': 'hdr-4' } }),
      () => Response.json({ code: '0', result: { userId: 8, amount: 2, balance: 38, operation: 'deduct' } }, { headers: { 'x-trace-id': 'hdr-5' } }),
    ]
    for (const makeResponse of invalidCases) {
      const provider = createProvider(makeResponse)
      await expect(provider.deduct(7, 2, 'req-invalid')).rejects.toThrow('Unverified Jumeng debit')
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
