import { describe, expect, it, spyOn, test } from 'bun:test'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { walletProvider } from './wallet-provider'

describe('walletProvider deduct receipt is optional', () => {
  const baseEnv = {
    JUMENG_WALLET_BASE_URL: 'https://wallet.test',
    JUMENG_WALLET_INTERNAL_KEY: 'test',
    JUMENG_WALLET_DEDUCTION_TYPE: 'storyflow_topup',
  }

  function createProvider(handler: () => Response) {
    return walletProvider(baseEnv, async () => handler())!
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
    ]
    for (const { label, response, expected } of cases) {
      const provider = createProvider(response)
      expect(await provider.deduct(7, 2, 'local-req'), label).toEqual({ status: 'confirmed', ...expected, traceId: null })
    }
  })

  it('records the trimmed body.traceId when present, ignoring response headers', async () => {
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

  it('preserves existing insufficient balance, validation invariants, and 6500ms timeout', async () => {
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

    const timeout = spyOn(AbortSignal, 'timeout')
    try {
      const provider = createProvider(() => Response.json(
        { code: 0, result: { userId: 7, nickName: 'Author', balance: 1, operation: 'deduct', amount: 1 } },
        { headers: { 'x-trace-id': 'hdr-timeout' } },
      ))
      await provider.findUser('author')
      await provider.balance(7)
      await provider.deduct(7, 1, 'request')
      expect(timeout.mock.calls).toEqual([[6500], [6500], [6500]])
    } finally { timeout.mockRestore() }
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
}, 20_000)
