import { test } from 'bun:test'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
