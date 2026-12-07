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
let storedPlan: LlmConnection | null = null

let setLlmOAuthCalls = 0
let setLlmApiKeyCalls = 0
let updateLlmConnectionCalls = 0

mock.module('@craft-agent/shared/config', () => ({
  CHATGPT_PLAN_CONNECTION_SLUG,
  isRetiredOpenAiOAuthConnection,
  normalizePiAuthProvider,
  getLlmConnections: () => storedPlan ? [oauthConnection, storedPlan] : [oauthConnection],
  getLlmConnection: (slug: string) => slug === oauthConnection.slug ? oauthConnection
    : slug === CHATGPT_PLAN_CONNECTION_SLUG ? storedPlan : null,
  addLlmConnection: (connection: LlmConnection) => {
    if (connection.slug === CHATGPT_PLAN_CONNECTION_SLUG) storedPlan = connection
    return true
  },
  updateLlmConnection: (slug: string, updates: Partial<LlmConnection>) => {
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

mock.module('@craft-agent/shared/credentials', () => ({
  credentialIdToAccount: () => 'unused',
  getCredentialManager: () => ({
    setLlmOAuth: async () => { setLlmOAuthCalls += 1 },
    setLlmApiKey: async () => { setLlmApiKeyCalls += 1 },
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
  createBuiltInConnection: () => oauthConnection,
  isAppManagedConnection: () => false,
  isAppManagedConnectionAvailable: () => true,
  validateModelList: () => ({ valid: true }),
  piAuthProviderDisplayName: () => undefined,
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
