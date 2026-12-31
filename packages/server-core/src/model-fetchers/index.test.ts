// input: Temporary persisted connections, credential resolvers, and provider catalog responses
// output: Regression coverage for managed model reconciliation and auth-specific credential lookup
// pos: Public ModelRefreshService contract tests

import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import {
  resolveModelRefreshCredentials,
} from './index'
import type { LlmConnection } from '@craft-agent/shared/config'

const MODEL_FETCHERS_MODULE_PATH = pathToFileURL(join(import.meta.dir, 'index.ts')).href

function setupModelRefreshConfigDir() {
  const configDir = mkdtempSync(join(tmpdir(), 'craft-model-refresh-'))
  const workspaceRoot = join(configDir, 'workspaces', 'workspace')
  mkdirSync(workspaceRoot, { recursive: true })

  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({
      workspaces: [{ id: 'ws-1', name: 'Workspace', rootPath: workspaceRoot, createdAt: Date.now() }],
      activeWorkspaceId: 'ws-1',
      activeSessionId: null,
      defaultLlmConnection: 'pi-api',
      llmConnections: [{
        slug: 'pi-api',
        name: 'Pi API',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'openai',
        createdAt: Date.now(),
      }],
    }, null, 2),
    'utf-8',
  )

  return configDir
}

function setupManagedModelRefreshConfigDir({ persistedModels = true, api = 'openai-responses' }: {
  persistedModels?: boolean
  api?: 'openai-responses' | 'openai-completions'
} = {}) {
  const configDir = mkdtempSync(join(tmpdir(), 'craft-managed-model-refresh-'))
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({
      workspaces: [],
      activeWorkspaceId: null,
      activeSessionId: null,
      defaultLlmConnection: 'storyflow-managed',
      llmConnections: [{
        slug: 'storyflow-managed',
        name: 'GPT (Responses)',
        providerType: 'pi_compat',
        authType: 'api_key_with_endpoint',
        baseUrl: 'https://model.example.com/v1',
        customEndpoint: { api },
        models: persistedModels ? [
          {
            id: 'gpt-6.1-sol',
            name: 'GPT-6.1 Sol',
            shortName: 'GPT',
            description: '',
            provider: 'pi',
            contextWindow: 131_072,
          },
          {
            id: 'gpt-5.6-sol',
            name: 'GPT-5.6 Sol',
            shortName: 'GPT',
            description: '',
            provider: 'pi',
            contextWindow: 131_072,
          },
          {
            id: 'retired-model',
            name: 'Retired Model',
            shortName: 'Retired',
            description: '',
            provider: 'pi',
            contextWindow: 131_072,
          },
        ] : [],
        ...(persistedModels ? { defaultModel: 'retired-model' } : {}),
        managed: true,
        source: 'builtin',
        createdAt: 0,
      }],
    }, null, 2),
    'utf-8',
  )
  return configDir
}

