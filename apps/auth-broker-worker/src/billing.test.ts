import { describe, expect, it, spyOn, test } from 'bun:test'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types'
import { isRetryableD1Error, withD1Retry } from './billing'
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

// Use Node for the Miniflare/undici transport, as in managed-access.test.ts.
test('direct wallet invoices exact usage and reconciles uncertain debits without replay', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'storyflow-wallet-'))
  try {
    const runner = join(directory, 'acceptance.mjs')
    await build({
      entryPoints: [new URL('./billing.integration.ts', import.meta.url).pathname], outfile: runner,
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
    if (result.exitCode !== 0) throw new Error(result.stdout.toString() + result.stderr.toString())
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 30_000)
