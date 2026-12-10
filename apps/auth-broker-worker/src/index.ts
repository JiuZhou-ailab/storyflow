// input: Desktop client-auth requests, current D1 access state and Feishu/Neon identity responses
// output: Public auth config, verified desktop identity with company scope, revocable client sessions, and operation-safe capability JWTs
// pos: HTTPS auth broker for packaged desktop login without shipping server secrets
import { accessStateReady, grantReleaseGeminiCanary, openAccessSession, readAccess, revokeAccessSession, type AccessStateEnv } from './access-state'
import { billingReady, bindJumengFromFeishu, walletRequest, type BillingEnv } from './billing'
import { accessFailure, accessRequired, ManagedAccessError, tokenFailure, type AccessEnvironment } from '../../../packages/shared/src/auth/managed-access'
import { RELEASE_MODEL_CANARY_AUDIENCE, RELEASE_MODEL_CANARY_HEADER, RELEASE_MODEL_CANARY_SCOPE, releaseModelCanaryTokenHash } from '../../../packages/shared/src/auth/release-model-canary'
import type { WalletView } from '../../../packages/shared/src/billing'
import { createRemoteJWKSet, customFetch, decodeProtectedHeader, importPKCS8, jwtVerify, SignJWT, type JWTPayload } from 'jose'

export interface Env extends AccessEnvironment, AccessStateEnv, BillingEnv {
  CRAFT_WEBUI_FEISHU_APP_ID?: string
  CRAFT_WEBUI_FEISHU_APP_SECRET?: string
  CRAFT_WEBUI_FEISHU_SCOPE?: string
  CRAFT_WEBUI_FEISHU_AUTH_BASE_URL?: string
  CRAFT_WEBUI_FEISHU_API_BASE_URL?: string
  CRAFT_WEBUI_FEISHU_INTERNAL_TENANT_KEYS?: string
  CRAFT_WEBUI_FEISHU_ALLOW_ALL_USERS?: string
  CRAFT_WEBUI_NEON_AUTH_BASE_URL?: string
  CRAFT_WEBUI_NEON_AUTH_JWKS_URL?: string
  CRAFT_WEBUI_NEON_AUTH_ISSUER?: string
  CRAFT_WEBUI_NEON_AUTH_AUDIENCE?: string
  CRAFT_WEBUI_NEON_AUTH_USERNAME_EMAIL_DOMAIN?: string
  STORYFLOW_CLIENT_SESSION_JWT_CURRENT_KEY_ID?: string
  STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET?: string
  STORYFLOW_CLIENT_SESSION_JWT_PREVIOUS_KEY_ID?: string
  STORYFLOW_CLIENT_SESSION_JWT_PREVIOUS_SECRET?: string
  STORYFLOW_GATEWAY_JWT_CURRENT_KEY_ID?: string
  STORYFLOW_GATEWAY_JWT_CURRENT_SECRET?: string
  STORYFLOW_GATEWAY_JWT_PREVIOUS_KEY_ID?: string
  STORYFLOW_GATEWAY_JWT_PREVIOUS_SECRET?: string
  STORYFLOW_GATEWAY_JWT_AUDIENCE?: string
  STORYFLOW_GATEWAY_JWT_ISSUER?: string
  STORYFLOW_SKILLS_MARKET_JWT_CURRENT_KEY_ID?: string
  STORYFLOW_SKILLS_MARKET_JWT_CURRENT_SECRET?: string
  STORYFLOW_TOOL_GATEWAY_JWT_CURRENT_KEY_ID?: string
  STORYFLOW_TOOL_GATEWAY_JWT_PRIVATE_KEY?: string
  STORYFLOW_TOOL_GATEWAY_JWT_AUDIENCE?: string
  STORYFLOW_TOOL_GATEWAY_JWT_ISSUER?: string
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

interface FeishuUserInfo {
  openId: string
  tenantKey?: string
  email?: string
  enterpriseEmail?: string
  name?: string
  avatarUrl?: string
  unionId?: string
}

interface NeonIdentity {
  provider: 'feishu' | 'neon'
  subject: string
  userId: string
  email?: string
  emailVerified?: boolean
  name?: string
}

interface ClientSessionPayload extends JWTPayload {
  scope?: unknown
  model_tier?: unknown
  sid?: string
  auth_time?: unknown
  user_name?: unknown
  organization_id?: unknown
  jumeng_binding_status?: unknown
}

const DEFAULT_FEISHU_API_BASE_URL = 'https://open.feishu.cn'
const DEFAULT_GATEWAY_AUDIENCE = 'storyflow-model-gateway'
const DEFAULT_GATEWAY_ISSUER = 'storyflow-auth-broker'
const DEFAULT_CLIENT_SESSION_AUDIENCE = 'storyflow-client-auth'
const DEFAULT_SKILLS_MARKET_AUDIENCE = 'storyflow-skills-market'
const DEFAULT_TOOL_GATEWAY_AUDIENCE = 'storyflow-tool-gateway'
const STORYFLOW_ORGANIZATION_ID = 'storyflow'
const DEFAULT_CURRENT_KEY_ID = 'current'
const CLIENT_SESSION_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60
const MODEL_ACCESS_SCOPES = ['model:chat', 'model:video', 'catalog:read']
const MODEL_ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60
const MODEL_ACCESS_TOKEN_MIN_REMAINING_SECONDS = 12 * 60 * 60 + 5 * 60
const MODEL_CANARY_ACCESS_TOKEN_TTL_SECONDS = 20 * 60
const SKILLS_MARKET_TOKEN_TTL_SECONDS = 300
const TOOL_ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60
const MAX_CRYPTO_CACHE_ENTRIES = 16

const textEncoder = new TextEncoder()
const hmacKeyCache = new Map<string, CryptoKey>()
const toolPrivateKeyCache = new Map<string, CryptoKey>()
const remoteJwksCache = new WeakMap<FetchLike, Map<string, ReturnType<typeof createRemoteJWKSet>>>()

async function getHmacKey(secret: string): Promise<CryptoKey> {
  const cached = hmacKeyCache.get(secret)
  if (cached) return cached
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
  if (hmacKeyCache.size >= MAX_CRYPTO_CACHE_ENTRIES) {
    const oldest = hmacKeyCache.keys().next().value
    if (oldest !== undefined) hmacKeyCache.delete(oldest)
  }
  hmacKeyCache.set(secret, key)
  return key
}

async function getToolSigningKey(privateKeyPem: string): Promise<CryptoKey> {
  const cached = toolPrivateKeyCache.get(privateKeyPem)
  if (cached) return cached
  const key = await importPKCS8(privateKeyPem, 'ES256')
  if (toolPrivateKeyCache.size >= MAX_CRYPTO_CACHE_ENTRIES) {
    const oldest = toolPrivateKeyCache.keys().next().value
    if (oldest !== undefined) toolPrivateKeyCache.delete(oldest)
  }
  toolPrivateKeyCache.set(privateKeyPem, key)
  return key
}

function getRemoteJWKSet(
  jwksUrl: string,
  fetchImpl: FetchLike,
): ReturnType<typeof createRemoteJWKSet> {
  let byUrl = remoteJwksCache.get(fetchImpl)
  if (!byUrl) {
    byUrl = new Map()
    remoteJwksCache.set(fetchImpl, byUrl)
  }
  const cached = byUrl.get(jwksUrl)
  if (cached) return cached
  const jwks = createRemoteJWKSet(new URL(jwksUrl), { [customFetch]: fetchImpl })
  if (byUrl.size >= MAX_CRYPTO_CACHE_ENTRIES) {
    const oldest = byUrl.keys().next().value
    if (oldest !== undefined) byUrl.delete(oldest)
  }
  byUrl.set(jwksUrl, jwks)
  return jwks
}
export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env, fetch)
  },
}

