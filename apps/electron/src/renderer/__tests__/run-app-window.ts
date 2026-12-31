import { expect } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer boundaries, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []

const electronDir = resolve(import.meta.dir, '../../..')
const shims = resolve(electronDir, '../webui/src/shims')

const buildScript = (outfile: string) => `
import { build } from 'esbuild'
import { builtinModules } from 'node:module'
const assets = ['png', 'svg', 'gif', 'jpg', 'webp', 'css', 'ttf', 'woff', 'woff2', 'pdf', 'mp3', 'wav']
await build({
  entryPoints: [${JSON.stringify(join(import.meta.dir, 'draft-delivery.harness.tsx'))}],
  outfile: ${JSON.stringify(outfile)},
  tsconfig: ${JSON.stringify(join(electronDir, 'tsconfig.json'))},
  bundle: true, platform: 'browser', format: 'iife', logLevel: 'error',
  loader: Object.fromEntries(assets.map(extension => ['.' + extension, 'empty'])),
  // Vite expands import.meta.glob; the bundled themes it finds are irrelevant here.
  define: { 'import.meta.glob': 'noBundledFiles' },
  banner: { js: 'const noBundledFiles = () => ({});' },
  plugins: [{
    name: 'browser-shims',
    setup(build) {
      build.onResolve({ filter: /\\?url$/ }, () => ({ path: 'url', namespace: 'stub' }))
      build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default ""' }))
      build.onResolve({ filter: /^(node:)?[a-z_]+(\\/promises)?$/ }, ({ path }) => {
        const name = path.replace('node:', '')
        if (!builtinModules.includes(name)) return
        return { path: ${JSON.stringify(shims)} + (name === 'fs/promises' ? '/fs-promises.ts' : '/node-builtins.ts') }
      })
    },
  }],
})
`

export async function runAppWindow(mainScript: (dir: string) => string) {
  const dir = await mkdtemp(join(tmpdir(), 'draft-delivery-ui-'))
  try {
    // A one-shot build avoids esbuild's shared Node subprocess pipes under Bun.
    const bundle = Bun.spawnSync([process.execPath, '-e', buildScript(join(dir, 'bundle.js'))], {
      cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe', timeout: 30_000,
    })
    expect(bundle.exitCode, `esbuild ${bundle.signalCode ?? ''}\n${bundle.stderr.toString()}`).toBe(0)
    await writeFile(join(dir, 'index.html'),
      '<!DOCTYPE html><meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>')
    await writeFile(join(dir, 'main.cjs'), mainScript(dir))

    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    // Other suites mock electron globally; resolve its binary in a fresh Bun process.
    const binary = Bun.spawnSync([process.execPath, '-e', "process.stdout.write(require('electron'))"])
    expect(binary.exitCode, binary.stderr.toString()).toBe(0)
    const child = Bun.spawn([binary.stdout.toString(), ...LINUX_CI_SANDBOX_ARGS, join(dir, 'main.cjs')], {
      env, stdout: 'pipe', stderr: 'pipe',
    })
    const timer = setTimeout(() => child.kill(), 120_000)
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    clearTimeout(timer)
    expect(exit, stderr).toBe(0)
    return JSON.parse(stdout.split('RESULT:')[1]!)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
