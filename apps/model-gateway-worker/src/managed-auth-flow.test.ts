// input: Auth Broker exchange requests, shared model signing config, and Gateway requests
// output: End-to-end regression coverage for renewable login to NewAPI proxy authorization
// pos: Cross-Worker contract seam preventing issuer, audience, key, and token-class drift

import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { decodeJwt, SignJWT } from 'jose'
import type { BillingAdmission, BillingAuthority } from '../../../packages/shared/src/billing'
import { handleRequest as handleAuthBrokerRequest } from '../../auth-broker-worker/src/index'
import { handleRequest as handleModelGatewayRequest } from './index'

const CLIENT_SESSION_SECRET = 'client-session-secret'
const MODEL_ACCESS_SECRET = 'model-access-secret'
const MODEL_ACCESS_KEY_ID = 'model-access-test'

describe('managed auth flow', () => {
  it('admits billable models for the CI probe and still denies an unbound normal capability', async () => {
    const brokerEnv = {
      STORYFLOW_ACCESS_ENFORCEMENT: 'legacy',
      STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET: CLIENT_SESSION_SECRET,
      STORYFLOW_GATEWAY_JWT_CURRENT_KEY_ID: MODEL_ACCESS_KEY_ID,
      STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: MODEL_ACCESS_SECRET,
    }
    const signingKey = new TextEncoder().encode(CLIENT_SESSION_SECRET)
    const sessionToken = await new SignJWT({ scope: 'capability:issue', model_tier: 'standard' })
      .setProtectedHeader({ alg: 'HS256', kid: 'current' })
      .setIssuer('storyflow-auth-broker').setAudience('storyflow-client-auth').setSubject('release-canary')
      .setIssuedAt().setExpirationTime('1d').sign(signingKey)
    const prove = (session: string, expires: string) => new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' }).setAudience('storyflow-release-model-canary')
      .setSubject(createHash('sha256').update(session).digest('base64'))
      .setIssuedAt().setExpirationTime(expires).sign(signingKey)
    const exchange = (proof?: string) => handleAuthBrokerRequest(
      new Request('https://auth.example.com/api/client-auth/token', {
        method: 'POST',
        headers: { Authorization: `Bearer ${sessionToken}`, ...(proof === undefined ? {} : { 'x-storyflow-release-canary': proof }) },
      }),
      brokerEnv,
    )

    const ordinary = await (await exchange()).json() as { modelAccessToken: string; modelCanaryAccessToken?: string }
    expect(ordinary.modelCanaryAccessToken).toBeUndefined()
    const billed: BillingAdmission[] = []
    const usage: BillingAdmission[] = []
    const billing: BillingAuthority = {
      async ready() { return true },
      async admit(input) { billed.push(input); return { code: 'wallet_jumeng_unbound' } },
      async recordUsage() { throw new Error('Unexpected paid usage') },
      async recordUnchargedUsage(input) { usage.push(input) },
      async pendingUsage() { return [] },
      async settleUsage() { return false },
      async deferUsage() {},
    }
    const model = 'gpt-6.1-sol'
    const generate = async (token: string) => handleModelGatewayRequest(
      new Request('https://model.example.com/v1/responses', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'x-storyflow-release-canary': 'true' },
        body: JSON.stringify({ model }),
      }),
      { ...brokerEnv, STORYFLOW_BILLING_ENABLED: 'true', BILLING_AUTHORITY: billing,
        NEWAPI_API_KEY: 'mock-upstream-key', NEWAPI_UPSTREAM_BASE_URL: 'https://newapi.example.com' },
      async () => new Response('OK'),
    )
    const denied = await generate(ordinary.modelAccessToken)
    expect(denied.status).toBe(402)
    expect(await denied.json()).toMatchObject({ error: { code: 'wallet_jumeng_unbound' } })
    expect((await exchange('true')).status).toBe(401)
    expect((await exchange(await prove('another session', '2m'))).status).toBe(401)
    expect((await exchange(await prove(sessionToken, '-1m'))).status).toBe(401)

    const verified = await exchange(await prove(sessionToken, '2m'))
    expect(verified.status).toBe(200)
    const { modelCanaryAccessToken } = await verified.json() as { modelCanaryAccessToken: string }
    const { exp, iat, scopes } = decodeJwt(modelCanaryAccessToken)
    expect(scopes).toEqual(['model:chat', 'model:release-canary'])
    expect(exp! - iat!).toBe(20 * 60)
    expect(await (await generate(modelCanaryAccessToken)).text()).toBe('OK')
    expect(billed).toEqual([{ subject: 'release-canary', model }])
    expect(usage).toEqual([{ subject: 'release-canary', model }])
  })

  it('accepts only the Broker model capability and keeps the NewAPI key server-side', async () => {
    const exchange = await handleAuthBrokerRequest(
      new Request('https://auth.example.com/api/client-auth/feishu/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 'desktop-code',
          redirectUri: 'http://127.0.0.1:6477/callback',
          codeVerifier: 'desktop-verifier',
        }),
      }),
      {
        CRAFT_WEBUI_FEISHU_APP_ID: 'cli_test',
        CRAFT_WEBUI_FEISHU_APP_SECRET: 'feishu-secret',
        CRAFT_WEBUI_FEISHU_ALLOW_ALL_USERS: 'true',
        STORYFLOW_CLIENT_SESSION_JWT_CURRENT_KEY_ID: 'client-session-test',
        STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET: CLIENT_SESSION_SECRET,
        STORYFLOW_GATEWAY_JWT_CURRENT_KEY_ID: MODEL_ACCESS_KEY_ID,
        STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: MODEL_ACCESS_SECRET,
        STORYFLOW_ACCESS_ENFORCEMENT: 'legacy',
      },
      async (input) => {
        if (input.toString().endsWith('/open-apis/authen/v2/oauth/token')) {
          return Response.json({ access_token: 'feishu-access-token' })
        }
        if (input.toString().endsWith('/open-apis/authen/v1/user_info')) {
          return Response.json({
            data: {
              open_id: 'ou_test',
              tenant_key: 'tenant_test',
              enterprise_email: 'user@example.com',
            },
          })
        }
        return Response.json({ error: 'unexpected request' }, { status: 500 })
      },
    )

    expect(exchange.status).toBe(200)
    const tokens = await exchange.json() as {
      appSessionToken: string
      modelAccessToken: string
    }

    let upstreamRequest: Request | null = null
    const gatewayEnv = {
      STORYFLOW_GATEWAY_JWT_CURRENT_KEY_ID: MODEL_ACCESS_KEY_ID,
      STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: MODEL_ACCESS_SECRET,
        STORYFLOW_ACCESS_ENFORCEMENT: 'legacy',
      STORYFLOW_GATEWAY_JWT_AUDIENCE: 'storyflow-model-gateway',
      STORYFLOW_GATEWAY_JWT_ISSUER: 'storyflow-auth-broker',
      NEWAPI_API_KEY: 'server-only-newapi-key',
      NEWAPI_UPSTREAM_BASE_URL: 'https://newapi.example.com',
    }
    const accepted = await handleModelGatewayRequest(
      new Request('https://model.example.com/v1/responses', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokens.modelAccessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: [] }),
      }),
      gatewayEnv,
      async (request) => {
        upstreamRequest = request
        return Response.json({ ok: true })
      },
    )
    const rejectedAppSession = await handleModelGatewayRequest(
      new Request('https://model.example.com/v1/responses', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokens.appSessionToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: [] }),
      }),
      gatewayEnv,
    )
    let geminiUpstream: Request | null = null
    const nativeGemini = await handleModelGatewayRequest(
      new Request('https://model.example.com/v1beta/models/gemini-3.1-flash-lite:generateContent', {
        method: 'POST',
        headers: {
          'x-goog-api-key': tokens.modelAccessToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }] }),
      }),
      gatewayEnv,
      async (request) => {
        geminiUpstream = request
        return Response.json({ candidates: [] })
      },
    )

    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ ok: true })
    expect(upstreamRequest?.url).toBe('https://newapi.example.com/v1/responses')
    expect(upstreamRequest?.headers.get('authorization')).toBe('Bearer server-only-newapi-key')
    expect(upstreamRequest?.headers.get('authorization')).not.toContain(tokens.modelAccessToken)
    expect(nativeGemini.status).toBe(200)
    expect(geminiUpstream?.headers.get('x-goog-api-key')).toBe('server-only-newapi-key')
    expect(geminiUpstream?.headers.get('authorization')).toBeNull()
    expect(rejectedAppSession.status).toBe(401)
    expect(await rejectedAppSession.json()).toEqual({
      error: 'Invalid model access token',
      code: 'model_access_token_invalid',
    })
  })
})
