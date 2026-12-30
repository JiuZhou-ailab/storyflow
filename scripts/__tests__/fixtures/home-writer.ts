// input: The home directory seen by a bun test process
// output: Real config and docs writes from this process and from child processes, reported as one JSON line
// pos: Opened explicitly by test-home.test.ts; its name keeps it out of normal test discovery

import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ensureConfigDir } from '../../../packages/shared/src/config/storage.ts'

const STORAGE = join(import.meta.dir, '../../../packages/shared/src/config/storage.ts')
const CHILD = `
  const { ensureConfigDir } = await import(${JSON.stringify(STORAGE)})
  ensureConfigDir()
  console.log(require('node:os').homedir())
`

test('writes the default config directory', () => {
  ensureConfigDir()
  const command = [process.execPath, '--eval', CHILD]
  const children = [
    Bun.spawnSync(command),
    Bun.spawnSync({ cmd: command }),
    Bun.spawnSync(command, { env: { ...process.env, CRAFT_CONFIG_DIR: join(homedir(), 'other-config') } }),
  ]
  console.log(`HOME_WRITER=${JSON.stringify({
    home: homedir(),
    childHomes: children.map(child => child.stdout.toString().trim()),
    wroteDefaults: existsSync(join(homedir(), '.craft-agent', 'config-defaults.json')),
    wroteDocs: existsSync(join(homedir(), '.craft-agent', 'docs')),
  })}`)
})

test('fails on purpose', () => {
  expect('failure').toBe('reported')
})
