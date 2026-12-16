// input: A real Electron process whose main module fails on import
// output: The startup receipt in a fresh application data root
// pos: Regression guard for profile selection before the Product Host loads

import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSync } from 'esbuild'

test('a main-module failure writes only to the named Electron profile', () => {
  const root = mkdtempSync(join(tmpdir(), 'storyflow-entry-'))
  try {
    // Start from the scoped package name and redirect appData before Electron
    // resolves userData for the first time. --user-data-dir would mask this bug.
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@craft-agent/electron', main: 'main.cjs' }))
    const entry = readFileSync(new URL('../entry.ts', import.meta.url), 'utf8')
    buildSync({
      stdin: {
        contents: entry.replace("import('./index')", "Promise.reject(new Error('test failure'))"),
        loader: 'ts', resolveDir: join(import.meta.dir, '..'),
      },
      banner: { js: "require('electron').app.setPath('appData', __dirname)" },
      bundle: true, platform: 'node', external: ['electron'], outfile: join(root, 'main.cjs'),
    })
    const env: NodeJS.ProcessEnv = { ...process.env, CRAFT_APP_NAME: '', CRAFT_HEADLESS: '1' }
    delete env.ELECTRON_RUN_AS_NODE
    const args = process.platform === 'linux' ? ['--no-sandbox', root] : [root]
    const result = spawnSync(require('electron') as string, args, { env, encoding: 'utf8', timeout: 15_000 })
    expect(result.status, result.stderr).toBe(1)
    expect(existsSync(join(root, '@craft-agent', 'electron'))).toBe(false)
    const receipt = readFileSync(join(root, 'Storyflow', 'logs', 'startup.jsonl'), 'utf8')
    expect(JSON.parse(receipt).stage).toBe('main-module')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)
