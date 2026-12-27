// input: OAuth connection setup RPC payloads and mocked credential persistence
// output: Regression coverage that generic setup cannot replace structured OAuth credentials
// pos: Isolated contract test for credential ownership at the LLM setup RPC boundary

import { describe, expect, it, mock } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerFn, RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { CHATGPT_PLAN_CONNECTION_SLUG, isRetiredOpenAiOAuthConnection, type LlmConnection } from '../../../../shared/src/config/llm-connections.ts'
import { normalizePiAuthProvider } from '../../../../shared/src/config/models-pi.ts'

const oauthConnection = {
  slug: 'claude-max',
  name: 'Claude Max',
  providerType: 'anthropic',
  authType: 'oauth',
  models: ['claude-sonnet-4-6'],
  defaultModel: 'claude-sonnet-4-6',
  modelSelectionMode: 'userDefined3Tier',
  createdAt: 0,
} as const

const connectedPlan: LlmConnection = {
  slug: CHATGPT_PLAN_CONNECTION_SLUG,
  name: 'ChatGPT Plan',
  providerType: 'pi',
  piAuthProvider: 'openai',
  authType: 'oauth',
  models: ['gpt-5.4-mini', {
    id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', shortName: 'Sol', description: '', provider: 'pi', contextWindow: 400_000,
  }],
  defaultModel: 'gpt-5.4-mini',
  modelSelectionMode: 'userDefined3Tier',
  createdAt: 1,
}
const groq: LlmConnection = {
  ...connectedPlan, slug: 'pi-api-key', name: 'Writing', authType: 'api_key', piAuthProvider: 'groq',
}
let stored: LlmConnection | null = null
let failCredential = false
let failConfig = false
let failIam = false
let key: string | null = null
let storedPlan: LlmConnection | null = null

let setLlmOAuthCalls = 0
let setLlmApiKeyCalls = 0
let updateLlmConnectionCalls = 0

mock.module('@craft-agent/shared/config', () => ({
  CHATGPT_PLAN_CONNECTION_SLUG,
  isRetiredOpenAiOAuthConnection,
  normalizePiAuthProvider,
  getLlmConnections: () => storedPlan ? [oauthConnection, storedPlan] : [oauthConnection],
  getLlmConnection: (slug: string) => slug === groq.slug ? stored : slug === oauthConnection.slug ? oauthConnection
    : slug === CHATGPT_PLAN_CONNECTION_SLUG ? storedPlan : null,
  addLlmConnection: (connection: LlmConnection) => {
    if (connection.slug === groq.slug) stored = connection
    if (connection.slug === CHATGPT_PLAN_CONNECTION_SLUG) storedPlan = connection
    return true
  },
  updateLlmConnection: (slug: string, updates: Partial<LlmConnection>) => {
    if (slug === groq.slug && stored) stored = { ...stored, ...updates }
    if (failConfig) return false
    updateLlmConnectionCalls += 1
    if (slug === CHATGPT_PLAN_CONNECTION_SLUG && storedPlan) storedPlan = { ...storedPlan, ...updates }
    return true
  },
  deleteLlmConnection: () => true,
  getDefaultLlmConnection: () => oauthConnection.slug,
  setDefaultLlmConnection: () => true,
  touchLlmConnection: () => true,
  isCompatProvider: () => false,
  isAnthropicProvider: () => true,
  getDefaultModelsForConnection: () => oauthConnection.models,
  getDefaultModelForConnection: () => oauthConnection.defaultModel,
  isManagedLlmConnectionSlug: () => false,
  toBedrockNativeId: (id: string) => id,
  deriveBedrockRegionPrefix: () => undefined,
}))

mock.module('@craft-agent/shared/config/storage', () => ({ setSetupDeferred() {} }))

