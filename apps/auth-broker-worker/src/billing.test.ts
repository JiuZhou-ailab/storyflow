import { describe, expect, it, spyOn, test } from 'bun:test'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { walletProvider } from './wallet-provider'

describe('walletProvider deduct receipt traceId resolution', () => {
  const baseEnv = {
    JUMENG_WALLET_BASE_URL: 'https://wallet.test',
    JUMENG_WALLET_INTERNAL_KEY: 'test',
    JUMENG_WALLET_DEDUCTION_TYPE: 'storyflow_topup',
  }

  function createProvider(handler: () => Response) {
    return walletProvider(baseEnv, async () => handler())!
  }

  it('confirms debit from x-trace-id header (case-insensitive, trimmed) when body.traceId is absent or blank', async () => {
    const lowerHeader = createProvider(() => Response.json(
      { code: '0', msg: 'success', result: { amount: 2, balance: 38, operation: 'deduct' } },
      { headers: { 'x-trace-id': '  hdr-trace-lower  ', 'x-jz-logid': 'jz-log-ignored' } },
    ))
    expect(await lowerHeader.deduct(7, 2, 'local-req-1')).toEqual({
      status: 'confirmed',
      amount: 2,
      balance: 38,
      traceId: 'hdr-trace-lower',
    })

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
      const provider = createProvider(response)
      await expect(provider.deduct(7, 2, 'local-req-never-substitute'), label)
        .rejects.toThrow('Unverified Jumeng debit')
    }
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