function runModelRefreshEval(configDir: string, code: string): string {
  const run = Bun.spawnSync([
    process.execPath,
    '--eval',
    `const { initModelRefreshService } = await import('${MODEL_FETCHERS_MODULE_PATH}'); ${code}`,
  ], {
    env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  if (run.exitCode !== 0) {
    throw new Error(`subprocess failed (exit ${run.exitCode})\nstderr:\n${run.stderr.toString()}`)
  }

  return run.stdout.toString().trim().split(/\r?\n/).at(-1) ?? ''
}

describe('ModelRefreshService credentials', () => {
  it('fences pending and late refreshes after Host stop', () => {
    const configDir = setupManagedModelRefreshConfigDir()
    const output = runModelRefreshEval(configDir, `
      const { getLlmConnection } = await import('@craft-agent/shared/config');
      const before = getLlmConnection('storyflow-managed').models;
      let release, entered;
      const started = new Promise(resolve => { entered = resolve; });
      const response = new Promise(resolve => { release = resolve; });
      let calls = 0;
      globalThis.fetch = async () => { calls++; entered(); return response; };
      const service = initModelRefreshService(async () => ({ apiKey: 'test' }));
      service.startAll();
      const pending = service.refreshNow('storyflow-managed');
      await started;
      service.stopAll();
      release(Response.json({ data: [] }));
      await pending;
      await service.refreshNow('storyflow-managed');
      console.log(JSON.stringify({ calls, preserved: JSON.stringify(before) === JSON.stringify(getLlmConnection('storyflow-managed').models) }));
    `)
    expect(JSON.parse(output)).toEqual({ calls: 1, preserved: true })
  })

  it('retains the previous catalog on malformed capability metadata, not as an empty success', () => {
    const configDir = setupManagedModelRefreshConfigDir()
    const output = runModelRefreshEval(configDir, `
      globalThis.fetch = async () => Response.json({ data: [{
        id: 'gpt-6.1-sol', name: 'GPT', short_name: 'GPT', description: '', provider: 'pi',
        context_window: 262144, supports_thinking: true, supports_images: true, api: 'openai-responses',
        fallback_capabilities: { maxOutputTokens: 'unverified', tools: true, structuredOutput: 'prompt' }
      }] });
      const service = initModelRefreshService(async () => ({ apiKey: 'managed-token' }));
      await service.refreshNow('storyflow-managed');
      const { getLlmConnection } = await import('@craft-agent/shared/config');
      console.log(JSON.stringify(getLlmConnection('storyflow-managed')));
    `)
    const connection = JSON.parse(output)
    expect(connection.models.map((model: { id: string }) => model.id)).toEqual(['gpt-6.1-sol', 'gpt-5.6-sol', 'retired-model'])
    expect(connection.defaultModel).toBe('retired-model')
  })

  for (const persistedModels of [true, false]) it(`keeps every model and drops only invalid pricing (persisted models: ${persistedModels})`, () => {
    const configDir = setupManagedModelRefreshConfigDir({ persistedModels })
    const output = runModelRefreshEval(configDir, `
      const { getLlmConnection, updateLlmConnection } = await import('@craft-agent/shared/config');
      const stalePricing = { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 999, outputPerMillion: 999 };
      updateLlmConnection('storyflow-managed', {
        models: (getLlmConnection('storyflow-managed').models ?? []).map(model => ({ ...model, pricing: stalePricing })),
      });
      const model = (id, pricing) => ({
        id, name: id, short_name: 'GPT', description: '', provider: 'pi', context_window: 262144,
        supports_thinking: true, supports_images: true, api: 'openai-responses', pricing,
      });
      globalThis.fetch = async () => Response.json({ data: [
        model('gpt-6.1-sol', { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 62.5, outputPerMillion: 312.5, tiered: true }),
        // An upstream 1e308 ratio overflowed to Infinity in the gateway and reached the wire as null.
        model('gpt-5.6-sol', { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 1e308 * 10, outputPerMillion: 625 }),
        model('gpt-6.3-astra', { currency: 'JM_POINT', mode: 'per_second', perSecond: 2 }),
        model('gpt-7-preview', { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: '62.5', outputPerMillion: '312.5' }),
      ] });
      const warns = [];
      console.warn = (...args) => warns.push(args.join(' '));
      const service = initModelRefreshService(async () => ({ apiKey: 'managed-token' }));
      await service.refreshNow('storyflow-managed');
      console.log(JSON.stringify({ connection: getLlmConnection('storyflow-managed'), warns }));
    `)
    const { connection, warns } = JSON.parse(output) as {
      connection: { models: Array<{ id: string; pricing?: unknown }>; defaultModel?: string }
      warns: string[]
    }
    expect(connection.models.map(model => [model.id, model.pricing ?? null])).toEqual([
      ['gpt-6.1-sol', { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 62.5, outputPerMillion: 312.5, tiered: true }],
      ['gpt-5.6-sol', null],
      ['gpt-6.3-astra', null],
      ['gpt-7-preview', null],
    ])
    expect(connection.defaultModel).toBe('gpt-6.1-sol')
    expect(warns.filter(line => line.includes('ignoring invalid pricing metadata'))).toEqual(
      ['gpt-5.6-sol', 'gpt-6.3-astra', 'gpt-7-preview'].map(id => `[handler] Managed model catalog: ignoring invalid pricing metadata for model ${id}`),
    )
  })
  for (const otherFamily of [false, true]) it(`persists an authoritative empty catalog (other family: ${otherFamily}) across builtin seeding`, () => {
    const configDir = setupManagedModelRefreshConfigDir()
    const output = runModelRefreshEval(configDir, `
      globalThis.fetch = async () => Response.json({ data: ${otherFamily ? JSON.stringify([{
        id: 'gemini-3.8-flash', name: 'Gemini', short_name: 'Gemini', description: '',
        provider: 'pi', context_window: 1000000, supports_thinking: true,
        supports_images: true, api: 'google-generative-ai',
      }]) : '[]'} });
      const service = initModelRefreshService(async () => ({ apiKey: 'managed-token' }));
      await service.refreshNow('storyflow-managed');
      const { getLlmConnection, loadStoredConfig, applyBuiltinLlmConnectionDefaults } = await import('@craft-agent/shared/config');
      const before = getLlmConnection('storyflow-managed');
      const config = loadStoredConfig();
      const defaults = await Bun.file(${JSON.stringify(join(import.meta.dir, '../../../../apps/electron/resources/config-defaults.json'))}).json();
      applyBuiltinLlmConnectionDefaults(config, defaults);
      console.log(JSON.stringify({ before, after: config.llmConnections.find(c => c.slug === 'storyflow-managed') }));
    `)
    const { before, after } = JSON.parse(output)
    for (const connection of [before, after]) {
      expect(connection.models).toEqual([])
      expect(connection.defaultModel).toBeUndefined()
    }
  })

  it('refreshes after identity replacement and ignores a late previous-account catalog', () => {
    const configDir = setupManagedModelRefreshConfigDir()
    const output = runModelRefreshEval(configDir, `
      let releaseOld;
      let markOldStarted;
      const oldStarted = new Promise(resolve => { markOldStarted = resolve; });
      const oldResponse = new Promise(resolve => { releaseOld = resolve; });
      let token = 'old-account';
      globalThis.fetch = async (_input, init) => {
        if (new Headers(init.headers).get('authorization') === 'Bearer old-account') {
          markOldStarted();
          return oldResponse;
        }
        return Response.json({ data: [{ id: 'gpt-6.1-sol', name: 'GPT', short_name: 'GPT', description: '', provider: 'pi', context_window: 262144, supports_thinking: true, supports_images: true, api: 'openai-responses' }] });
      };
      const service = initModelRefreshService(async () => ({ apiKey: token }));
      service.startAll();
      const oldRefresh = service.refreshConnection('storyflow-managed');
      await oldStarted;
      token = 'new-account';
      const newRefresh = service.refreshAfterCredentialChange('storyflow-managed');
      await newRefresh;
      releaseOld(Response.json({ data: [] }));
      await Promise.all([oldRefresh, newRefresh]);
      const { getLlmConnection } = await import('@craft-agent/shared/config');
      service.stopAll();
      console.log(JSON.stringify(getLlmConnection('storyflow-managed').models.map(model => model.id)));
    `)
    expect(JSON.parse(output)).toEqual(['gpt-6.1-sol'])
  })

  it('reconciles the managed connection to the authenticated gateway catalog', () => {
    const configDir = setupManagedModelRefreshConfigDir()

    const output = runModelRefreshEval(configDir, `
      globalThis.fetch = async (input, init) => {
        if (String(input) !== 'https://model.example.com/v1/models') {
          throw new Error('unexpected URL: ' + String(input));
        }
        if (new Headers(init?.headers).get('x-storyflow-model-catalog-version') !== '4') throw new Error('missing v4 negotiation');
        if (new Headers(init?.headers).get('authorization') !== 'Bearer managed-token') {
          throw new Error('missing managed token');
        }
        return Response.json({
          object: 'list',
          data: [
            {
              id: 'gpt-6.1-sol',
              name: 'GPT-6.1 Sol',
              short_name: 'GPT',
              description: '',
              provider: 'pi',
              context_window: 262144,
              supports_thinking: true,
              thinking_level_map: { low: 'low', max: null },
              fallback_capabilities: { maxOutputTokens: 128000, tools: true, structuredOutput: 'prompt' },
              pricing: { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 62.5, outputPerMillion: 312.5, tiered: true, extraIgnored: 'x' },
              supports_images: true,
              api: 'openai-responses',
            },
            {
              id: 'gpt-5.6-sol',
              name: 'GPT-5.6 Sol',
              short_name: 'GPT',
              description: '',
              provider: 'pi',
              context_window: 262144,
              supports_thinking: true,
              thinking_level_map: { low: 'low', max: 'max' },
              pricing: { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 125, outputPerMillion: 625 },
              supports_images: true,
              api: 'openai-responses',
            },
            {
              id: 'gemini-3.6-flash',
              name: 'Gemini 3.6 Flash',
              short_name: 'Gemini',
              description: '',
              provider: 'pi',
              context_window: 1000000,
              supports_thinking: false,
              supports_images: true,
              api: 'google-generative-ai',
            },
          ],
        });
      };
      const service = initModelRefreshService(async () => ({ apiKey: 'managed-token' }));
      await service.refreshNow('storyflow-managed');
      const { getLlmConnection } = await import('@craft-agent/shared/config');
      console.log(JSON.stringify(getLlmConnection('storyflow-managed')));
    `)

    const connection = JSON.parse(output)
    expect(connection.defaultModel).toBe('gpt-6.1-sol')
    expect(connection.models).toEqual([
      {
        id: 'gpt-6.1-sol',
        name: 'GPT-6.1 Sol',
        shortName: 'GPT',
        description: '',
        provider: 'pi',
        contextWindow: 262_144,
        supportsThinking: true,
        thinkingLevelMap: { low: 'low', max: null },
        fallbackCapabilities: { maxOutputTokens: 128000, tools: true, structuredOutput: 'prompt' },
        pricing: { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 62.5, outputPerMillion: 312.5, tiered: true },
        supportsImages: true,
      },
      {
        id: 'gpt-5.6-sol',
        name: 'GPT-5.6 Sol',
        shortName: 'GPT',
        description: '',
        provider: 'pi',
        contextWindow: 262_144,
        supportsThinking: true,
        thinkingLevelMap: { low: 'low', max: 'max' },
        pricing: { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 125, outputPerMillion: 625 },
        supportsImages: true,
      },
    ])
  })

  it('persists a declared thinking dialect and rejects an unknown one without replacing the catalog', () => {
    const configDir = setupManagedModelRefreshConfigDir({ api: 'openai-completions', persistedModels: false })
    const deepseek = (thinkingFormat: string) => ({
      id: 'deepseek-v4-pro',
      name: 'DeepSeek V4 Pro',
      short_name: 'DeepSeek',
      description: '',
      provider: 'pi',
      context_window: 1_000_000,
      supports_thinking: true,
      thinking_level_map: { low: null, high: 'high', max: 'max' },
      thinking_format: thinkingFormat,
      supports_images: false,
      api: 'openai-completions',
    })

    const output = runModelRefreshEval(configDir, `
      const bodies = [${JSON.stringify(deepseek('deepseek'))}, ${JSON.stringify(deepseek('qwen'))}];
      globalThis.fetch = async (_input, init) => {
        if (new Headers(init?.headers).get('x-storyflow-model-catalog-version') !== '4') throw new Error('missing v4 negotiation');
        return Response.json({ object: 'list', data: [bodies.shift()] });
      };
      const service = initModelRefreshService(async () => ({ apiKey: 'managed-token' }));
      const { getLlmConnection } = await import('@craft-agent/shared/config');
      await service.refreshNow('storyflow-managed');
      const accepted = getLlmConnection('storyflow-managed').models;
      await service.refreshNow('storyflow-managed').catch(() => {});
      service.stopAll();
      console.log(JSON.stringify({ accepted, afterUnknown: getLlmConnection('storyflow-managed').models }));
    `)

    const { accepted, afterUnknown } = JSON.parse(output)
    expect(accepted).toEqual([expect.objectContaining({
      id: 'deepseek-v4-pro', supportsThinking: true, thinkingFormat: 'deepseek',
      thinkingLevelMap: { low: null, high: 'high', max: 'max' },
    })])
    expect(afterUnknown).toEqual(accepted)
  })

  it('passes the full connection to the credential resolver', () => {
    const configDir = setupModelRefreshConfigDir()

    const output = runModelRefreshEval(configDir, `
      let seen = null;
      const service = initModelRefreshService(async (connection) => {
        seen = {
          slug: connection.slug,
          providerType: connection.providerType,
          authType: connection.authType,
        };
        return {};
      });
      await service.refreshNow('pi-api');
      service.stopAll();
      console.log(JSON.stringify(seen));
    `)

    expect(JSON.parse(output)).toEqual({
      slug: 'pi-api',
      providerType: 'pi',
      authType: 'api_key',
    })
  })

  it('lets runtime startup own the initial refresh', () => {
    const configDir = setupModelRefreshConfigDir()

    const output = runModelRefreshEval(configDir, `
      let credentialCalls = 0;
      const service = initModelRefreshService(async () => {
        credentialCalls += 1;
        return {};
      });
      await service.refreshAfterCredentialChange('pi-api');
      const beforeStart = credentialCalls;
      service.startAll();
      await new Promise(resolve => setTimeout(resolve, 20));
      const afterStart = credentialCalls;
      await service.refreshAfterCredentialChange('pi-api');
      service.stopAll();
      console.log(JSON.stringify({ beforeStart, afterStart, afterChange: credentialCalls }));
    `)

    expect(JSON.parse(output)).toEqual({
      beforeStart: 0,
      afterStart: 1,
      afterChange: 2,
    })
  })

  it('resolves only API-key credentials for API-key auth', async () => {
    const connection: LlmConnection = {
      slug: 'anthropic-api',
      name: 'Anthropic API',
      providerType: 'anthropic',
      authType: 'api_key',
      createdAt: Date.now(),
    }
    const calls: string[] = []

    const credentials = await resolveModelRefreshCredentials(connection, {
      getLlmApiKey: async (slug: string) => {
        calls.push(`api:${slug}`)
        return 'sk-test'
      },
      getLlmOAuth: async (slug: string) => {
        calls.push(`oauth:${slug}`)
        return { accessToken: 'oauth-token' }
      },
    })

    expect(credentials).toEqual({ apiKey: 'sk-test' })
    expect(calls).toEqual(['api:anthropic-api'])
  })

  it('resolves only OAuth credentials for OAuth auth', async () => {
    const connection: LlmConnection = {
      slug: 'anthropic-oauth',
      name: 'Anthropic OAuth',
      providerType: 'anthropic',
      authType: 'oauth',
      createdAt: Date.now(),
    }
    const calls: string[] = []

    const credentials = await resolveModelRefreshCredentials(connection, {
      getLlmApiKey: async (slug: string) => {
        calls.push(`api:${slug}`)
        return 'sk-test'
      },
      getLlmOAuth: async (slug: string) => {
        calls.push(`oauth:${slug}`)
        return {
          accessToken: 'access-token',
          refreshToken: 'refresh-token',
          idToken: 'id-token',
        }
      },
    })

    expect(credentials).toEqual({
      oauthAccessToken: 'access-token',
      oauthRefreshToken: 'refresh-token',
      oauthIdToken: 'id-token',
    })
    expect(calls).toEqual(['oauth:anthropic-oauth'])
  })
})

// The deployed gateway can lag the desktop catalog during rollout.
it('refreshes Hydrogen while excluding retired Gemini models from the live catalog', () => {
  const configDir = setupManagedModelRefreshConfigDir()
  const output = runModelRefreshEval(configDir, `
    const { updateLlmConnection, getLlmConnection } = await import('@craft-agent/shared/config');
    updateLlmConnection('storyflow-managed', { customEndpoint: { api: 'google-generative-ai' } });
    globalThis.fetch = async () => Response.json({ data: ['gemini-3.5-flash','gemini-3.6-flash','gemini-3.7-flash','gemini-2.5-flash','gemini-4-hydrogen','gemini-3.8-flash'].map(id => ({
      id, name: id, short_name: 'Gemini', description: '', provider: 'pi',
      context_window: 1000000, supports_thinking: true, supports_images: true, api: 'google-generative-ai'
    })) });
    const service = initModelRefreshService(async () => ({ apiKey: 'managed-token' }));
    await service.refreshNow('storyflow-managed');
    console.log(JSON.stringify(getLlmConnection('storyflow-managed').models.map(m => m.id)));
  `)
  expect(JSON.parse(output)).toEqual(['gemini-4-hydrogen', 'gemini-3.8-flash'])
})

// A deployed catalog upgrade must replace a stale single-model cache per protocol.
for (const [api, preferredId] of [
  ['openai-responses', 'gpt-5.6-sol'],
  ['anthropic-messages', 'claude-opus-5-5'],
  ['google-generative-ai', 'gemini-4-argon'],
] as const) {
  it(`restores the full approved ${api} catalog from a single-model cache`, () => {
    const configDir = setupManagedModelRefreshConfigDir()
    const output = runModelRefreshEval(configDir, `
      const { MANAGED_MODEL_CATALOG } = await import('@craft-agent/shared/config/managed-model-catalog');
      const { getLlmConnection, updateLlmConnection } = await import('@craft-agent/shared/config');
      const expected = MANAGED_MODEL_CATALOG.filter(m => m.api === '${api}');
      updateLlmConnection('storyflow-managed', {
        customEndpoint: { api: '${api}' },
        models: [expected.find(m => m.id === '${preferredId}')], defaultModel: '${preferredId}',
      });
      globalThis.fetch = async () => Response.json({ data: MANAGED_MODEL_CATALOG.map(m => ({
        id: m.id, name: m.name, short_name: m.shortName, description: m.description,
        provider: m.provider, context_window: m.contextWindow, supports_thinking: m.supportsThinking,
        supports_images: m.supportsImages, api: m.api, thinking_level_map: m.thinkingLevelMap,
      })) });
      const service = initModelRefreshService(async () => ({ apiKey: 'test-token' }));
      await service.refreshNow('storyflow-managed');
      const actual = getLlmConnection('storyflow-managed');
      console.log(JSON.stringify({ ids: actual.models.map(m => m.id),
        expected: expected.map(m => m.id), preferred: actual.defaultModel, original: '${preferredId}' }));
    `)
    const result = JSON.parse(output)
    expect(result.ids).toEqual(result.expected)
    expect(result.ids.length).toBeGreaterThan(1)
    expect(result.original).not.toBe(result.expected[0])
    expect(result.preferred).toBe(preferredId)
  })
}
