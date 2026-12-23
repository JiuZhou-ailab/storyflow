// input: Desktop broker configuration, HTTP responses, and bounded request behavior
// output: Secure broker transport and capability-response regression coverage
// pos: Tests the main-process auth broker trust boundary independently of login UI flows

import { afterEach, describe, expect, it } from 'bun:test'
import type { WalletEntriesPage, WalletView } from '@craft-agent/shared/billing'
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

  it('reads the wallet with the identity session and projects only public status and binding fields', async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://auth.storyflow.example.com/api/client-auth/wallet')
      expect(init?.method).toBe('GET')
      expect(init?.redirect).toBe('error')
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer identity-session')
      expect(init?.body).toBeUndefined()
      return Response.json({
        currency: 'JM_POINT', paymentStatus: 'payment_due',
        jumeng: { name: 'Example', userId: '415533', feishuUnionId: 'never-project' },
        appSessionToken: 'never-project',
      })
    }) as unknown as typeof fetch
    const user = { provider: 'feishu', userId: 'user-1' } as const
    const service = createClientAuthService({ required: true, authBrokerUrl: 'https://auth.storyflow.example.com' }, {
      initialSession: { user, appSessionToken: 'identity-session' },
    })
    await expect(service.requestWallet({ kind: 'wallet' }, 'other-account')).resolves.toEqual({
      ok: false, code: 'wallet_unavailable',
    })
    await expect(service.requestWallet({ kind: 'wallet' }, walletAccountKey(user))).resolves.toEqual({
      ok: true, data: {
        currency: 'JM_POINT', paymentStatus: 'payment_due',
        jumeng: { name: 'Example', userId: '415533' },
      },
    })
  })

  it('preserves a recognized Jumeng lookup failure on the unbound wallet only', async () => {
    const session = { brokerUrl: 'https://auth.storyflow.example.com', appSessionToken: 'identity-session' }
    const client = new DefaultClientAuthBrokerClient()
    const wallet = { currency: 'JM_POINT', paymentStatus: 'ready', jumeng: null } satisfies WalletView
    const read = (jumengBindingStatus: unknown, jumeng: WalletView['jumeng'] = null) => {
      globalThis.fetch = (async () => Response.json({ ...wallet, jumeng, jumengBindingStatus })) as unknown as typeof fetch
      return client.requestWallet(session, { kind: 'wallet' })
    }
    await expect(read('lookup_failed')).resolves.toEqual({ ok: true, data: { ...wallet, jumengBindingStatus: 'lookup_failed' } })
    await expect(read('private diagnostic')).resolves.toEqual({ ok: true, data: wallet })
    const jumeng = { name: 'Example', userId: '415533' }
    await expect(read('lookup_failed', jumeng)).resolves.toEqual({ ok: true, data: { ...wallet, jumeng } })
  })

  it('only projects a recognized debt status from a live balance', async () => {
    const session = { brokerUrl: 'https://auth.storyflow.example.com', appSessionToken: 'identity-session' }
    const client = new DefaultClientAuthBrokerClient()
    const read = (debtStatus: string, stale = false) => {
      globalThis.fetch = (async () => Response.json({ balance: '2', asOf: 123, stale, debtStatus })) as unknown as typeof fetch
      return client.requestWallet(session, { kind: 'jumeng' })
    }
    const live = { balance: '2', asOf: 123, stale: false }
    await expect(read('collecting')).resolves.toEqual({ ok: true, data: { ...live, debtStatus: 'collecting' } })
    await expect(read('private')).resolves.toEqual({ ok: true, data: live })
    await expect(read('insufficient', true)).resolves.toEqual({ ok: true, data: { ...live, stale: true } })
  })

  it('preserves stale balance, discounts, zero and unknown amounts, and opaque ledger cursors on read-only requests', async () => {
    const session = { brokerUrl: 'https://auth.storyflow.example.com', appSessionToken: 'identity-session' }
    const balance = { balance: '0.001', asOf: 1760000000000, stale: true }
    const page: WalletEntriesPage = {
      items: [
        { id: 'debt', kind: 'debt_collection', amount: null, model: 'example', createdAt: balance.asOf },
        { id: 'usage:flash', kind: 'model_usage', amount: '0', model: 'deepseek-v4-flash', createdAt: balance.asOf },
        { id: 'usage:half-price', kind: 'model_usage', amount: '0', model: 'example', createdAt: balance.asOf, discountMultiplier: 0.5 },
      ],
      nextCursor: null,
    }
    const calls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const endpoint = new URL(String(input))
      calls.push(`${init?.method} ${endpoint.pathname}${endpoint.search}`)
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer identity-session')
      expect(init?.body).toBeUndefined()
      if (endpoint.pathname.endsWith('/jumeng')) return Response.json({ ...balance, accessToken: 'not-public' })
      if (endpoint.pathname.endsWith('/entries')) return Response.json(page)
      return Response.json({ code: 'wallet_unavailable', error: 'private diagnostic' }, { status: 404 })
    }) as unknown as typeof fetch
    const client = new DefaultClientAuthBrokerClient()
    const entries = { kind: 'entries', cursor: 'opaque&cursor' } as const
    expect(readWalletRequest({ ...entries, appSessionToken: 'not-trusted' })).toEqual(entries)
    expect(readWalletRequest({ kind: 'createTopup', amount: '9', requestId: 'legacy-action' })).toBeUndefined()
    await expect(client.requestWallet(session, { kind: 'jumeng' })).resolves.toEqual({ ok: true, data: balance })
    await expect(client.requestWallet(session, entries)).resolves.toEqual({ ok: true, data: page })
    await expect(client.requestWallet(session, { kind: 'wallet' })).resolves.toEqual({ ok: false, code: 'wallet_unavailable', status: 404 })
    expect(calls).toEqual([
      'GET /api/client-auth/wallet/jumeng',
      'GET /api/client-auth/wallet/entries?cursor=opaque%26cursor',
      'GET /api/client-auth/wallet',
    ])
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