export async function handleRequest(request: Request, env: Env, fetchImpl: FetchLike = fetch): Promise<Response> {
  try { return await routeRequest(request, env, fetchImpl) }
  catch (error) {
    if (error instanceof ManagedAccessError) return accessFailure(error.reason, 'identity')
    throw error
  }
}

async function routeRequest(
  request: Request,
  env: Env,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const url = new URL(request.url)

  if (url.pathname === '/health') {
    return Response.json({ status: 'ok' })
  }

  if (url.pathname === '/ready') {
    if (request.method !== 'GET') {
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'GET' } },
      )
    }
    return await getBrokerReadinessError(env)
      ? Response.json(
          { status: 'not_ready', code: 'configuration_invalid' },
          { status: 503 },
        )
      : Response.json({ status: 'ready' })
  }

  if (url.pathname === '/api/client-auth/feishu/config' && request.method === 'GET') {
    const appId = readString(env.CRAFT_WEBUI_FEISHU_APP_ID)
    const appSecret = readString(env.CRAFT_WEBUI_FEISHU_APP_SECRET)
    if (!appId || !appSecret) {
      return Response.json({ enabled: false })
    }

    const scope = readString(env.CRAFT_WEBUI_FEISHU_SCOPE)?.split(/[\s,]+/)
      .filter(value => value !== 'contact:user.phone:readonly').join(' ')
    const authBaseUrl = readString(env.CRAFT_WEBUI_FEISHU_AUTH_BASE_URL)
    return Response.json({
      enabled: true,
      appId,
      ...(scope ? { scope } : {}),
      ...(authBaseUrl ? { authBaseUrl } : {}),
    })
  }

  if (url.pathname === '/api/client-auth/feishu/exchange' && request.method === 'POST') {
    return exchangeFeishuCode(request, env, fetchImpl)
  }

  if (url.pathname === '/api/client-auth/neon/exchange' && request.method === 'POST') {
    return exchangeNeonToken(request, env, fetchImpl)
  }

  if (url.pathname === '/api/client-auth/session/revoke' && request.method === 'POST') {
    const token = readBearerToken(request.headers.get('authorization'))
    if (!token) return accessFailure('token_missing', 'identity')
    try {
      const session = await verifyClientSessionToken(token, env, 0, false)
      await revokeAccessSession(env, { sub: session.subject, sid: session.sid })
      return new Response(null, { status: 204 })
    } catch (error) {
      return accessFailure(error instanceof ManagedAccessError ? error.reason : tokenFailure(error), 'identity')
    }
  }

  if (url.pathname === '/api/client-auth/token' && request.method === 'POST') {
    return refreshClientAuthToken(request, env)
  }

  if (url.pathname === '/api/client-auth/skills-market/token' && request.method === 'POST') {
    return issueSkillsMarketToken(request, env)
  }

  if (url.pathname === '/api/client-auth/tools/token' && request.method === 'POST') {
    return issueToolAccessToken(request, env)
  }

  if (url.pathname === '/api/client-auth/wallet' || url.pathname.startsWith('/api/client-auth/wallet/')) {
    const auth = await authorizeClientSession(request, env, 0)
    if (auth instanceof Response) return auth
    return walletRequest(request, env, auth.session.subject, fetchImpl, auth.session.jumengBindingStatus)
  }

  return Response.json({ error: 'Not found' }, { status: 404 })
}