mock.module('@craft-agent/shared/credentials', () => ({
  credentialIdToAccount: () => 'unused',
  getCredentialManager: () => ({
    setLlmOAuth: async () => { setLlmOAuthCalls += 1 },
    getLlmApiKey: async () => key,
    getLlmIamCredentials: async () => null,
    setLlmIamCredentials: async () => {
      if (failIam) throw Error('IAM storage unavailable')
    },
    deleteLlmApiKey: async () => { key = null },
    setLlmApiKey: async (_slug: string, value: string) => {
      setLlmApiKeyCalls += 1
      if (failCredential) throw Error('credential storage unavailable')
      key = value
    },
  }),
}))

mock.module('@craft-agent/server-core/model-fetchers', () => ({
  getModelRefreshService: () => ({ refreshNow: async () => {} }),
}))

mock.module('@craft-agent/shared/agent/backend', () => ({
  resolveSetupTestConnectionHint: () => ({}),
  testBackendConnection: async () => ({ success: true }),
  validateStoredBackendConnection: async () => ({ success: true }),
}))

mock.module('@craft-agent/server-core/domain', () => ({
  resolveSetupTestConnectionHint: () => ({}),
  parseTestConnectionError: () => '',
  createBuiltInConnection: (slug: string) => slug === groq.slug ? { ...groq, name: 'New' } : oauthConnection,
  isAppManagedConnection: () => false,
  isAppManagedConnectionAvailable: () => true,
  validateModelList: () => ({ valid: true }),
  piAuthProviderDisplayName: () => 'Groq',
  validateSetupTestInput: () => ({ valid: true }),
  setupTestRequiresApiKey: () => true,
  resolveCustomEndpointSetup: () => ({ authType: 'api_key' }),
}))

mock.module('@craft-agent/server-core/handlers', () => ({
  getWorkspaceOrThrow: () => { throw new Error('not used') },
  buildBackendHostRuntimeContext: () => { throw new Error('not used') },
}))

const { registerLlmConnectionsHandlers } = await import('./llm-connections')

function createHarness(planAvailable = false) {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) {
      handlers.set(channel, handler)
    },
    push() {},
    async invokeClient() {
      return undefined
    },
  }
  const deps = {
    sessionManager: {
      reinitializeAuth: async () => {},
      reloadConnectionCredentials: async () => {},
      refreshConnectionRuntime: async () => {},
    },
    oauthFlowStore: {},
    platform: {
      getChatGptPlanAccessToken: planAvailable ? async () => 'fixture-token' : undefined,
      logger: {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
      },
    },
  } as unknown as HandlerDeps

  registerLlmConnectionsHandlers(server, deps)
  const setupConnection = handlers.get(RPC_CHANNELS.settings.SETUP_LLM_CONNECTION)
  if (!setupConnection) throw new Error('LLM setup handler not registered')
  const saveConnection = handlers.get(RPC_CHANNELS.llmConnections.SAVE)
  if (!saveConnection) throw new Error('LLM save handler not registered')

  const ctx: RequestContext = {
    clientId: 'client-1',
    workspaceId: null,
    webContentsId: 1,
    desktopClient: true,
  }
  return { setupConnection, saveConnection, ctx }
}

describe('LLM connection setup OAuth credential ownership', () => {
  it('rejects a bare OAuth credential without mutating credential storage', async () => {
    setLlmOAuthCalls = 0
    setLlmApiKeyCalls = 0
    updateLlmConnectionCalls = 0
    const { setupConnection, ctx } = createHarness()

    const result = await setupConnection(ctx, {
      slug: oauthConnection.slug,
      credential: 'access-token-only',
      defaultModel: 'different-model',
    })

    expect(result).toEqual({
      success: false,
      error: 'OAuth credentials must be persisted by the provider OAuth flow.',
    })
    expect(setLlmOAuthCalls).toBe(0)
    expect(setLlmApiKeyCalls).toBe(0)
    expect(updateLlmConnectionCalls).toBe(0)
  })
})

