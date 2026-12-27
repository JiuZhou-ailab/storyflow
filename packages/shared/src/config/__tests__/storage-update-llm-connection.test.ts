// input: Isolated persisted configs and shared LLM connection storage operations
// output: Regression coverage for connection updates and remembered model selections
// pos: Storage-level contract tests for global LLM connection preferences

import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'

const STORAGE_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', 'storage.ts')).href

/**
 * Create isolated config dir with a root config containing the given connections.
 * Returns paths needed by tests plus a runner to call updateLlmConnection in a subprocess.
 */
function setup(llmConnections: any[]) {
  const configDir = mkdtempSync(join(tmpdir(), 'craft-agent-config-'))
  const workspaceRoot = join(configDir, 'workspaces', 'my-workspace')
  mkdirSync(workspaceRoot, { recursive: true })

  writeFileSync(
    join(workspaceRoot, 'config.json'),
    JSON.stringify({
      id: 'ws-config-1',
      name: 'My Workspace',
      slug: 'my-workspace',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }, null, 2),
    'utf-8',
  )

  const configPath = join(configDir, 'config.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      workspaces: [{ id: 'ws-1', name: 'My Workspace', rootPath: workspaceRoot, createdAt: Date.now() }],
      activeWorkspaceId: 'ws-1',
      activeSessionId: null,
      defaultLlmConnection: llmConnections[0]?.slug ?? null,
      llmConnections,
    }, null, 2),
    'utf-8',
  )

  function runUpdate(slug: string, updates: Record<string, unknown>, undefinedKeys: string[] = []): boolean {
    const updatesJson = JSON.stringify(updates)
    const run = Bun.spawnSync([
      process.execPath,
      '--eval',
      `import { updateLlmConnection } from '${STORAGE_MODULE_PATH}'; const updates = ${updatesJson}; for (const key of ${JSON.stringify(undefinedKeys)}) updates[key] = undefined; const ok = updateLlmConnection(${JSON.stringify(slug)}, updates); process.exit(ok ? 0 : 1);`,
    ], {
      env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (run.exitCode !== 0 && run.stderr.toString().trim()) {
      throw new Error(`update subprocess failed:\n${run.stderr.toString()}`)
    }
    return run.exitCode === 0
  }

  function runSetDefaultSelection(slug: string, model: string): boolean {
    const run = Bun.spawnSync([
      process.execPath,
      '--eval',
      `import { setDefaultLlmSelection } from '${STORAGE_MODULE_PATH}'; const ok = setDefaultLlmSelection(${JSON.stringify(slug)}, ${JSON.stringify(model)}); process.exit(ok ? 0 : 1);`,
    ], {
      env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (run.exitCode !== 0 && run.stderr.toString().trim()) {
      throw new Error(`selection subprocess failed:\n${run.stderr.toString()}`)
    }
    return run.exitCode === 0
  }

  function readConfig(): any {
    return JSON.parse(readFileSync(configPath, 'utf-8'))
  }

  function readConnection(slug: string): any {
    const config = readConfig()
    return config.llmConnections.find((c: any) => c.slug === slug)
  }

  function configMtimeNs(): bigint {
    return statSync(configPath, { bigint: true }).mtimeNs
  }

  return { configDir, configPath, runUpdate, runSetDefaultSelection, readConfig, readConnection, configMtimeNs }
}

function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    slug: 'custom-compat',
    name: 'My Custom Endpoint',
    providerType: 'pi_compat',
    authType: 'api_key_with_endpoint',
    createdAt: Date.now(),
    baseUrl: 'http://localhost:8085',
    piAuthProvider: 'anthropic',
    ...overrides,
  }
}

describe('updateLlmConnection – customEndpoint', () => {
  it('restores explicitly absent optional metadata during a snapshot rollback', () => {
    const { runUpdate, readConnection } = setup([makeConnection({
      baseUrl: 'https://example.test/v1',
      models: ['model-a'],
      defaultModel: 'model-a',
      customEndpoint: { api: 'openai-completions' },
      hidden: true,
    })])

    expect(runUpdate('custom-compat', {}, ['baseUrl', 'models', 'defaultModel', 'customEndpoint', 'hidden'])).toBe(true)

    const connection = readConnection('custom-compat')
    expect(connection.baseUrl).toBeUndefined()
    expect(connection.models).toBeUndefined()
    expect(connection.defaultModel).toBeUndefined()
    expect(connection.customEndpoint).toBeUndefined()
    expect(connection.hidden).toBeUndefined()
  })

  it('does not rewrite config when the persisted connection is unchanged', () => {
    const models = [
      { id: 'model-a', name: 'Model A', contextWindow: 128_000, maxTokens: 8192 },
      { id: 'model-b', name: 'Model B', contextWindow: 64_000, maxTokens: 4096 },
    ]
    const { runUpdate, configMtimeNs } = setup([makeConnection({ models })])
    const before = configMtimeNs()

    expect(runUpdate('custom-compat', {
      models: [
        { maxTokens: 8192, contextWindow: 128_000, name: 'Model A', id: 'model-a' },
        { maxTokens: 4096, contextWindow: 64_000, name: 'Model B', id: 'model-b' },
      ],
    })).toBe(true)
    expect(configMtimeNs()).toBe(before)
  })

  it('persists model priority when the same models are reordered', () => {
    const models = [{ id: 'model-a' }, { id: 'model-b' }]
    const { runUpdate, readConnection } = setup([makeConnection({ models })])

    expect(runUpdate('custom-compat', { models: [...models].reverse() })).toBe(true)
    expect(readConnection('custom-compat').models.map((model: { id: string }) => model.id))
      .toEqual(['model-b', 'model-a'])
  })

  it('preserves customEndpoint when provided in updates', () => {
    const { runUpdate, readConnection } = setup([makeConnection()])
    const customEndpoint = { api: 'anthropic-messages' }

    const ok = runUpdate('custom-compat', { customEndpoint })
    expect(ok).toBe(true)

    const conn = readConnection('custom-compat')
    expect(conn.customEndpoint).toEqual(customEndpoint)
  })

  it('preserves existing customEndpoint when updates do not include it', () => {
    const customEndpoint = { api: 'openai-completions' }
    const { runUpdate, readConnection } = setup([makeConnection({ customEndpoint })])

    // Update an unrelated field
    const ok = runUpdate('custom-compat', { name: 'Renamed Endpoint' })
    expect(ok).toBe(true)

    const conn = readConnection('custom-compat')
    expect(conn.customEndpoint).toEqual(customEndpoint)
    expect(conn.name).toBe('Renamed Endpoint')
  })

  it('overwrites customEndpoint protocol when updated', () => {
    const { runUpdate, readConnection } = setup([
      makeConnection({ customEndpoint: { api: 'openai-completions' } }),
    ])

    const ok = runUpdate('custom-compat', { customEndpoint: { api: 'anthropic-messages' } })
    expect(ok).toBe(true)

    const conn = readConnection('custom-compat')
    expect(conn.customEndpoint).toEqual({ api: 'anthropic-messages' })
  })

  it('preserves hidden managed metadata when updates do not include it', () => {
    const { runUpdate, readConnection } = setup([
      makeConnection({
        hidden: true,
        managed: true,
        source: 'builtin',
      }),
    ])

    const ok = runUpdate('custom-compat', { name: 'Renamed Endpoint' })
    expect(ok).toBe(true)

    const conn = readConnection('custom-compat')
    expect(conn.hidden).toBe(true)
    expect(conn.managed).toBe(true)
    expect(conn.source).toBe('builtin')
  })
})

describe('setDefaultLlmSelection', () => {
  it('remembers the selected connection and model for future sessions', () => {
    const first = makeConnection({
      slug: 'first',
      models: ['model-a'],
      defaultModel: 'model-a',
    })
    const second = makeConnection({
      slug: 'second',
      models: ['model-b', 'model-c'],
      defaultModel: 'model-b',
    })
    const { runSetDefaultSelection, readConfig } = setup([first, second])

    expect(runSetDefaultSelection('second', 'model-c')).toBe(true)

    const config = readConfig()
    expect(config.defaultLlmConnection).toBe('second')
    expect(config.llmConnections.find((connection: any) => connection.slug === 'second')?.defaultModel).toBe('model-c')
  })
})

it('persists a managed fallback preference through unrelated connection updates', () => {
  const state = setup([{ slug: 'storyflow-managed-deepseek', name: 'DeepSeek', providerType: 'pi_compat', authType: 'api_key', createdAt: 1 }])
  expect(state.runUpdate('storyflow-managed-deepseek', { autoFallback: false })).toBe(true)
  expect(state.runUpdate('storyflow-managed-deepseek', { name: 'DeepSeek managed' })).toBe(true)
  expect(state.readConnection('storyflow-managed-deepseek').autoFallback).toBe(false)
})
