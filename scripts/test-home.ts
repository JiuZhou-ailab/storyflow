// input: The bun test process, before it loads any test file
// output: A throwaway home directory for the tests and every process they start, removed after the last test
// pos: Preload referenced by the root and package bunfig.toml files; Bun reads bunfig.toml from the current directory only

import { afterAll, mock } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import { join } from 'node:path'

const home = realpathSync(mkdtempSync(join(os.tmpdir(), 'storyflow-test-home-')))
afterAll(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }))

process.env.HOME = home
process.env.USERPROFILE = home
// Inherited overrides would point tests back at real data; without them both paths default to the home above.
delete process.env.CRAFT_CONFIG_DIR
delete process.env.PI_CODING_AGENT_DIR

// Bun fixes homedir() and the default environment of Bun.spawn() at startup, so changing process.env is not enough:
// ~/.craft-agent/docs and other paths built from homedir() would still be the real ones.
const homedir = () => home
const isolatedOs = { ...os, homedir }
mock.module('os', () => ({ ...isolatedOs, default: isolatedOs }))
mock.module('node:os', () => ({ ...isolatedOs, default: isolatedOs }))
createRequire(import.meta.url)('node:os').homedir = homedir

const { spawn, spawnSync } = Bun
const withEnv = (original: (...args: any[]) => any) => (command: any, options?: any) => Array.isArray(command)
  ? original(command, { ...options, env: options?.env ?? process.env })
  : original({ ...command, env: command.env ?? process.env })
Object.assign(Bun, { spawn: withEnv(spawn), spawnSync: withEnv(spawnSync) })
