// input: Desktop broker configuration, HTTP responses, and bounded request behavior
// output: Secure broker transport and capability-response regression coverage
// pos: Tests the main-process auth broker trust boundary independently of login UI flows

import { afterEach, describe, expect, it } from 'bun:test'
import {
  createClientAuthConfigFromEnv,
  createClientAuthService,
  DefaultClientAuthBrokerClient,
} from '../client-auth'
import { readWalletRequest, walletAccountKey } from '../../shared/wallet'

const originalFetch = globalThis.fetch

function accessToken(exp: number): string {
  return [
    Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
    Buffer.from(JSON.stringify({ exp })).toString('base64url'),
    'signature',
  ].join('.')
}

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('client auth broker config', () => {
  it('does not configure distributed Feishu auth from app secrets', () => {
    const config = createClientAuthConfigFromEnv({
      CRAFT_CLIENT_AUTH_REQUIRED: 'true',
      CRAFT_WEBUI_FEISHU_APP_ID: 'cli_test',
      CRAFT_CLIENT_FEISHU_APP_SECRET: 'secret_test',
      CRAFT_WEBUI_FEISHU_APP_SECRET: 'server-only-secret',
      CRAFT_WEBUI_FEISHU_INTERNAL_TENANT_KEYS: 'tenant_a, tenant_b',
    })

    expect(config.feishuBrokerAuth).toBeUndefined()
    expect((config as unknown as Record<string, unknown>).feishuAuth).toBeUndefined()
    expect(JSON.stringify(config)).not.toContain('secret_test')
    expect(JSON.stringify(config)).not.toContain('server-only-secret')
  })

  it('requires an explicit desktop Feishu app id', () => {
    const config = createClientAuthConfigFromEnv({
      CRAFT_CLIENT_AUTH_REQUIRED: 'true',
      CRAFT_CLIENT_AUTH_BROKER_URL: 'https://auth.storyflow.example.com',
      CRAFT_WEBUI_FEISHU_APP_ID: 'cli_webui_only',
      CRAFT_WEBUI_FEISHU_APP_SECRET: 'server-only-secret',
    })

    expect(config.feishuBrokerAuth).toBeUndefined()
    expect(JSON.stringify(config)).not.toContain('cli_webui_only')
    expect(JSON.stringify(config)).not.toContain('server-only-secret')
  })

  it('keeps Feishu secrets and access policy on the HTTPS broker', () => {
    const config = createClientAuthConfigFromEnv({
      CRAFT_CLIENT_AUTH_REQUIRED: 'true',
      CRAFT_CLIENT_AUTH_BROKER_URL: ' https://auth.storyflow.example.com/ ',
      CRAFT_CLIENT_FEISHU_APP_ID: 'cli_test',
      CRAFT_WEBUI_FEISHU_APP_SECRET: 'server-only-secret',
      CRAFT_CLIENT_FEISHU_INTERNAL_TENANT_KEYS: 'tenant_internal',
    })

    expect(config.feishuBrokerAuth).toEqual({
      appId: 'cli_test',
      brokerUrl: 'https://auth.storyflow.example.com',
    })
    expect(JSON.stringify(config)).not.toContain('server-only-secret')
    expect(JSON.stringify(config)).not.toContain('tenant_internal')
  })

  it('rejects remote plaintext broker URLs but allows loopback development', () => {
    expect(() => createClientAuthConfigFromEnv({
      CRAFT_CLIENT_AUTH_BROKER_URL: 'http://auth.storyflow.example.com',
    })).toThrow('must use HTTPS')

    expect(createClientAuthConfigFromEnv({
      CRAFT_CLIENT_AUTH_BROKER_URL: 'http://127.0.0.1:8787/',
    }).authBrokerUrl).toBe('http://127.0.0.1:8787')
  })
})

