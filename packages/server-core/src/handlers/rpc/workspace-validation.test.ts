// input: Validation RPCs against an isolated Host with two registered Projects
// output: Selection, registration ownership and directory cleanup assertions
// pos: Server-side lifecycle regression coverage for craft-cli --validate-server

import { expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runIsolatedJson } from '../../sessions/isolated-test-runner'

it('releases only validation-owned registrations and preserves the active second Project', () => {
  const parent = mkdtempSync(join(tmpdir(), 'storyflow-validation-'))
  try {
    const configDir = join(parent, 'host')
    mkdirSync(configDir)
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [], activeWorkspaceId: null, activeSessionId: null,
    }))
    const result = runIsolatedJson(configDir, 'VALIDATION_RESULT', `
      import { SessionManager } from '${pathToFileURL(join(import.meta.dir, '../../sessions/SessionManager.ts')).href}'
      import { registerWorkspaceCoreHandlers } from '${pathToFileURL(join(import.meta.dir, 'workspace.ts')).href}'
      import { existsSync, readFileSync } from 'node:fs'
      import { join } from 'node:path'
      import assert from 'node:assert/strict'
      import { ensureConfigDefaults } from '${pathToFileURL(join(import.meta.dir, '../../../../shared/src/config/storage.ts')).href}'
      ensureConfigDefaults()
      const manager = new SessionManager()
      manager.waitForInit = async () => {}
      manager.setupConfigWatcher = () => {}
      const handlers = new Map()
      registerWorkspaceCoreHandlers({ handle: (name, fn) => handlers.set(name, fn) }, { sessionManager: manager })
      const begin = handlers.get('workspaces:beginValidation')
      const end = handlers.get('workspaces:endValidation')
      const client = { clientId: 'cli' }
      const dir = ${JSON.stringify(parent)}
      const config = () => JSON.parse(readFileSync(join(dir, 'host/config.json'), 'utf8'))
      const first = await manager.registerProject('First', join(dir, 'first'))
      const second = await manager.registerProject('Second', join(dir, 'second'))
      const before = config().workspaces
      const check = () => {
        assert.equal(config().activeWorkspaceId, second.id)
        assert.deepEqual(config().workspaces, before)
      }
      const temp = await begin(client)
      assert.equal(temp.registered, true)
      await end({ clientId: 'other' })
      assert.equal(config().activeWorkspaceId, second.id)
      assert.equal(config().workspaces.length, 3)
      await end(client)
      assert.equal(existsSync(temp.rootPath), false)
      check()
      const existing = await begin(client, first.rootPath)
      assert.equal(existing.registered, false)
      await end(client)
      check()
      const explicit = await begin(client, join(dir, 'explicit'))
      await end(client)
      assert.equal(existsSync(explicit.rootPath), true)
      check()
      manager.setupConfigWatcher = () => { throw new Error('watcher failed') }
      await assert.rejects(begin(client), /watcher failed/)
      check()
      manager.cleanup()
      console.log('VALIDATION_RESULT=true')
    `)
    expect(result).toBe(true)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
}, 30000)