describe('ChatGPT plan default model', () => {
  it('saves an account-approved model without adopting other fields from the request', async () => {
    storedPlan = { ...connectedPlan }
    const { saveConnection, ctx } = createHarness(true)

    const result = await saveConnection(ctx, {
      ...connectedPlan,
      defaultModel: 'gpt-6.2-sol',
      models: ['not-listed'],
      name: 'Changed',
      baseUrl: 'https://example.invalid/v1',
      providerType: 'pi_compat',
      authType: 'api_key',
      piAuthProvider: 'other',
      midStreamBehavior: 'queue',
    })

    expect(result).toEqual({ success: true })
    expect(storedPlan).toEqual({ ...connectedPlan, defaultModel: 'gpt-6.2-sol' })
  })

  it('rejects an injected model even if the caller supplies an allowlist containing it', async () => {
    storedPlan = { ...connectedPlan }
    const { saveConnection, ctx } = createHarness(true)

    const result = await saveConnection(ctx, { ...connectedPlan, defaultModel: 'not-listed', models: ['not-listed'] })

    expect(result).toMatchObject({ success: false })
    expect(storedPlan).toEqual(connectedPlan)
  })

  it('cannot create a plan connection or update it on a host without plan access', async () => {
    storedPlan = null
    const local = createHarness(true)
    expect(await local.saveConnection(local.ctx, connectedPlan)).toMatchObject({ success: false })
    expect(storedPlan).toBeNull()

    storedPlan = { ...connectedPlan }
    const remote = createHarness()
    expect(await remote.saveConnection(remote.ctx, { ...connectedPlan, defaultModel: 'gpt-6.2-sol' })).toMatchObject({ success: false })
    expect(storedPlan).toEqual(connectedPlan)
  })
})

describe('model connection setup persistence', () => {
  const setup = {
    slug: groq.slug, piAuthProvider: 'groq', models: ['pi/other'], defaultModel: 'pi/other',
    modelSelectionMode: 'userDefined3Tier', credential: 'fixture-new',
  }

  for (const initial of [null, groq]) {
    it('leaves configuration unchanged on credential failure during ' + (initial ? 'edit' : 'add'), async () => {
      const { setupConnection, ctx } = createHarness()
      stored = initial
      failCredential = true
      try {
        expect(await setupConnection(ctx, setup)).toMatchObject({ success: false })
        expect(stored).toEqual(initial)
      } finally {
        failCredential = false
      }
    })
  }

  it('removes a newly written API key if the subsequent IAM write fails', async () => {
    const { setupConnection, ctx } = createHarness()
    stored = null
    key = null
    failIam = true
    try {
      const result = await setupConnection(ctx, {
        ...setup, iamCredentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' },
      })
      expect(result).toMatchObject({ success: false })
      expect(key).toBeNull()
      expect(stored).toBeNull()
    } finally {
      failIam = false
    }
  })

  it('restores the previous key when updating the configuration fails', async () => {
    const { setupConnection, ctx } = createHarness()
    stored = groq
    key = 'fixture-old'
    failConfig = true
    try {
      expect(await setupConnection(ctx, setup)).toMatchObject({ success: false })
      expect(key).toBe('fixture-old')
    } finally {
      failConfig = false
    }
  })

  it('restores the complete metadata snapshot when updating the configuration fails', async () => {
    const { setupConnection, ctx } = createHarness()
    const initial = {
      ...groq,
      baseUrl: 'https://old.example/v1',
      models: ['pi/old'],
      defaultModel: 'pi/old',
      customEndpoint: { api: 'openai-completions' as const },
      hidden: true,
    }
    stored = initial
    failConfig = true
    try {
      expect(await setupConnection(ctx, {
        ...setup,
        baseUrl: 'https://new.example/v1',
        models: ['pi/new'],
        defaultModel: 'pi/new',
        customEndpoint: { api: 'anthropic-messages' },
      })).toMatchObject({ success: false })
      expect(stored).toEqual(initial)
    } finally {
      failConfig = false
    }
  })

  it('generates a provider name only for new connections', async () => {
    const { setupConnection, ctx } = createHarness()
    stored = null
    expect(await setupConnection(ctx, setup)).toMatchObject({ success: true })
    expect(stored).toMatchObject({ name: 'Craft Agents Backend (Groq)' })
    stored = groq
    expect(await setupConnection(ctx, setup)).toMatchObject({ success: true })
    expect(stored).toMatchObject({ name: 'Writing', models: setup.models })
  })
})