describe('DefaultClientAuthBrokerClient', () => {

  it('preserves the Feishu profile and company scope from the broker', async () => {
    globalThis.fetch = (async () => Response.json({
      user: {
        provider: 'feishu',
        userId: 'ou_user',
        organizationId: 'storyflow',
        name: 'User',
        avatarUrl: 'https://example.com/user.png',
      },
      appSessionToken: 'app-session-token',
      modelAccessToken: 'model-access-token',
    })) as unknown as typeof fetch

    const result = await new DefaultClientAuthBrokerClient().exchangeFeishuCode({
      brokerUrl: 'https://auth.storyflow.example.com',
      code: 'feishu-code',
      redirectUri: 'http://localhost:6477/callback',
      codeVerifier: 'code-verifier',
    })

    expect(result.user.avatarUrl).toBe('https://example.com/user.png')
    expect(result.user.organizationId).toBe('storyflow')
  })

  it('does not accept the retired sessionToken response alias', async () => {
    globalThis.fetch = (async () => Response.json({
      user: { provider: 'neon', userId: 'user-1' },
      sessionToken: 'retired-session-token',
      modelAccessToken: 'model-access-token',
    })) as unknown as typeof fetch

    const result = await new DefaultClientAuthBrokerClient().exchangeNeonToken({
      brokerUrl: 'https://auth.storyflow.example.com',
      token: 'provider-token',
    })

    expect(result.appSessionToken).toBeUndefined()
    expect(result.modelAccessToken).toBe('model-access-token')
  })

  it('refreshes capabilities from the Storyflow identity session alone', async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(input.toString()).toBe('https://auth.storyflow.example.com/api/client-auth/token')
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer app-session-token')
      expect(init?.body).toBeUndefined()
      return Response.json({
        appSessionToken: 'app-session-token',
        modelAccessToken: 'model-access-token',
      })
    }) as unknown as typeof fetch

    await new DefaultClientAuthBrokerClient().refreshModelAccessToken({
      brokerUrl: 'https://auth.storyflow.example.com',
      appSessionToken: 'app-session-token',
    })
  })

  it('bounds half-open broker requests', async () => {
    globalThis.fetch = ((_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })) as typeof fetch

    const client = new DefaultClientAuthBrokerClient(5)
    await expect(client.refreshModelAccessToken({
      brokerUrl: 'https://auth.storyflow.example.com',
      appSessionToken: 'app-session-token',
    })).rejects.toThrow('Auth broker is unreachable')
  })

  it('preserves the connection failure cause and points users to network settings', async () => {
    const connectionError = Object.assign(new AggregateError([
      Object.assign(new Error('IPv4 connection timed out'), { code: 'ETIMEDOUT' }),
      Object.assign(new Error('IPv6 route unavailable'), { code: 'EHOSTUNREACH' }),
    ]), { code: 'ETIMEDOUT' })
    const fetchError = new TypeError('fetch failed', { cause: connectionError })
    globalThis.fetch = (async () => { throw fetchError }) as unknown as typeof fetch

    const error = await new DefaultClientAuthBrokerClient().refreshModelAccessToken({
      brokerUrl: 'https://auth.storyflow.example.com',
      appSessionToken: 'private-app-session',
    }).catch(error => error)

    expect(error).toBeInstanceOf(Error)
    expect(error.cause).toBe(fetchError)
    expect(error.message).toContain('ETIMEDOUT')
    expect(error.message).toContain('应用设置中的网络代理')
    expect(error.message).not.toContain('private-app-session')
  })

  it('requests a short-lived Skills Market capability with the app session', async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(input.toString()).toBe('https://auth.storyflow.example.com/api/client-auth/skills-market/token')
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer app-session-token')
      return Response.json({
        ok: true,
        marketPublishToken: 'market-publish-token',
        expiresInSeconds: 300,
      })
    }) as unknown as typeof fetch

    const result = await new DefaultClientAuthBrokerClient().issueSkillsMarketToken({
      brokerUrl: 'https://auth.storyflow.example.com',
      appSessionToken: 'app-session-token',
    })

    expect(result).toEqual({ marketPublishToken: 'market-publish-token', expiresInSeconds: 300 })
  })

  it('calls the wallet with the identity session and projects only public decimal and binding fields', async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://auth.storyflow.example.com/api/client-auth/wallet/auto-topup')
      expect(init?.method).toBe('PATCH')
      expect(init?.redirect).toBe('error')
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer identity-session')
      expect(JSON.parse(String(init?.body))).toEqual({ enabled: false })
      return Response.json({
        currency: 'JM_POINT', balance: '-0.000001', autoTopup: false, pendingTopup: false, autoTopupUnconfirmed: true,
        jumeng: { name: 'Example', phoneMasked: '138****0000', userId: 'private-id' },
        appSessionToken: 'never-project',
      })
    }) as unknown as typeof fetch
    const user = { provider: 'feishu', userId: 'user-1' } as const
    const service = createClientAuthService({ required: true, authBrokerUrl: 'https://auth.storyflow.example.com' }, {
      initialSession: { user, appSessionToken: 'identity-session' },
    })
    await expect(service.requestWallet({ kind: 'autoTopup', enabled: false }, 'other-account')).resolves.toEqual({
      ok: false, code: 'wallet_unavailable',
    })
    await expect(service.requestWallet({ kind: 'autoTopup', enabled: false }, walletAccountKey(user))).resolves.toEqual({
      ok: true, data: {
        currency: 'JM_POINT', balance: '-0.000001', autoTopup: false, pendingTopup: false, autoTopupUnconfirmed: true,
        jumeng: { name: 'Example', phoneMasked: '138****0000' },
      },
    })
  })

  it('creates a manual recharge once and looks up its unconfirmed outcome by client request ID using GET', async () => {
    const session = { brokerUrl: 'https://auth.storyflow.example.com', appSessionToken: 'identity-session' }
    const order = { id: 'server-id', amount: '3', status: 'pending', creditedAmount: null } as const
    const unconfirmed = { ...order, status: 'failed', failureCode: 'wallet_recharge_unconfirmed' } as const
    const calls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const endpoint = new URL(String(input))
      calls.push(`${init?.method} ${endpoint.pathname}${endpoint.search}`)
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer identity-session')
      if (init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ amount: '3', requestId: 'same-intent' })
        return Response.json(order, { status: 202 })
      }
      expect(init?.body).toBeUndefined()
      if (endpoint.searchParams.get('requestId') === 'same-intent') return Response.json(unconfirmed)
      return Response.json({ code: 'wallet_unavailable', error: 'private diagnostic' }, { status: 404 })
    }) as unknown as typeof fetch
    const client = new DefaultClientAuthBrokerClient()
    const lookup = { kind: 'topupByRequestId', requestId: 'same-intent' } as const
    expect(readWalletRequest({ ...lookup, amount: '9' })).toEqual(lookup)
    expect(readWalletRequest({ ...lookup, requestId: 'a&b' })).toBeUndefined()
    expect(readWalletRequest({ kind: lookup.kind, id: lookup.requestId })).toBeUndefined()
    await expect(client.requestWallet(session, { ...lookup, kind: 'createTopup', amount: '3' })).resolves.toEqual({ ok: true, data: order })
    await expect(client.requestWallet(session, lookup)).resolves.toEqual({ ok: true, data: unconfirmed })
    await expect(client.requestWallet(session, { kind: 'wallet' })).resolves.toEqual({ ok: false, code: 'wallet_unavailable', status: 404 })
    expect(calls).toEqual([
      'POST /api/client-auth/wallet/topups',
      'GET /api/client-auth/wallet/topups?requestId=same-intent',
      'GET /api/client-auth/wallet',
    ])
  })

  it('preserves a structured recharge-limit denial', async () => {
    globalThis.fetch = (async () => Response.json({ code: 'wallet_topup_limit' }, { status: 429 })) as unknown as typeof fetch
    await expect(new DefaultClientAuthBrokerClient().requestWallet({
      brokerUrl: 'https://auth.storyflow.example.com', appSessionToken: 'identity-session',
    }, { kind: 'createTopup', amount: '3', requestId: 'new-intent' })).resolves.toEqual({
      ok: false, code: 'wallet_topup_limit', status: 429,
    })
  })

  it('keeps managed tool capabilities process-local and refreshable', async () => {
    const token = accessToken(Math.floor(Date.now() / 1000) + 24 * 60 * 60)
    let requests = 0
    let saves = 0
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requests += 1
      expect(input.toString()).toBe('https://auth.storyflow.example.com/api/client-auth/tools/token')
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer app-session-token')
      return Response.json({ ok: true, toolAccessToken: token })
    }) as unknown as typeof fetch

    const service = createClientAuthService({
      required: true,
      authBrokerUrl: 'https://auth.storyflow.example.com',
    }, {
      initialSession: {
        user: { provider: 'neon', userId: 'user-1' },
        appSessionToken: 'app-session-token',
      },
      sessionStore: {
        save: async () => { saves += 1 },
        clear: async () => {},
      },
    })

    await expect(service.ensureToolAccessToken()).resolves.toEqual({ token, refreshed: true })
    await expect(service.ensureToolAccessToken()).resolves.toEqual({ token, refreshed: false })
    await expect(service.ensureToolAccessToken({ force: true })).resolves.toEqual({ token, refreshed: true })
    expect(requests).toBe(2)
    expect(saves).toBe(0)
  })

  it('clears only broker-rejected app sessions during refresh', async () => {
    const makeService = (clear: () => void) => createClientAuthService({
      required: true,
      authBrokerUrl: 'https://auth.storyflow.example.com',
    }, {
      initialSession: {
        user: { provider: 'feishu', userId: 'user-1' },
        appSessionToken: 'private-app-session',
      },
      sessionStore: { save: async () => {}, clear: async () => { clear() } },
    })

    globalThis.fetch = (async () => Response.json(
      { error: 'invalid session' },
      { status: 401 },
    )) as unknown as typeof fetch
    let invalidClearCount = 0
    const invalidService = makeService(() => { invalidClearCount += 1 })
    await expect(invalidService.ensureModelAccessToken()).rejects.toThrow()
    expect(invalidClearCount).toBe(1)
    expect(invalidService.getState().authenticated).toBe(false)

    globalThis.fetch = (async () => Response.json(
      { error: 'temporary failure' },
      { status: 503 },
    )) as unknown as typeof fetch
    let temporaryClearCount = 0
    const temporaryService = makeService(() => { temporaryClearCount += 1 })
    await expect(temporaryService.ensureModelAccessToken()).rejects.toThrow()
    expect(temporaryClearCount).toBe(0)
    expect(temporaryService.getState().authenticated).toBe(true)
  })
  it('keeps a valid login after permission denial and accepts a bodyless revoke response', async () => {
    let clears = 0
    globalThis.fetch = (async () => Response.json({ code: 'managed_access_denied', reason: 'account_disabled', error: 'Managed access permission denied', correlation_id: 'reference-42' }, { status: 403 })) as unknown as typeof fetch
    const service = createClientAuthService({ required: true, authBrokerUrl: 'https://auth.storyflow.example.com' }, {
      initialSession: { user: { provider: 'neon', userId: 'user-1' }, appSessionToken: 'private-app-session' },
      sessionStore: { save: async () => {}, clear: async () => { clears++ } },
    })
    await expect(service.ensureModelAccessToken()).rejects.toThrow('reference-42')
    expect(service.getState().authenticated).toBe(true)
    expect(clears).toBe(0)
    globalThis.fetch = (async (input, init) => {
      expect(input.toString()).toEndWith('/api/client-auth/session/revoke')
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer private-app-session')
      expect(service.getState().authenticated).toBe(false)
      return new Response(null, { status: 204 })
    }) as typeof fetch
    await service.signOut()
    expect(clears).toBe(1)
  })

})