async function exchangeFeishuCode(
  request: Request,
  env: Env,
  fetchImpl: FetchLike,
): Promise<Response> {
  const appId = readString(env.CRAFT_WEBUI_FEISHU_APP_ID)
  const appSecret = readString(env.CRAFT_WEBUI_FEISHU_APP_SECRET)
  if (!appId || !appSecret) {
    return Response.json({ error: 'Feishu login is not configured' }, { status: 404 })
  }

  const body = await readJsonObject(request)
  const code = readString(body.code)
  const redirectUri = readString(body.redirectUri)
  const codeVerifier = readString(body.codeVerifier)
  if (!code) return Response.json({ error: 'Feishu authorization code is required' }, { status: 400 })
  if (!redirectUri || !isLoopbackRedirectUri(redirectUri)) {
    return Response.json({ error: 'Feishu redirect URI must be a loopback callback' }, { status: 400 })
  }
  if (!codeVerifier) return Response.json({ error: 'Feishu PKCE code verifier is required' }, { status: 400 })
  const tokenConfigError = getTokenIssuanceConfigError(env)
  if (tokenConfigError) return Response.json({ error: tokenConfigError }, { status: 503 })

  try {
    const apiBaseUrl = readString(env.CRAFT_WEBUI_FEISHU_API_BASE_URL) ?? DEFAULT_FEISHU_API_BASE_URL
    const tokenRes = await fetchImpl(`${apiBaseUrl}/open-apis/authen/v2/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: appId,
        client_secret: appSecret,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }),
    })
    const tokenBody = await parseJsonObject(tokenRes)
    if (!tokenRes.ok) {
      return Response.json({ error: formatProviderError('Feishu token exchange failed', tokenBody) }, { status: 401 })
    }

    const accessToken = readString(tokenBody.access_token)
      ?? readString(tokenBody.user_access_token)
      ?? readString(readObject(tokenBody.data)?.access_token)
      ?? readString(readObject(tokenBody.data)?.user_access_token)
    if (!accessToken) {
      return Response.json({ error: 'Feishu token exchange response did not include access_token' }, { status: 401 })
    }

    const userRes = await fetchImpl(`${apiBaseUrl}/open-apis/authen/v1/user_info`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    const userBody = await parseJsonObject(userRes)
    if (!userRes.ok) {
      return Response.json({ error: formatProviderError('Feishu user info request failed', userBody) }, { status: 401 })
    }

    const user = normalizeFeishuUser(readObject(userBody.data) ?? userBody)
    if (!isFeishuUserAllowed(user, env)) {
      return Response.json({ error: 'Registration required' }, { status: 403 })
    }

    const email = normalizeEmail(user.enterpriseEmail ?? user.email)
    const organizationId = isFeishuUserInternal(user, env) ? STORYFLOW_ORGANIZATION_ID : undefined
    const publicUser = {
      provider: 'feishu',
      userId: user.openId,
      ...(organizationId ? { organizationId } : {}),
      ...(email ? { email } : {}),
      ...(user.name ? { name: user.name } : {}),
      ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
    }
    const subject = `feishu:${user.openId}`
    const unionId = user.unionId
    const tokens = await createAuthTokens(env, subject, 'pro', user.name, organizationId, {
      bindJumeng: unionId ? () => bindJumengFromFeishu(env, subject, unionId, fetchImpl) : undefined,
    })

    return Response.json({
      ok: true,
      user: publicUser,
      ...tokens,
    })
  } catch (error) {
    if (error instanceof ManagedAccessError) return accessFailure(error.reason, 'identity')
    return Response.json({ error: error instanceof Error ? error.message : 'Feishu exchange failed' }, { status: 401 })
  }
}

async function exchangeNeonToken(
  request: Request,
  env: Env,
  fetchImpl: FetchLike,
): Promise<Response> {
  if (!readString(env.CRAFT_WEBUI_NEON_AUTH_BASE_URL)) {
    return Response.json({ error: 'Neon Auth is not configured' }, { status: 404 })
  }

  const body = await readJsonObject(request).catch((): Record<string, unknown> => ({}))
  const token = readBearerToken(request.headers.get('authorization'))
    ?? readString(body.token)
  if (!token) {
    return Response.json({ error: 'Neon Auth token is required' }, { status: 400 })
  }
  const tokenConfigError = getTokenIssuanceConfigError(env)
  if (tokenConfigError) return Response.json({ error: tokenConfigError }, { status: 503 })
  const neonConfigError = getNeonAuthConfigError(env)
  if (neonConfigError) return Response.json({ error: neonConfigError }, { status: 503 })
  try {
    const identity = await verifyNeonProviderToken(token, env, fetchImpl)
    const tokens = await createAuthTokens(
      env,
      identity.subject,
      'standard',
      identity.name,
    )

    return Response.json({
      ok: true,
      user: {
        provider: 'neon',
        userId: identity.userId,
        ...(identity.email ? { email: identity.email } : {}),
        ...(identity.emailVerified !== undefined ? { emailVerified: identity.emailVerified } : {}),
        ...(identity.name ? { name: identity.name } : {}),
      },
      ...tokens,
    })
  } catch (error) {
    if (error instanceof ManagedAccessError) return accessFailure(error.reason, 'identity')
    return Response.json({ error: error instanceof Error ? error.message : 'Invalid Neon Auth token' }, { status: 401 })
  }
}

async function refreshClientAuthToken(
  request: Request,
  env: Env,
): Promise<Response> {
  const tokenConfigError = getTokenIssuanceConfigError(env)
  if (tokenConfigError) return Response.json({ error: tokenConfigError }, { status: 503 })
  const authorization = await authorizeClientSession(request, env)
  if (authorization instanceof Response) return authorization
  const { session } = authorization
  const canaryProof = request.headers.get(RELEASE_MODEL_CANARY_HEADER)
  let modelCanaryAccessToken: string | undefined
  if (canaryProof !== null) {
    const geminiTokenHash = await verifyReleaseModelCanaryProof(env, request, canaryProof)
    if (!geminiTokenHash) {
      return Response.json({ code: 'release_model_canary_proof_invalid' }, { status: 401 })
    }
    if (session.scopes && !session.scopes.includes('model:chat')) return accessFailure('scope_denied', 'identity')
    modelCanaryAccessToken = await createModelAccessToken(
      env, session.subject, session.modelTier, session.userName,
      session.authenticatedAtSeconds + CLIENT_SESSION_TOKEN_TTL_SECONDS, session.sid,
      ['model:chat', RELEASE_MODEL_CANARY_SCOPE], MODEL_CANARY_ACCESS_TOKEN_TTL_SECONDS,
    )
    await grantReleaseGeminiCanary(env, geminiTokenHash, MODEL_CANARY_ACCESS_TOKEN_TTL_SECONDS)
  }
  return Response.json({
    ok: true,
    ...await createAuthTokens(
      env,
      session.subject,
      session.modelTier,
      session.userName,
      session.organizationId,
      session,
    ),
    ...(modelCanaryAccessToken ? { modelCanaryAccessToken } : {}),
  })
}

async function verifyReleaseModelCanaryProof(env: Env, request: Request, proof: string): Promise<string | undefined> {
  const key = getCurrentClientSessionKey(env)
  const token = readBearerToken(request.headers.get('authorization'))
  if (!key || !token) return
  try {
    const { payload } = await jwtVerify(proof, await getHmacKey(key.secret), {
      algorithms: ['HS256'],
      audience: RELEASE_MODEL_CANARY_AUDIENCE,
      maxTokenAge: '2m',
      requiredClaims: ['exp', 'sub', 'gemini_token_hash'],
    })
    const hash = payload.gemini_token_hash
    if (typeof hash !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(hash)) return
    if (payload.sub === await releaseModelCanaryTokenHash(token)) return hash
  } catch { return }
}

async function issueSkillsMarketToken(
  request: Request,
  env: Env,
): Promise<Response> {
  const configError = getSkillsMarketTokenConfigError(env)
  if (configError) return Response.json({ error: configError }, { status: 503 })
  const authorization = await authorizeClientSession(
    request,
    env,
    SKILLS_MARKET_TOKEN_TTL_SECONDS,
  )
  if (authorization instanceof Response) return authorization
  const { session } = authorization
  return Response.json({
    ok: true,
    marketPublishToken: await createSkillsMarketPublishToken(
      env,
      session.subject,
      session.userName,
      session.organizationId,
      session.authenticatedAtSeconds + CLIENT_SESSION_TOKEN_TTL_SECONDS,
      session.sid,
      session.scopes,
    ),
    expiresInSeconds: SKILLS_MARKET_TOKEN_TTL_SECONDS,
  })
}

async function issueToolAccessToken(
  request: Request,
  env: Env,
): Promise<Response> {
  const configError = await getToolAccessTokenConfigError(env)
  if (configError) return Response.json({ error: configError }, { status: 503 })
  const authorization = await authorizeClientSession(request, env)
  if (authorization instanceof Response) return authorization
  const { session } = authorization
  return Response.json({
    ok: true,
    toolAccessToken: await createToolAccessToken(
      env,
      session.subject,
      session.authenticatedAtSeconds + CLIENT_SESSION_TOKEN_TTL_SECONDS,
      session.sid,
      session.scopes,
    ),
  })
}

async function authorizeClientSession(
  request: Request,
  env: Env,
  minimumRemainingSeconds = MODEL_ACCESS_TOKEN_MIN_REMAINING_SECONDS,
): Promise<{ session: Awaited<ReturnType<typeof verifyClientSessionToken>> } | Response> {
  const token = readBearerToken(request.headers.get('authorization'))
  if (!token) return invalidClientSessionResponse()

  let session: Awaited<ReturnType<typeof verifyClientSessionToken>>
  try {
    session = await verifyClientSessionToken(token, env, minimumRemainingSeconds)
  } catch (error) {
    return accessRequired(env) ? accessFailure(error instanceof ManagedAccessError ? error.reason : tokenFailure(error), 'identity') : invalidClientSessionResponse()
  }
  return { session }
}

async function verifyClientSessionToken(
  token: string,
  env: Env,
  minimumRemainingSeconds = MODEL_ACCESS_TOKEN_MIN_REMAINING_SECONDS,
  checkAccess = true,
): Promise<{
  sid?: string
  scopes?: string[]
  subject: string
  modelTier: 'standard' | 'pro'
  authenticatedAtSeconds: number
  userName?: string
  organizationId?: string
  jumengBindingStatus?: WalletView['jumengBindingStatus']
}> {
  const kid = decodeProtectedHeader(token).kid
  if (typeof kid !== 'string' || !kid.trim()) throw new Error('Client session token key id is required')

  const key = [getCurrentClientSessionKey(env), getPreviousClientSessionKey(env)]
    .find(candidate => candidate?.id === kid)
  if (!key) throw new Error('Client session token key is unknown')

  const { payload } = await jwtVerify<ClientSessionPayload>(
    token,
    await getHmacKey(key.secret),
    {
      algorithms: ['HS256'],
      issuer: DEFAULT_GATEWAY_ISSUER,
      audience: DEFAULT_CLIENT_SESSION_AUDIENCE,
    },
  )
  if (accessRequired(env) && !readString(payload.sid)) throw new ManagedAccessError('legacy_session')
  const subject = readString(payload.sub)
  if (!subject) throw new Error('Client session subject is required')
  // ponytail: accept the published pre-0019 scope until 90 days after the last deployed
  // issuer of model:issue is retired (including rollback paths); verify deployment evidence
  // before removal. New sessions use capability:issue without extending original expiry.
  if (payload.scope !== 'capability:issue' && payload.scope !== 'model:issue') {
    throw new Error('Client session scope is invalid')
  }
  if (payload.model_tier !== 'standard' && payload.model_tier !== 'pro') {
    throw new Error('Client session model tier is invalid')
  }
  const authenticatedAtSeconds = typeof payload.auth_time === 'number'
    ? payload.auth_time
    : payload.iat
  const nowSeconds = Math.floor(Date.now() / 1000)
  const expiresAtSeconds = typeof authenticatedAtSeconds === 'number'
    ? authenticatedAtSeconds + CLIENT_SESSION_TOKEN_TTL_SECONDS
    : 0
  if (
    typeof authenticatedAtSeconds !== 'number'
    || !Number.isFinite(authenticatedAtSeconds)
    || authenticatedAtSeconds > nowSeconds + 60
    || expiresAtSeconds <= nowSeconds + minimumRemainingSeconds
  ) {
    throw new Error('Client session authentication time is invalid')
  }
  const sid = readString(payload.sid)
  const policy = accessRequired(env) && checkAccess ? await readAccess(env, { sub: subject, sid }) : undefined
  const userName = normalizeUserName(payload.user_name)
  const organizationId = readString(payload.organization_id)
  return {
    subject,
    sid,
    scopes: policy?.scopes,
    modelTier: payload.model_tier,
    authenticatedAtSeconds,
    ...(userName ? { userName } : {}),
    ...(organizationId ? { organizationId } : {}),
    ...(payload.jumeng_binding_status === 'lookup_failed' && { jumengBindingStatus: 'lookup_failed' }),
  }
}

function invalidClientSessionResponse(): Response {
  return Response.json(
    {
      error: 'Invalid client session token',
      code: 'client_session_token_invalid',
    },
    { status: 401 },
  )
}

async function createAuthTokens(
  env: Env,
  subject: string,
  modelTier: 'standard' | 'pro',
  userName?: string,
  organizationId?: string,
  options: {
    authenticatedAtSeconds?: number
    sid?: string
    jumengBindingStatus?: WalletView['jumengBindingStatus']
    bindJumeng?: () => Promise<WalletView['jumengBindingStatus']>
  } = {},
): Promise<{ appSessionToken: string, modelAccessToken: string }> {
  const authenticationTime = options.authenticatedAtSeconds ?? Math.floor(Date.now() / 1000)
  const clientSessionExpiresAt = authenticationTime + CLIENT_SESSION_TOKEN_TTL_SECONDS
  const sid = accessRequired(env) ? options.sid ?? await openAccessSession(env, subject, authenticationTime, clientSessionExpiresAt) : undefined
  const policy = accessRequired(env) ? await readAccess(env, { sub: subject, sid }) : undefined
  const modelScopes = MODEL_ACCESS_SCOPES.filter(scope => !policy || policy.scopes.includes(scope))
  const jumengBindingStatus = options.jumengBindingStatus ?? await options.bindJumeng?.()
  return {
    appSessionToken: await createClientSessionToken(
      env,
      subject,
      modelTier,
      userName,
      organizationId,
      authenticationTime,
      sid,
      jumengBindingStatus,
    ),
    modelAccessToken: await createModelAccessToken(env, subject, modelTier, userName, clientSessionExpiresAt, sid, modelScopes),
  }
}

async function createClientSessionToken(
  env: Env,
  subject: string,
  modelTier: 'standard' | 'pro',
  userName?: string,
  organizationId?: string,
  authenticatedAtSeconds = Math.floor(Date.now() / 1000),
  sid?: string,
  jumengBindingStatus?: WalletView['jumengBindingStatus'],
): Promise<string> {
  const key = getCurrentClientSessionKey(env)
  if (!key) throw new Error('Client session token signing is not configured')
  const nowSeconds = Math.floor(Date.now() / 1000)
  const expiresAtSeconds = authenticatedAtSeconds + CLIENT_SESSION_TOKEN_TTL_SECONDS
  if (expiresAtSeconds <= nowSeconds) throw new Error('Client session has reached its maximum lifetime')

  return new SignJWT({
    scope: 'capability:issue',
    ...(sid ? { sid } : {}),
    model_tier: modelTier,
    auth_time: authenticatedAtSeconds,
    ...(userName ? { user_name: userName } : {}),
    ...(organizationId ? { organization_id: organizationId } : {}),
    ...(jumengBindingStatus ? { jumeng_binding_status: jumengBindingStatus } : {}),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT', kid: key.id })
    .setIssuer(DEFAULT_GATEWAY_ISSUER)
    .setAudience(DEFAULT_CLIENT_SESSION_AUDIENCE)
    .setSubject(subject)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(expiresAtSeconds)
    .sign(await getHmacKey(key.secret))
}

async function createModelAccessToken(
  env: Env,
  subject: string,
  modelTier: 'standard' | 'pro',
  userName: string | undefined,
  parentExpiresAtSeconds: number,
  sid: string | undefined,
  scopes: string[],
  ttlSeconds = MODEL_ACCESS_TOKEN_TTL_SECONDS,
): Promise<string> {
  const key = getCurrentModelAccessKey(env)
  if (!key) throw new Error('Model access token signing is not configured')
  const nowSeconds = Math.floor(Date.now() / 1000)
  const expiresAtSeconds = Math.min(nowSeconds + ttlSeconds, parentExpiresAtSeconds)
  if (expiresAtSeconds <= nowSeconds) throw new Error('Client session has reached its maximum lifetime')

  return new SignJWT({
    scopes,
    ...(sid ? { sid } : {}),
    model_tier: modelTier,
    ...(userName ? { user_name: userName } : {}),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT', kid: key.id })
    .setIssuer(readString(env.STORYFLOW_GATEWAY_JWT_ISSUER) ?? DEFAULT_GATEWAY_ISSUER)
    .setAudience(readString(env.STORYFLOW_GATEWAY_JWT_AUDIENCE) ?? DEFAULT_GATEWAY_AUDIENCE)
    .setSubject(subject)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(expiresAtSeconds)
    .sign(await getHmacKey(key.secret))
}

async function createToolAccessToken(
  env: Env,
  subject: string,
  parentExpiresAtSeconds?: number,
  sid?: string,
  allowedScopes?: string[],
): Promise<string> {
  const key = getCurrentToolAccessKey(env)
  if (!key) throw new Error('Tool access token signing is not configured')
  const nowSeconds = Math.floor(Date.now() / 1000)
  const expiresAtSeconds = Math.min(
    nowSeconds + TOOL_ACCESS_TOKEN_TTL_SECONDS,
    parentExpiresAtSeconds ?? Number.POSITIVE_INFINITY,
  )
  if (expiresAtSeconds <= nowSeconds) throw new Error('Client session has reached its maximum lifetime')

  return new SignJWT({ scopes: ['web:search', 'web:scrape'].filter(scope => !allowedScopes || allowedScopes.includes(scope)), ...(sid ? { sid } : {}) })
    .setProtectedHeader({ alg: 'ES256', typ: 'JWT', kid: key.id })
    .setIssuer(readString(env.STORYFLOW_TOOL_GATEWAY_JWT_ISSUER) ?? DEFAULT_GATEWAY_ISSUER)
    .setAudience(readString(env.STORYFLOW_TOOL_GATEWAY_JWT_AUDIENCE) ?? DEFAULT_TOOL_GATEWAY_AUDIENCE)
    .setSubject(subject)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(expiresAtSeconds)
    .sign(await getToolSigningKey(key.privateKey))
}

async function createSkillsMarketPublishToken(
  env: Env,
  subject: string,
  userName?: string,
  organizationId?: string,
  parentExpiresAtSeconds?: number,
  sid?: string,
  allowedScopes?: string[],
): Promise<string> {
  const key = getCurrentSkillsMarketKey(env)
  if (!key) throw new Error('Skills Market token signing is not configured')
  const nowSeconds = Math.floor(Date.now() / 1000)
  const expiresAtSeconds = Math.min(
    nowSeconds + SKILLS_MARKET_TOKEN_TTL_SECONDS,
    parentExpiresAtSeconds ?? Number.POSITIVE_INFINITY,
  )
  if (expiresAtSeconds <= nowSeconds) throw new Error('Client session has reached its maximum lifetime')

  return new SignJWT({
    scopes: ['skills:read', 'skills:publish'].filter(scope => !allowedScopes || allowedScopes.includes(scope)),
    ...(sid ? { sid } : {}),
    ...(userName ? { user_name: userName } : {}),
    ...(organizationId ? { organization_id: organizationId } : {}),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT', kid: key.id })
    .setIssuer(DEFAULT_GATEWAY_ISSUER)
    .setAudience(DEFAULT_SKILLS_MARKET_AUDIENCE)
    .setSubject(subject)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(expiresAtSeconds)
    .sign(await getHmacKey(key.secret))
}

function getTokenIssuanceConfigError(env: Env): string | null {
  const clientSessionKey = getCurrentClientSessionKey(env)
  const modelAccessKey = getCurrentModelAccessKey(env)
  if (!clientSessionKey) return 'Client session token signing is not configured'
  if (!modelAccessKey) return 'Model access token signing is not configured'
  if (
    clientSessionKey.secret === modelAccessKey.secret
    || getPreviousClientSessionKey(env)?.secret === modelAccessKey.secret
  ) {
    return 'Client session and model access tokens require separate signing secrets'
  }
  return null
}

async function getBrokerReadinessError(env: Env): Promise<string | null> {
  if (accessRequired(env) && !await accessStateReady(env)) return 'Authorization state is unavailable'
  if (env.STORYFLOW_BILLING_ENABLED === 'true' && !await billingReady(env)) return 'Wallet is unavailable'
  const tokenError = getTokenIssuanceConfigError(env)
  if (tokenError) return tokenError
  const toolTokenError = await getToolAccessTokenConfigError(env)
  if (toolTokenError) return toolTokenError
  const marketTokenError = getSkillsMarketTokenConfigError(env)
  if (marketTokenError) return marketTokenError
  const hasFeishu = !!readString(env.CRAFT_WEBUI_FEISHU_APP_ID)
    && !!readString(env.CRAFT_WEBUI_FEISHU_APP_SECRET)
  const neonBaseUrl = readString(env.CRAFT_WEBUI_NEON_AUTH_BASE_URL)
  if (!hasFeishu && !neonBaseUrl) return 'No login provider is configured'
  if (neonBaseUrl) return getNeonAuthConfigError(env)
  return null
}

function getNeonAuthConfigError(env: Env): string | null {
  try {
    normalizeNeonAuthUrl(env.CRAFT_WEBUI_NEON_AUTH_BASE_URL)
    normalizeNeonAuthUrl(env.CRAFT_WEBUI_NEON_AUTH_JWKS_URL)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : 'Neon Auth URL is invalid'
  }
}

function getCurrentClientSessionKey(env: Env): { id: string, secret: string } | null {
  const secret = readString(env.STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET)
  if (!secret) return null
  return {
    id: readString(env.STORYFLOW_CLIENT_SESSION_JWT_CURRENT_KEY_ID) ?? DEFAULT_CURRENT_KEY_ID,
    secret,
  }
}

function getPreviousClientSessionKey(env: Env): { id: string, secret: string } | null {
  const id = readString(env.STORYFLOW_CLIENT_SESSION_JWT_PREVIOUS_KEY_ID)
  const secret = readString(env.STORYFLOW_CLIENT_SESSION_JWT_PREVIOUS_SECRET)
  return id && secret ? { id, secret } : null
}

function getCurrentModelAccessKey(env: Env): { id: string, secret: string } | null {
  const secret = readString(env.STORYFLOW_GATEWAY_JWT_CURRENT_SECRET)
  if (!secret) return null
  return {
    id: readString(env.STORYFLOW_GATEWAY_JWT_CURRENT_KEY_ID) ?? DEFAULT_CURRENT_KEY_ID,
    secret,
  }
}

function getCurrentSkillsMarketKey(env: Env): { id: string, secret: string } | null {
  const secret = readString(env.STORYFLOW_SKILLS_MARKET_JWT_CURRENT_SECRET)
  if (!secret) return null
  return {
    id: readString(env.STORYFLOW_SKILLS_MARKET_JWT_CURRENT_KEY_ID) ?? DEFAULT_CURRENT_KEY_ID,
    secret,
  }
}

function getCurrentToolAccessKey(env: Env): { id: string, privateKey: string } | null {
  const privateKey = readString(env.STORYFLOW_TOOL_GATEWAY_JWT_PRIVATE_KEY)
  if (!privateKey) return null
  return {
    id: readString(env.STORYFLOW_TOOL_GATEWAY_JWT_CURRENT_KEY_ID) ?? DEFAULT_CURRENT_KEY_ID,
    privateKey,
  }
}

async function getToolAccessTokenConfigError(env: Env): Promise<string | null> {
  const toolKey = getCurrentToolAccessKey(env)
  if (!toolKey) return 'Tool access token signing is not configured'
  try {
    await getToolSigningKey(toolKey.privateKey)
    return null
  } catch {
    return 'Tool access token signing key is invalid'
  }
}

function getSkillsMarketTokenConfigError(env: Env): string | null {
  const clientSessionKey = getCurrentClientSessionKey(env)
  const modelAccessKey = getCurrentModelAccessKey(env)
  const marketKey = getCurrentSkillsMarketKey(env)
  if (!marketKey) return 'Skills Market token signing is not configured'
  if (
    marketKey.secret === clientSessionKey?.secret
    || marketKey.secret === modelAccessKey?.secret
    || marketKey.secret === getPreviousClientSessionKey(env)?.secret
  ) {
    return 'Client session, model access, and Skills Market tokens require separate signing secrets'
  }
  return null
}

function normalizeFeishuUser(raw: Record<string, unknown>): FeishuUserInfo {
  const openId = readString(raw.open_id) ?? readString(raw.openId)
  if (!openId) throw new Error('Feishu user info did not include open_id')
  const name = normalizeUserName(raw.name)
    ?? normalizeUserName(raw.en_name)
    ?? normalizeUserName(raw.display_name)
  return {
    openId,
    ...(readString(raw.tenant_key) ?? readString(raw.tenantKey) ? { tenantKey: readString(raw.tenant_key) ?? readString(raw.tenantKey) } : {}),
    ...(readString(raw.email) ? { email: readString(raw.email) } : {}),
    ...(readString(raw.enterprise_email) ?? readString(raw.enterpriseEmail) ? { enterpriseEmail: readString(raw.enterprise_email) ?? readString(raw.enterpriseEmail) } : {}),
    ...(name ? { name } : {}),
    ...(readString(raw.avatar_url) ?? readString(raw.avatarUrl) ? { avatarUrl: readString(raw.avatar_url) ?? readString(raw.avatarUrl) } : {}),
    unionId: readString(raw.union_id),
  }
}

async function verifyNeonProviderToken(
  token: string,
  env: Env,
  fetchImpl: FetchLike,
): Promise<NeonIdentity> {
  const baseUrl = normalizeNeonAuthUrl(env.CRAFT_WEBUI_NEON_AUTH_BASE_URL)
  if (!baseUrl) throw new Error('Neon Auth is not configured')
  const jwksUrl = normalizeNeonAuthUrl(env.CRAFT_WEBUI_NEON_AUTH_JWKS_URL)
    ?? `${baseUrl}/.well-known/jwks.json`
  const origin = new URL(baseUrl).origin
  const issuer = readString(env.CRAFT_WEBUI_NEON_AUTH_ISSUER) ?? origin
  const audience = readString(env.CRAFT_WEBUI_NEON_AUTH_AUDIENCE) ?? origin
  const jwks = getRemoteJWKSet(jwksUrl, fetchImpl)
  const { payload } = await jwtVerify(token, jwks, { issuer, audience })
  return normalizeNeonIdentity(payload)
}

function normalizeNeonIdentity(payload: JWTPayload): NeonIdentity {
  const claims = payload as Record<string, unknown>
  if (readBoolean(claims.banned) === true) throw new Error('Neon Auth user is banned')

  const subject = readString(payload.sub) ?? readString(claims.id)
  if (!subject) throw new Error('Neon Auth token did not include a subject')

  const email = normalizeEmail(readString(claims.email))
  const emailVerified = readBoolean(claims.emailVerified)
    ?? readBoolean(claims.email_verified)
  if (emailVerified !== true) throw new Error('Email verification is required')

  const name = normalizeUserName(claims.name)
  return {
    provider: 'neon',
    subject: `neon:${subject}`,
    userId: subject,
    ...(email ? { email } : {}),
    ...(emailVerified !== undefined ? { emailVerified } : {}),
    ...(name ? { name } : {}),
  }
}

function isFeishuUserAllowed(user: FeishuUserInfo, env: Env): boolean {
  if (readBoolean(env.CRAFT_WEBUI_FEISHU_ALLOW_ALL_USERS) === true) return true
  return isFeishuUserInternal(user, env)
}

function isFeishuUserInternal(user: FeishuUserInfo, env: Env): boolean {
  const tenantKeys = new Set(readCsv(env.CRAFT_WEBUI_FEISHU_INTERNAL_TENANT_KEYS, []))
  return !!user.tenantKey && tenantKeys.has(user.tenantKey)
}

function isLoopbackRedirectUri(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:'
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && url.pathname === '/callback'
  } catch {
    return false
  }
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {}
  return body as Record<string, unknown>
}

async function parseJsonObject(response: Response): Promise<Record<string, unknown>> {
  const body = await response.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {}
  return body as Record<string, unknown>
}

function readObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeUserName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/[\u0000-\u001F\u007F]/g, '').trim()
  return normalized ? normalized.slice(0, 100) : undefined
}

function readBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return undefined
}

function readCsv(value: string | undefined, fallback: string[]): string[] {
  const result = value?.split(',').map(part => part.trim()).filter(Boolean) ?? []
  return result.length > 0 ? Array.from(new Set(result)) : fallback
}

function readBearerToken(header: string | null): string | undefined {
  if (!header) return undefined
  const [scheme, ...rest] = header.trim().split(/\s+/)
  if (scheme?.toLowerCase() !== 'bearer') return undefined
  return readString(rest.join(' '))
}

function normalizeEmail(value: string | undefined): string | undefined {
  return value?.trim().toLowerCase() || undefined
}

function normalizeNeonAuthUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined

  const url = new URL(trimmed)
  const loopbackHttp = url.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !loopbackHttp) {
    throw new Error('Neon Auth URL must use HTTPS, except for loopback development')
  }
  if (url.username || url.password) {
    throw new Error('Neon Auth URL must not contain credentials')
  }
  return url.toString().replace(/\/+$/, '')
}

function formatProviderError(prefix: string, body: Record<string, unknown>): string {
  const message = readString(body.error_description)
    ?? readString(body.error)
    ?? readString(body.message)
    ?? readString(readObject(body.data)?.message)
  return message ? `${prefix}: ${message}` : prefix
}
