// input: Model requests, legacy Catalog reads, and broker-issued Storyflow capability JWTs plus current-access RPC
// output: Currently authorized model calls plus a one-release Catalog compatibility proxy
// pos: Edge authorization boundary that keeps upstream credentials out of desktop builds
import { accessAuthorityReady, currentAccess, accessFailure, accessRequired, tokenFailure, ManagedAccessError, type AccessBinding, type AccessEnvironment } from '../../../packages/shared/src/auth/managed-access'
import { RELEASE_MODEL_CANARY_SCOPE, releaseModelCanaryTokenHash } from '../../../packages/shared/src/auth/release-model-canary'
import { isFreeHostedModel, parseModelPricing, type BillingAdmission, type BillingAuthority, type ModelPricing, type PendingModelUsage, type WalletErrorCode } from '../../../packages/shared/src/billing'
import { extractRayColo, writeBackendMetric, type BackendMetricOutcome, type BillingMetricTier, type MetricsEnv } from '../../../packages/shared/src/backend-metrics'
import { observeModelStream } from './model-stream'
import { normalizeUpstreamError } from './upstream-error'
import { extractRequestedModelFromStream } from './model-json-scanner'
import { parseNewApiModelPricing } from './newapi-pricing'
import { decodeProtectedHeader, jwtVerify, type JWTPayload } from 'jose'
import {
  getManagedModelCatalogVersion,
  managedModelsForCatalogVersion,
  isManagedModelAllowed,
  mergeManagedModelCatalog,
} from '@craft-agent/shared/config/managed-model-catalog'
import type { CustomEndpointApi } from '@craft-agent/shared/config'

export interface Env extends AccessEnvironment, MetricsEnv {
  ACCESS_AUTHORITY?: AccessBinding & { consumeReleaseGeminiCanary?(tokenHash: string): Promise<boolean> }
  STORYFLOW_GATEWAY_JWT_CURRENT_KEY_ID?: string
  STORYFLOW_GATEWAY_JWT_CURRENT_SECRET?: string
  STORYFLOW_GATEWAY_JWT_PREVIOUS_KEY_ID?: string
  STORYFLOW_GATEWAY_JWT_PREVIOUS_SECRET?: string
  STORYFLOW_GATEWAY_JWT_AUDIENCE?: string
  STORYFLOW_GATEWAY_JWT_ISSUER?: string
  NEWAPI_API_KEY?: string
  NEWAPI_UPSTREAM_BASE_URL?: string
  NEWAPI_PRICING_GROUP?: string
  CATALOG_ORIGIN_URL?: string
  CATALOG_ORIGIN_TOKEN?: string
  BILLING_AUTHORITY?: BillingAuthority
  MODEL_RATE_LIMITER?: RateLimitBinding
}

interface RateLimitBinding {
  limit(input: { key: string }): Promise<{ success: boolean }>
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void
}

interface CacheLike {
  match(request: RequestInfo | URL): Promise<Response | undefined>
  put(request: RequestInfo | URL, response: Response): Promise<void>
}

interface CachedModelCatalog {
  modelIds: string[]
  pricingByModel?: Record<string, ModelPricing>
  fetchedAt: number
  pricingFetchedAt?: number
  pricingAttemptedAt?: number
}

// A failed model list fetch can still supply prices for the fallback catalog.
type ModelCatalogResult =
  | { entry: CachedModelCatalog }
  | { entry: null, pricingByModel?: Record<string, ModelPricing> }

type FetchLike = (request: Request) => Promise<Response>

interface GatewayJwtPayload extends JWTPayload {
  sid?: string
  scopes?: unknown
  model_tier?: unknown
  user_name?: unknown
}

interface VerifiedGatewayJwtPayload extends GatewayJwtPayload {
  sub: string
  model_tier: 'standard' | 'pro'
  user_name?: string
}

interface GatewayRequestLogDetails {
  user: string
  user_name?: string
  model_call_id?: string
  attempt?: number
  model?: string
  api?: CustomEndpointApi
  stage?: 'config' | 'billing' | 'upstream'
  status?: number
  phase?: 'headers'
  billing_tier?: BillingMetricTier
  jwt_ms?: number
  body_parse_ms?: number
  auth_ms?: number
  admit_ms?: number
  upstream_headers_ms?: number
  record_usage_ms?: number
  gateway_overhead_ms?: number
  upstream_code?: string
  retryable?: boolean
  correlation_version?: number
  retry_index?: number
  requested_model?: string
  upstream_status?: number
  upstream_ray?: string
  upstream_request_id?: string
  error?: string
}

const DEFAULT_AUDIENCE = 'storyflow-model-gateway'
const DEFAULT_ISSUER = 'storyflow-auth-broker'
const DEFAULT_CURRENT_KEY_ID = 'current'
const MODEL_API_PATHS = new Set([
  '/v1/models',
  '/v1/responses',
  '/v1/chat/completions',
  '/v1/messages',
])
const MANAGED_GEMINI_VIDEO_MODELS = new Set(['gemini-3.1-flash-lite'])
const RELEASE_GEMINI_PATH = '/v1beta/models/gemini-3.8-flash:generateContent'
const RELEASE_GEMINI_BODY = '{"contents":[{"role":"user","parts":[{"text":"Reply with OK."}]}],"generationConfig":{"maxOutputTokens":64,"thinkingConfig":{"thinkingLevel":"low"}}}'
const USAGE_SCAN_MAX_PAGES = 4
const USAGE_SCAN_BUDGET_MS = 40_000
const USAGE_RECEIPT_TIMEOUT_MS = 5_000
// Each row uses one connection at a time, leaving room under Workers' six-connection limit.
const USAGE_SCAN_CONCURRENCY = 4
const BILLING_RPC_RETRY_BASE_MS = 150
const MODEL_CATALOG_CACHE_TTL_MS = 45_000
const MODEL_CATALOG_CACHE_STALE_MS = 120_000
const MODEL_CATALOG_UPSTREAM_TIMEOUT_MS = 5_000
// Pricing is display-only (upstream answers in ~0.1s); a stalled pricing endpoint must not
// hold the catalog for the full upstream timeout. Timed-out pricing falls back to the cached map.
const MODEL_PRICING_UPSTREAM_TIMEOUT_MS = 1_500
const MODEL_PRICING_RETRY_INTERVAL_MS = 15_000
const MAX_CACHE_ENTRIES = 16
const RETRYABLE_BILLING_RPC_RE = /d1 db is overloaded|\bdb overloaded\b|too many resources consumed|too many requests queued|requests queued for too long|\b7429\b|network connection lost|workers runtime canceled this request|storage caused object to be reset|d1 db reset|d1 reset|cannot resolve d1 db due to transient issue|sqlite_busy|database is locked/i
const NON_RETRYABLE_SQLITE_RE = /sqlite_constraint|unique constraint failed|check constraint failed|foreign key constraint failed|not null constraint failed|sqlite_error|syntax error|no such table|no such column/i

const textEncoder = new TextEncoder()
const gatewayHmacKeyCache = new Map<string, CryptoKey>()
const modelCatalogCacheByFetch = new WeakMap<FetchLike, Map<string, CachedModelCatalog>>()

class ForbiddenGatewayTokenError extends Error {}

export default {
  fetch(request: Request, env: Env, ctx?: ExecutionContextLike): Promise<Response> {
    return handleRequest(request, env, fetch, ctx)
  },
  scheduled(_controller: unknown, env: Env): Promise<void> {
    return handleScheduled(env, fetch)
  },
}

export async function handleRequest(
  request: Request,
  env: Env,
  fetchImpl: FetchLike = fetch,
  ctx?: ExecutionContextLike,
  edgeCache?: CacheLike,
): Promise<Response> {
  const requestUrl = new URL(request.url)

  if (requestUrl.pathname === '/health') {
    if (request.method !== 'GET') {
      return methodNotAllowed('GET')
    }
    return Response.json({ status: 'ok' })
  }

  if (requestUrl.pathname === '/ready') {
    if (request.method !== 'GET') {
      return methodNotAllowed('GET')
    }
    const readinessError = !await accessAuthorityReady(env) ? 'dependency_unavailable'
      : !await billingAuthorityReady(env) ? 'wallet_unavailable'
        : await getGatewayReadinessError(env, fetchImpl)
    return readinessError
      ? Response.json(
          { status: 'not_ready', code: readinessError },
          { status: 503 },
        )
      : Response.json({ status: 'ready' })
  }

  const geminiModel = geminiModelFromPath(requestUrl.pathname)
  const isAnthropic = requestUrl.pathname === '/v1/messages'
  const isCatalog = isLegacyCatalogPath(requestUrl.pathname)
  if (!MODEL_API_PATHS.has(requestUrl.pathname) && !geminiModel && !isCatalog) {
    return Response.json({ error: 'Unknown model gateway route' }, { status: 404 })
  }
  const allowedMethod = requestUrl.pathname === '/v1/models' || isCatalog ? 'GET' : 'POST'
  if (request.method !== allowedMethod) {
    return methodNotAllowed(allowedMethod)
  }

  const startedAt = Date.now()
  const isModelCatalogPath = requestUrl.pathname === '/v1/models'
  const requiredScope = isCatalog || (accessRequired(env) && isModelCatalogPath)
    ? 'catalog:read'
    : geminiModel && MANAGED_GEMINI_VIDEO_MODELS.has(geminiModel)
      ? 'model:video'
      : 'model:chat'
  const token = geminiModel
    ? readRequiredEnv(request.headers.get('x-goog-api-key') ?? undefined)
      ?? readBearerToken(request.headers.get('authorization'))
    : isAnthropic
      ? readRequiredEnv(request.headers.get('x-api-key') ?? undefined)
        ?? readBearerToken(request.headers.get('authorization'))
      : readBearerToken(request.headers.get('authorization'))
  if (!token) {
    return accessRequired(env) ? modelAccessFailure(request, 'token_missing') : invalidModelAccessTokenResponse()
  }

  let access: VerifiedGatewayJwtPayload
  const jwtStartedAt = Date.now()
  try {
    access = await verifyGatewayJwt(token, env, requiredScope)
  } catch (error) {
    if (accessRequired(env)) return modelAccessFailure(request, error instanceof ForbiddenGatewayTokenError ? 'scope_denied' : tokenFailure(error))
    if (error instanceof ForbiddenGatewayTokenError) {
      return Response.json({ error: error.message }, { status: 403 })
    }
    return invalidModelAccessTokenResponse()
  }
  const jwtMs = Math.max(0, Date.now() - jwtStartedAt)
  const logIdentity = {
    user: access.sub,
    ...(access.user_name ? { user_name: access.user_name } : {}),
  }
  const bodyParseStartedAt = Date.now()
  const requestedModel = request.method === 'POST' ? geminiModel ?? await readRequestedModel(request, logIdentity) : undefined
  const bodyParseMs = request.method === 'POST' ? Math.max(0, Date.now() - bodyParseStartedAt) : 0

  const authStartedAt = Date.now()
  let policy
  try {
    policy = await currentAccess(env, { sub: access.sub, sid: access.sid }, requiredScope, requestedModel ?? undefined)
  } catch (error) {
    const authMs = Math.max(0, Date.now() - authStartedAt)
    if (error instanceof ManagedAccessError) {
      void request.body?.cancel().catch(() => {})
      if (!isCatalog) {
        writeBackendMetric(env.METRICS, {
          event: isModelCatalogPath ? 'model_catalog' : 'model_call',
          service: 'model-gateway',
          outcome: error.reason === 'dependency_unavailable' ? 'unavailable' : 'denied',
          subject: access.sub,
          modelOrOp: requestedModel ?? (isModelCatalogPath ? '/v1/models' : ''),
          routeOrKind: resolveRequestApi(requestUrl.pathname, geminiModel) ?? requestUrl.pathname,
          errorCode: error.reason,
          stageOrUpstreamStatus: 'auth',
          totalMs: Math.max(0, Date.now() - startedAt),
          httpStatus: error.reason === 'dependency_unavailable' ? 503 : ['account_disabled', 'scope_denied', 'model_denied'].includes(error.reason) ? 403 : 401,
          authMs,
          overheadOrReadMs: Math.max(0, Date.now() - startedAt),
          jwtOrInsertMs: jwtMs,
          rowsOrAttempts: 1,
          extraMs: bodyParseMs,
        })
      }
      return modelAccessFailure(request, error.reason)
    }
    throw error
  }
  const authMs = Math.max(0, Date.now() - authStartedAt)

  // ponytail: remove when v0.14 is the minimum supported desktop version.
  if (isCatalog) {
    return proxyLegacyCatalogRequest(requestUrl, env, fetchImpl, startedAt, logIdentity)
  }

  const newApiKey = readRequiredEnv(env.NEWAPI_API_KEY)
  const upstreamBaseUrl = readRequiredEnv(env.NEWAPI_UPSTREAM_BASE_URL)
  if (!newApiKey || !upstreamBaseUrl) {
    logGatewayRequest(startedAt, {
      stage: 'config',
      ...logIdentity,
      error: 'missing_configuration',
    })
    return Response.json({ error: 'NewAPI gateway is not configured' }, { status: 503 })
  }

  if (isModelCatalogPath) {
    const catalogStartedAt = Date.now()
    const resolvedEdgeCache = edgeCache ?? defaultEdgeCache(fetchImpl)
    const pricingGroup = readRequiredEnv(env.NEWAPI_PRICING_GROUP) ?? undefined
    const catalog = await resolveManagedModelCatalog(upstreamBaseUrl, newApiKey, fetchImpl, ctx, resolvedEdgeCache, pricingGroup)
    const providerMs = Math.max(0, Date.now() - catalogStartedAt)
    const totalMs = Math.max(0, Date.now() - startedAt)
    writeBackendMetric(env.METRICS, {
      event: 'model_catalog',
      service: 'model-gateway',
      outcome: 'ok',
      subject: access.sub,
      modelOrOp: '/v1/models',
      billingTier: 'unbilled',
      routeOrKind: '/v1/models',
      totalMs,
      httpStatus: 200,
      authMs,
      providerMs,
      overheadOrReadMs: Math.max(0, totalMs - providerMs),
      jwtOrInsertMs: jwtMs,
    })
    const catalogVersion = getManagedModelCatalogVersion(request.headers.get('x-storyflow-model-catalog-version'))
    return Response.json({
      object: 'list',
      data: managedModelsForCatalogVersion(catalog, catalogVersion)
        .filter(model => !policy || policy.models === null || policy.models.includes(model.id)).map(model => ({
        id: model.id,
        name: model.name,
        short_name: model.shortName,
        description: model.description,
        provider: model.provider,
        context_window: model.contextWindow,
        supports_thinking: model.supportsThinking,
        thinking_level_map: model.thinkingLevelMap,
        ...(model.thinkingFormat ? { thinking_format: model.thinkingFormat } : {}),
        supports_images: model.supportsImages,
        api: model.api,
        ...(model.fallbackCapabilities ? { fallback_capabilities: model.fallbackCapabilities } : {}),
        ...(model.pricing ? { pricing: model.pricing } : {}),
        object: 'model',
        owned_by: 'storyflow',
      })),
    })
  }

  const requestApi = resolveRequestApi(requestUrl.pathname, geminiModel)
  if (
    !requestedModel
    || !requestApi
    || (!isManagedModelAllowed(requestedModel, requestApi)
      && !(requestApi === 'google-generative-ai' && MANAGED_GEMINI_VIDEO_MODELS.has(requestedModel)))
  ) {
    void request.body?.cancel().catch(() => {})
    return Response.json(
      {
        error: 'Model is not enabled for this protocol',
        code: 'model_not_allowed',
      },
      { status: 403 },
    )
  }
  await observeUserRateLimit(env, logIdentity, requestedModel, requestApi)
  const modelLogContext = {
    ...logIdentity,
    ...readModelCallContext(request.headers),
    model: requestedModel,
    api: requestApi,
  }

  const upstreamHeaders = new Headers()
  copyHeader(request.headers, upstreamHeaders, 'accept')
  copyHeader(request.headers, upstreamHeaders, 'content-type')
  if (geminiModel) {
    copyHeader(request.headers, upstreamHeaders, 'x-goog-api-client')
    upstreamHeaders.set('x-goog-api-key', newApiKey)
  } else if (isAnthropic) {
    copyHeader(request.headers, upstreamHeaders, 'anthropic-version')
    copyHeader(request.headers, upstreamHeaders, 'anthropic-beta')
    upstreamHeaders.set('x-api-key', newApiKey)
  } else {
    upstreamHeaders.set('authorization', `Bearer ${newApiKey}`)
  }

  const billThisModel = !isFreeHostedModel(requestedModel)
  // Older desktops can still request a paid fallback. The header can only deny a charge, never waive one.
  if (billThisModel && isFreeHostedModel(modelLogContext.requested_model)) {
    const code = 'paid_model_fallback_not_allowed'
    return Response.json({ type: 'error', error: { code, type: code, message: 'Select the paid model explicitly to use it.', retryable: false } },
      { status: 403, headers: { 'x-should-retry': 'false' } })
  }
  const releaseCanary = requiredScope === 'model:chat' && (
    (Array.isArray(access.scopes) && access.scopes.includes(RELEASE_MODEL_CANARY_SCOPE))
    || (billThisModel && await consumeReleaseGeminiCanary(request, requestUrl, token, env))
  )
  const billingTier: BillingMetricTier = releaseCanary
    ? 'canary'
    : billThisModel
      ? 'paid'
      : 'free'

  const upstreamRequest = new Request(
    buildUpstreamUrl(upstreamBaseUrl, requestUrl.pathname, requestUrl.search),
    {
      method: 'POST',
      headers: upstreamHeaders,
      body: request.body,
      // A redirect must not replay a model POST under another upstream request ID.
      redirect: 'manual',
    },
  )

  const billing = env.BILLING_AUTHORITY
  const usage: BillingAdmission = { subject: releaseCanary ? 'release-canary' : access.sub, model: requestedModel }
  let paidUsageId: string | undefined
  let admitMs = 0

  const emitModelCallMetric = (details: {
    outcome: BackendMetricOutcome
    httpStatus: number
    upstreamHeadersMs: number
    recordUsageMs: number
    errorCode?: string
    stageOrUpstreamStatus?: string
    upstreamRay?: string
  }) => {
    const totalMs = Math.max(0, Date.now() - startedAt)
    const gatewayOverheadMs = Math.max(0, totalMs - details.upstreamHeadersMs)
    writeBackendMetric(env.METRICS, {
      event: 'model_call',
      service: 'model-gateway',
      outcome: details.outcome,
      subject: usage.subject,
      modelOrOp: requestedModel,
      billingTier,
      routeOrKind: requestApi ?? requestUrl.pathname,
      errorCode: details.errorCode,
      stageOrUpstreamStatus: details.stageOrUpstreamStatus,
      extraTag: extractRayColo(details.upstreamRay),
      totalMs,
      httpStatus: details.httpStatus,
      authMs,
      admitMs,
      d1Ms: details.recordUsageMs,
      providerMs: details.upstreamHeadersMs,
      overheadOrReadMs: gatewayOverheadMs,
      jwtOrInsertMs: jwtMs,
      recordOrDebtMs: details.recordUsageMs,
      secondaryCountOrFlag: billingTier === 'paid' ? 1 : 0,
      rowsOrAttempts: details.outcome === 'ok' ? 0 : 1,
      extraMs: bodyParseMs,
    })
    return { totalMs, gatewayOverheadMs }
  }

  if (billThisModel && !releaseCanary) {
    const admitStartedAt = Date.now()
    const failWallet = (code: WalletErrorCode) => {
      admitMs = Math.max(0, Date.now() - admitStartedAt)
      const outcome: BackendMetricOutcome = code === 'wallet_unavailable'
        ? 'unavailable'
        : code === 'wallet_jumeng_unbound'
          ? 'unbound'
          : code === 'wallet_payment_due'
            ? 'payment_due'
            : 'insufficient'
      const status = WALLET_FAILURES[code].status
      const { gatewayOverheadMs } = emitModelCallMetric({
        outcome,
        httpStatus: status,
        upstreamHeadersMs: 0,
        recordUsageMs: 0,
        errorCode: code,
        stageOrUpstreamStatus: 'admit',
      })
      logGatewayRequest(startedAt, {
        stage: 'billing',
        ...modelLogContext,
        billing_tier: billingTier,
        status,
        jwt_ms: jwtMs,
        body_parse_ms: bodyParseMs,
        auth_ms: authMs,
        admit_ms: admitMs,
        gateway_overhead_ms: gatewayOverheadMs,
        error: code,
      })
      return walletFailure(code)
    }
    if (!billing) return failWallet('wallet_unavailable')
    // Generate one admission ID per gateway request rather than reusing the untrusted
    // client x-storyflow-model-call-id header, which spans client retries and model fallbacks.
    const admission: BillingAdmission = { ...usage, id: crypto.randomUUID() }
    try {
      const decision = await retryBillingRpc('admit', () => billing.admit(admission), env.METRICS)
      if ('code' in decision) return failWallet(decision.code)
      paidUsageId = decision.id
      admitMs = Math.max(0, Date.now() - admitStartedAt)
    } catch {
      return failWallet('wallet_unavailable')
    }
  }

  const usageLogContext = {
    user: modelLogContext.user,
    model_call_id: modelLogContext.model_call_id ?? null,
    billing_tier: billingTier,
  }
  let upstreamResponse: Response | undefined
  const upstreamStartedAt = Date.now()

  try {
    upstreamResponse = await fetchImpl(upstreamRequest)
    const headersAt = Date.now()
    const upstreamHeadersMs = Math.max(0, headersAt - upstreamStartedAt)
    const requestId = upstreamResponse.headers.get('x-oneapi-request-id')
    const receiptId = validNewApiRequestId(requestId) ? requestId : undefined
    const isRedirect = upstreamResponse.status >= 300 && upstreamResponse.status < 400
    // Redirect receipts identify the upstream request for logs only.
    const billingReceiptId = isRedirect ? null : receiptId ?? null
    const recordStartedAt = Date.now()
    await recordModelUsage(billing, usage, paidUsageId, billingReceiptId, {
      ...usageLogContext,
      receipt_id: receiptId ?? null,
    }, env.METRICS)
    const recordUsageMs = Math.max(0, Date.now() - recordStartedAt)
    if (isRedirect) {
      void upstreamResponse.body?.cancel().catch(() => {})
      const { gatewayOverheadMs } = emitModelCallMetric({
        outcome: 'error',
        httpStatus: 502,
        upstreamHeadersMs,
        recordUsageMs,
        errorCode: 'upstream_redirect',
        stageOrUpstreamStatus: String(upstreamResponse.status),
        upstreamRay: upstreamResponse.headers.get('cf-ray') ?? undefined,
      })
      logGatewayRequest(startedAt, {
        stage: 'upstream',
        ...modelLogContext,
        billing_tier: billingTier,
        jwt_ms: jwtMs,
        body_parse_ms: bodyParseMs,
        auth_ms: authMs,
        admit_ms: admitMs,
        upstream_headers_ms: upstreamHeadersMs,
        record_usage_ms: recordUsageMs,
        gateway_overhead_ms: gatewayOverheadMs,
        upstream_status: upstreamResponse.status,
        upstream_request_id: receiptId,
        error: 'upstream_redirect',
      })
      return Response.json({ error: 'NewAPI gateway returned a redirect' }, { status: 502, headers: { 'x-should-retry': 'false' } })
    }
    const normalized = upstreamResponse.ok ? undefined : await normalizeUpstreamError(upstreamResponse)
    const finalStatus = normalized?.response.status ?? upstreamResponse.status
    const upstreamRay = upstreamResponse.headers.get('cf-ray') ?? undefined
    const { gatewayOverheadMs } = emitModelCallMetric({
      outcome: upstreamResponse.ok ? 'ok' : 'error',
      httpStatus: finalStatus,
      upstreamHeadersMs,
      recordUsageMs,
      errorCode: normalized?.code,
      stageOrUpstreamStatus: String(upstreamResponse.status),
      upstreamRay,
    })
    logGatewayRequest(startedAt, {
      stage: 'upstream',
      ...modelLogContext,
      billing_tier: billingTier,
      status: finalStatus,
      upstream_status: upstreamResponse.status,
      upstream_ray: upstreamRay,
      upstream_request_id: receiptId,
      upstream_code: normalized?.code,
      retryable: normalized?.retryable,
      jwt_ms: jwtMs,
      body_parse_ms: bodyParseMs,
      auth_ms: authMs,
      admit_ms: admitMs,
      upstream_headers_ms: upstreamHeadersMs,
      record_usage_ms: recordUsageMs,
      gateway_overhead_ms: gatewayOverheadMs,
      // Response headers received, not stream completion.
      phase: 'headers',
    })
    if (normalized) return normalized.response
    if (geminiModel && !requestUrl.pathname.endsWith(':streamGenerateContent')) return upstreamResponse
    return observeModelStream(upstreamResponse, {
      model_call_id: modelLogContext.model_call_id,
      upstream_request_id: receiptId,
      model: requestedModel,
      api: requestApi,
    }, headersAt, request.signal)
  } catch (error) {
    const upstreamHeadersMs = Math.max(0, Date.now() - upstreamStartedAt)
    let recordUsageMs = 0
    if (!upstreamResponse) {
      const recordStartedAt = Date.now()
      await recordModelUsage(billing, usage, paidUsageId, null, { ...usageLogContext, receipt_id: null }, env.METRICS)
      recordUsageMs = Math.max(0, Date.now() - recordStartedAt)
    }
    const { gatewayOverheadMs } = emitModelCallMetric({
      outcome: 'error',
      httpStatus: 502,
      upstreamHeadersMs,
      recordUsageMs,
      errorCode: 'upstream_fetch_failed',
      stageOrUpstreamStatus: 'upstream',
    })
    logGatewayRequest(startedAt, {
      stage: 'upstream',
      ...modelLogContext,
      billing_tier: billingTier,
      jwt_ms: jwtMs,
      body_parse_ms: bodyParseMs,
      auth_ms: authMs,
      admit_ms: admitMs,
      upstream_headers_ms: upstreamHeadersMs,
      record_usage_ms: recordUsageMs,
      gateway_overhead_ms: gatewayOverheadMs,
      error: 'upstream_fetch_failed',
    })
    return Response.json({ error: 'NewAPI gateway is unavailable' }, { status: 502 })
  }
}

async function consumeReleaseGeminiCanary(request: Request, url: URL, token: string, env: Env): Promise<boolean> {
  // The existing workflow captures its ordinary token before invoking the script that grants this probe.
  if (url.pathname !== RELEASE_GEMINI_PATH || url.search
    || request.headers.get('content-length') !== String(RELEASE_GEMINI_BODY.length)) return false
  try {
    if (await request.clone().text() !== RELEASE_GEMINI_BODY) return false
    return await env.ACCESS_AUTHORITY?.consumeReleaseGeminiCanary?.(await releaseModelCanaryTokenHash(token)) === true
  } catch {
    return false
  }
}

export async function handleScheduled(env: Env, fetchImpl: FetchLike = fetch): Promise<void> {
  const billing = env.BILLING_AUTHORITY
  const key = readRequiredEnv(env.NEWAPI_API_KEY)
  const baseUrl = readRequiredEnv(env.NEWAPI_UPSTREAM_BASE_URL)
  if (!billing || !key || !baseUrl) throw new Error('NewAPI receipt collection is not configured')

  const deadline = Date.now() + USAGE_SCAN_BUDGET_MS
  const attempted = new Set<string>()
  for (let page = 0; page < USAGE_SCAN_MAX_PAGES && Date.now() < deadline; page++) {
    // The broker reselects from live pending rows; failed deferrals can return again.
    const pending = (await billing.pendingUsage()).filter(({ id }) => !attempted.has(id))
    if (pending.length === 0) break
    for (let start = 0; start < pending.length && Date.now() < deadline; start += USAGE_SCAN_CONCURRENCY) {
      await Promise.all(pending.slice(start, start + USAGE_SCAN_CONCURRENCY).map(usage => {
        attempted.add(usage.id)
        return settleOrDeferUsage(usage, billing, fetchImpl, baseUrl, key, deadline)
      }))
    }
  }
}

async function settleOrDeferUsage(
  { id, requestId }: PendingModelUsage,
  billing: BillingAuthority,
  fetchImpl: FetchLike,
  baseUrl: string,
  key: string,
  deadline: number,
): Promise<void> {
  const remainingMs = deadline - Date.now()
  if (remainingMs <= 0) return
  try {
    if (validNewApiRequestId(requestId)) {
      const response = await fetchImpl(new Request(
        buildUpstreamUrl(baseUrl, `/v1/chat/completions/usage/${requestId}`, ''),
        {
          method: 'GET',
          headers: { authorization: `Bearer ${key}` },
          redirect: 'manual',
          signal: AbortSignal.timeout(Math.min(remainingMs, USAGE_RECEIPT_TIMEOUT_MS)),
        },
      ))
      if (response.ok) {
        const receipt: unknown = await response.json()
        if (await billing.settleUsage(id, requestId, receipt)) return
      } else {
        await response.body?.cancel()
      }
    }
  } catch {
    // The broker keeps the durable receipt lookup pending.
  }
  try {
    await billing.deferUsage(id)
  } catch (error) {
    console.error({
      error: 'wallet_usage_defer_failed',
      usage_id: id,
      receipt_id: validNewApiRequestId(requestId) ? requestId : null,
      // The scheduled pendingUsage RPC returns only the two IDs.
      user: null,
      model_call_id: null,
      billing_tier: null,
      reason: billingFailureReason(error),
      retry_exhausted: false,
    })
  }
}

function validNewApiRequestId(requestId: string | null): requestId is string {
  return requestId !== null && /^[A-Za-z0-9_-][A-Za-z0-9._~-]{0,127}$/.test(requestId)
}

function billingFailureReason(error: unknown): string {
  // Only emit fixed categories. RPC messages and even custom error names can contain payloads.
  try {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    if (NON_RETRYABLE_SQLITE_RE.test(message)) return 'sqlite_error'
    if (isRetryableBillingRpcError(error)) return 'transient_rpc'
    const name = error instanceof Error ? error.name : ''
    if (['TypeError', 'RangeError', 'SyntaxError', 'TimeoutError', 'AbortError'].includes(name)) return name
  } catch {
    // An unreadable RPC error must not replace the upstream response.
  }
  return 'rpc_error'
}

async function recordModelUsage(
  billing: BillingAuthority | undefined,
  usage: BillingAdmission,
  paidUsageId: string | undefined,
  receiptId: string | null,
  logContext: { user: string; model_call_id: string | null; billing_tier: BillingMetricTier; receipt_id: string | null },
  metrics?: MetricsEnv['METRICS'],
): Promise<void> {
  let attempts = 0
  try {
    if (!billing) throw new Error('Billing authority is not configured')
    if (paidUsageId) {
      await retryBillingRpc('record_usage', () => {
        attempts++
        return billing.recordUsage(paidUsageId, receiptId)
      }, metrics)
    } else if (receiptId !== null) {
      await retryBillingRpc('record_uncharged_usage', () => {
        attempts++
        return billing.recordUnchargedUsage(usage, receiptId)
      }, metrics)
    } else {
      await billing.recordUnchargedUsage(usage, null)
    }
  } catch (error) {
    // Registration failure cannot undo an already-forwarded model request.
    console.error({
      error: 'wallet_usage_record_failed',
      usage_id: paidUsageId ?? null,
      model: usage.model,
      ...logContext,
      reason: billing ? billingFailureReason(error) : 'billing_not_configured',
      retry_exhausted: attempts > 1,
    })
  }
}

function isRetryableBillingRpcError(error: unknown): boolean {
  let current: unknown = error
  const seen = new Set<unknown>()
  let matchedRetryable = false
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const record = current as { message?: unknown; overloaded?: unknown; cause?: unknown }
    if (typeof record.message === 'string') {
      if (NON_RETRYABLE_SQLITE_RE.test(record.message)) return false
      if (RETRYABLE_BILLING_RPC_RE.test(record.message)) matchedRetryable = true
    }
    if (record.overloaded === true) matchedRetryable = true
    current = record.cause
  }
  if (typeof error === 'string') {
    if (NON_RETRYABLE_SQLITE_RE.test(error)) return false
    if (RETRYABLE_BILLING_RPC_RE.test(error)) matchedRetryable = true
  }
  return matchedRetryable
}

async function retryBillingRpc<T>(op: string, call: () => Promise<T>, metrics?: MetricsEnv['METRICS']): Promise<T> {
  try {
    return await call()
  } catch (error) {
    if (!isRetryableBillingRpcError(error)) throw error
    const delayMs = Math.max(1, Math.round(BILLING_RPC_RETRY_BASE_MS * (0.5 + Math.random() * 0.5)))
    console.warn({ error: 'wallet_billing_rpc_retry', op, delay_ms: delayMs })
    writeBackendMetric(metrics, {
      event: 'd1_retry',
      service: 'model-gateway',
      outcome: 'retry',
      modelOrOp: op,
      errorCode: 'wallet_billing_rpc_retry',
      rowsOrAttempts: 1,
      extraMs: delayMs,
    })
    await new Promise<void>(resolve => setTimeout(resolve, delayMs))
    return call()
  }
}

async function billingAuthorityReady(env: Env): Promise<boolean> {
  try {
    return (await env.BILLING_AUTHORITY?.ready()) === true
  } catch {
    return false
  }
}

const WALLET_FAILURES: Record<WalletErrorCode, { status: number; message: string }> = {
  wallet_jumeng_unbound: { status: 402, message: 'No Jumeng account is linked' },
  wallet_jumeng_insufficient_balance: { status: 402, message: 'Insufficient Jumeng balance' },
  wallet_payment_due: { status: 402, message: 'A previous Jumeng payment is still due' },
  wallet_unavailable: { status: 503, message: 'Wallet is unavailable' },
}

function walletFailure(code: WalletErrorCode): Response {
  const { status, message } = WALLET_FAILURES[code]
  return Response.json(
    { type: 'error', error: { type: code, code, message, retryable: false } },
    { status, headers: { 'x-should-retry': 'false' } },
  )
}

export async function verifyGatewayJwt(
  token: string,
  env: Env,
  requiredScope = 'model:chat',
): Promise<VerifiedGatewayJwtPayload> {
  const key = resolveGatewayVerificationKey(token, env)

  const { payload } = await jwtVerify<GatewayJwtPayload>(
    token,
    await getGatewayHmacKey(key.secret),
    {
      algorithms: ['HS256'],
      issuer: env.STORYFLOW_GATEWAY_JWT_ISSUER ?? DEFAULT_ISSUER,
      audience: env.STORYFLOW_GATEWAY_JWT_AUDIENCE ?? DEFAULT_AUDIENCE,
    },
  )
  if (typeof payload.exp !== 'number') {
    throw new Error('Model access token expiry is required')
  }
  assertSubject(payload)
  assertScope(payload, requiredScope)
  assertModelTier(payload)
  const userName = normalizeUserName(payload.user_name)
  const { user_name: _untrustedUserName, ...verifiedPayload } = payload
  return {
    ...verifiedPayload,
    ...(userName ? { user_name: userName } : {}),
  }
}

function resolveGatewayVerificationKey(token: string, env: Env): { id: string, secret: string } {
  const current = getCurrentGatewayKey(env)
  if (!current) throw new Error('Gateway JWT secret is not configured')

  const kid = decodeProtectedHeader(token).kid
  if (typeof kid !== 'string' || !kid.trim()) throw new Error('Gateway JWT key id is required')
  if (kid === current.id) return current

  const previous = getPreviousGatewayKey(env)
  if (previous?.id === kid) return previous
  throw new Error('Gateway JWT key id is unknown')
}

function getCurrentGatewayKey(env: Env): { id: string, secret: string } | null {
  const secret = readRequiredEnv(env.STORYFLOW_GATEWAY_JWT_CURRENT_SECRET)
  if (!secret) return null
  return {
    id: readRequiredEnv(env.STORYFLOW_GATEWAY_JWT_CURRENT_KEY_ID) ?? DEFAULT_CURRENT_KEY_ID,
    secret,
  }
}

function getPreviousGatewayKey(env: Env): { id: string, secret: string } | null {
  const id = readRequiredEnv(env.STORYFLOW_GATEWAY_JWT_PREVIOUS_KEY_ID)
  const secret = readRequiredEnv(env.STORYFLOW_GATEWAY_JWT_PREVIOUS_SECRET)
  return id && secret ? { id, secret } : null
}

async function getGatewayReadinessError(
  env: Env,
  fetchImpl: FetchLike,
): Promise<'configuration_invalid' | 'dependency_unavailable' | null> {
  const newApiKey = readRequiredEnv(env.NEWAPI_API_KEY)
  const upstreamBaseUrl = readRequiredEnv(env.NEWAPI_UPSTREAM_BASE_URL)
  if (!getCurrentGatewayKey(env) || !newApiKey || !upstreamBaseUrl) {
    return 'configuration_invalid'
  }

  let modelUrl: URL
  try {
    modelUrl = new URL('/v1/models', upstreamBaseUrl)
  } catch {
    return 'configuration_invalid'
  }

  try {
    const modelResponse = await fetchImpl(new Request(modelUrl, {
      headers: { authorization: `Bearer ${newApiKey}` },
      signal: AbortSignal.timeout(5_000),
    }))
    if (!modelResponse.ok) return 'dependency_unavailable'
    const modelCatalog: unknown = await modelResponse.json()
    if (
      !modelCatalog
      || typeof modelCatalog !== 'object'
      || !Array.isArray((modelCatalog as { data?: unknown }).data)
      || (modelCatalog as { data: unknown[] }).data.length === 0
    ) {
      return 'dependency_unavailable'
    }
    return null
  } catch {
    return 'dependency_unavailable'
  }
}

function methodNotAllowed(allowedMethod: string): Response {
  return Response.json(
    { error: 'Method not allowed' },
    {
      status: 405,
      headers: { Allow: allowedMethod },
    },
  )
}

function invalidModelAccessTokenResponse(): Response {
  return Response.json(
    {
      error: 'Invalid model access token',
      code: 'model_access_token_invalid',
    },
    { status: 401 },
  )
}

async function proxyLegacyCatalogRequest(
  requestUrl: URL,
  env: Env,
  fetchImpl: FetchLike,
  startedAt: number,
  logIdentity: Pick<GatewayRequestLogDetails, 'user' | 'user_name'>,
): Promise<Response> {
  const originToken = readRequiredEnv(env.CATALOG_ORIGIN_TOKEN)
  const originUrl = safeHttpsOrigin(env.CATALOG_ORIGIN_URL)
  if (!originToken || !originUrl) {
    logGatewayRequest(startedAt, { stage: 'config', ...logIdentity, error: 'catalog_missing_configuration' })
    return Response.json({ error: 'Video catalog is not configured' }, { status: 503 })
  }

  try {
    const response = await fetchImpl(new Request(
      `${originUrl}${requestUrl.pathname}${requestUrl.search}`,
      { headers: { 'X-Storyflow-Origin-Token': originToken } },
    ))
    logGatewayRequest(startedAt, response.ok
      ? logIdentity
      : { stage: 'upstream', ...logIdentity, upstream_status: response.status })
    return response
  } catch {
    logGatewayRequest(startedAt, { stage: 'upstream', ...logIdentity, error: 'catalog_unavailable' })
    return Response.json({ error: 'Video catalog is unavailable' }, { status: 502 })
  }
}

async function getGatewayHmacKey(secret: string): Promise<CryptoKey> {
  const cached = gatewayHmacKeyCache.get(secret)
  if (cached) return cached
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  )
  if (gatewayHmacKeyCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = gatewayHmacKeyCache.keys().next().value
    if (oldest !== undefined) gatewayHmacKeyCache.delete(oldest)
  }
  gatewayHmacKeyCache.set(secret, key)
  return key
}

async function observeUserRateLimit(
  env: Env,
  logIdentity: Pick<GatewayRequestLogDetails, 'user' | 'user_name'>,
  model: string,
  api: CustomEndpointApi | null,
): Promise<void> {
  const limiter = env.MODEL_RATE_LIMITER
  if (!limiter) return
  try {
    const { success } = await limiter.limit({ key: `${logIdentity.user}:model` })
    if (!success) {
      console.warn({
        event: 'model_rate_limit_observed',
        mode: 'observe',
        action: 'would_limit',
        ...logIdentity,
        model,
        ...(api ? { api } : {}),
      })
    }
  } catch {
    console.warn({
      event: 'model_rate_limit_error',
      mode: 'observe',
      ...logIdentity,
      model,
      ...(api ? { api } : {}),
    })
  }
}

function defaultEdgeCache(fetchImpl: FetchLike): CacheLike | undefined {
  if (fetchImpl !== fetch) return undefined
  const storage = (globalThis as { caches?: { default?: CacheLike } }).caches
  return storage?.default
}

function getIsolateCatalogMap(fetchImpl: FetchLike): Map<string, CachedModelCatalog> {
  let map = modelCatalogCacheByFetch.get(fetchImpl)
  if (!map) {
    map = new Map()
    modelCatalogCacheByFetch.set(fetchImpl, map)
  }
  return map
}

function setIsolateCatalogEntry(
  fetchImpl: FetchLike,
  key: string,
  entry: CachedModelCatalog,
): void {
  const map = getIsolateCatalogMap(fetchImpl)
  if (!map.has(key) && map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, entry)
}

function buildCatalogEdgeCacheRequest(upstreamBaseUrl: string, pricingGroup?: string): Request {
  const origin = new URL(upstreamBaseUrl).origin
  const groupParam = pricingGroup ? `&group=${encodeURIComponent(pricingGroup)}` : ''
  return new Request(`https://model-catalog-cache.internal/v1/models?upstream=${encodeURIComponent(origin)}&v=2${groupParam}`)
}

function parseCachedPricingMap(value: unknown): Record<string, ModelPricing> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entries: Record<string, ModelPricing> = {}
  let count = 0
  for (const [modelId, rawPricing] of Object.entries(value)) {
    const parsed = parseModelPricing(rawPricing)
    if (parsed) {
      entries[modelId] = parsed
      count += 1
    }
  }
  return count > 0 ? entries : undefined
}

async function readEdgeCatalogCache(
  edgeCache: CacheLike | undefined,
  upstreamBaseUrl: string,
  pricingGroup?: string,
): Promise<ModelCatalogResult> {
  if (!edgeCache) return { entry: null }
  try {
    const cached = await edgeCache.match(buildCatalogEdgeCacheRequest(upstreamBaseUrl, pricingGroup))
    if (!cached) return { entry: null }
    const parsed: unknown = await cached.json()
    if (
      !parsed
      || typeof parsed !== 'object'
      || !('modelIds' in parsed) || !Array.isArray(parsed.modelIds)
      || !('fetchedAt' in parsed) || typeof parsed.fetchedAt !== 'number'
    ) {
      return { entry: null }
    }
    const entry: CachedModelCatalog = {
      modelIds: parsed.modelIds.filter((id): id is string => typeof id === 'string'),
      fetchedAt: parsed.fetchedAt,
    }
    if ('pricingByModel' in parsed) {
      const pricing = parseCachedPricingMap(parsed.pricingByModel)
      if (pricing) entry.pricingByModel = pricing
    }
    if ('pricingFetchedAt' in parsed && typeof parsed.pricingFetchedAt === 'number') {
      entry.pricingFetchedAt = parsed.pricingFetchedAt
    }
    if ('pricingAttemptedAt' in parsed && typeof parsed.pricingAttemptedAt === 'number') {
      entry.pricingAttemptedAt = parsed.pricingAttemptedAt
    }
    return { entry }
  } catch {
    return { entry: null }
  }
}

async function writeEdgeCatalogCache(
  edgeCache: CacheLike | undefined,
  upstreamBaseUrl: string,
  entry: CachedModelCatalog,
  pricingGroup?: string,
): Promise<void> {
  if (!edgeCache) return
  try {
    const maxAgeSeconds = Math.ceil((MODEL_CATALOG_CACHE_TTL_MS + MODEL_CATALOG_CACHE_STALE_MS) / 1000)
    await edgeCache.put(
      buildCatalogEdgeCacheRequest(upstreamBaseUrl, pricingGroup),
      new Response(JSON.stringify(entry), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': `public, max-age=${maxAgeSeconds}`,
        },
      }),
    )
  } catch {
    // Edge Cache API is an optimization layer; never fail catalog responses on cache writes.
  }
}

async function fetchUpstreamModelIds(
  upstreamBaseUrl: string,
  newApiKey: string,
  fetchImpl: FetchLike,
  signal: AbortSignal,
): Promise<string[] | null> {
  try {
    const response = await fetchImpl(new Request(
      new URL('/v1/models', upstreamBaseUrl),
      {
        headers: { authorization: `Bearer ${newApiKey}` },
        signal,
      },
    ))
    if (!response.ok) return null

    const body: unknown = await response.json()
    if (!body || typeof body !== 'object' || !Array.isArray((body as { data?: unknown }).data)) {
      return null
    }
    return (body as { data: unknown[] }).data.flatMap(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return []
      const id = (item as { id?: unknown }).id
      return typeof id === 'string' ? [id] : []
    })
  } catch {
    return null
  }
}

async function fetchUpstreamModelPricing(
  upstreamBaseUrl: string,
  fetchImpl: FetchLike,
  signal: AbortSignal,
  pricingGroup?: string,
): Promise<Record<string, ModelPricing> | null> {
  try {
    // Public NewAPI metadata endpoints; never send NEWAPI_API_KEY outside authenticated model routes.
    const [statusResponse, pricingResponse] = await Promise.all([
      fetchImpl(new Request(new URL('/api/status', upstreamBaseUrl), { signal })),
      fetchImpl(new Request(new URL('/api/pricing', upstreamBaseUrl), { signal })),
    ])
    if (!statusResponse.ok || !pricingResponse.ok) {
      await Promise.allSettled([
        statusResponse.body?.cancel(),
        pricingResponse.body?.cancel(),
      ])
      return null
    }
    const [statusBody, pricingBody] = await Promise.all([
      statusResponse.json(),
      pricingResponse.json(),
    ])
    return parseNewApiModelPricing(statusBody, pricingBody, { group: pricingGroup })
  } catch {
    return null
  }
}

const modelCatalogRefreshByFetch = new WeakMap<FetchLike, Map<string, Promise<ModelCatalogResult>>>()

function startManagedModelCatalogRefresh(
  upstreamBaseUrl: string,
  newApiKey: string,
  fetchImpl: FetchLike,
  cacheKey: string,
  pricingGroup: string | undefined,
  cached: CachedModelCatalog | null,
  refreshModelIds: boolean,
  refreshPricing: boolean,
  ctx: ExecutionContextLike | undefined,
  edgeCache: CacheLike | undefined,
): Promise<ModelCatalogResult> {
  let inFlight = modelCatalogRefreshByFetch.get(fetchImpl)
  if (!inFlight) {
    inFlight = new Map()
    modelCatalogRefreshByFetch.set(fetchImpl, inFlight)
  }
  const existing = inFlight.get(cacheKey)
  if (existing) return existing
  const promise = refreshManagedModelCatalog(
    upstreamBaseUrl, newApiKey, fetchImpl, cacheKey, pricingGroup,
    cached, refreshModelIds, refreshPricing, ctx, edgeCache,
  ).finally(() => inFlight!.delete(cacheKey))
  inFlight.set(cacheKey, promise)
  return promise
}

async function refreshManagedModelCatalog(
  upstreamBaseUrl: string,
  newApiKey: string,
  fetchImpl: FetchLike,
  cacheKey: string,
  pricingGroup: string | undefined,
  cached: CachedModelCatalog | null,
  refreshModelIds: boolean,
  refreshPricing: boolean,
  ctx?: ExecutionContextLike,
  edgeCache?: CacheLike,
): Promise<ModelCatalogResult> {
  const [modelIds, fetchedPricing] = await Promise.all([
    refreshModelIds
      ? fetchUpstreamModelIds(upstreamBaseUrl, newApiKey, fetchImpl, AbortSignal.timeout(MODEL_CATALOG_UPSTREAM_TIMEOUT_MS))
      : Promise.resolve(cached?.modelIds ?? null),
    refreshPricing
      ? fetchUpstreamModelPricing(upstreamBaseUrl, fetchImpl, AbortSignal.timeout(MODEL_PRICING_UPSTREAM_TIMEOUT_MS), pricingGroup)
      : Promise.resolve(null),
  ])
  const pricingByModel = fetchedPricing ?? cached?.pricingByModel
  if (!modelIds) return { entry: null, pricingByModel }
  const now = Date.now()
  const entry: CachedModelCatalog = {
    modelIds,
    ...(pricingByModel ? { pricingByModel } : {}),
    fetchedAt: refreshModelIds ? now : cached?.fetchedAt ?? now,
    ...(fetchedPricing ? { pricingFetchedAt: now } : cached?.pricingFetchedAt !== undefined ? { pricingFetchedAt: cached.pricingFetchedAt } : {}),
    ...(refreshPricing ? { pricingAttemptedAt: now } : cached?.pricingAttemptedAt !== undefined ? { pricingAttemptedAt: cached.pricingAttemptedAt } : {}),
  }
  setIsolateCatalogEntry(fetchImpl, cacheKey, entry)
  const edgeWrite = writeEdgeCatalogCache(edgeCache, upstreamBaseUrl, entry, pricingGroup)
  if (ctx) ctx.waitUntil(edgeWrite)
  else await edgeWrite
  return { entry }
}

async function resolveManagedModelCatalog(
  upstreamBaseUrl: string,
  newApiKey: string,
  fetchImpl: FetchLike,
  ctx?: ExecutionContextLike,
  edgeCache?: CacheLike,
  pricingGroup?: string,
) {
  const now = Date.now()
  const cacheKey = `${upstreamBaseUrl}\0${newApiKey}\0${pricingGroup ?? ''}`
  let cached = getIsolateCatalogMap(fetchImpl).get(cacheKey) ?? null
  if (!cached) {
    cached = (await readEdgeCatalogCache(edgeCache, upstreamBaseUrl, pricingGroup)).entry
    if (cached) setIsolateCatalogEntry(fetchImpl, cacheKey, cached)
  }

  const modelAgeMs = cached ? now - cached.fetchedAt : Infinity
  const pricingAgeMs = cached ? now - (cached.pricingFetchedAt ?? cached.fetchedAt) : Infinity
  const pricingAttemptAgeMs = cached ? now - (cached.pricingAttemptedAt ?? cached.pricingFetchedAt ?? cached.fetchedAt) : Infinity
  const refreshModelIds = !cached || modelAgeMs >= MODEL_CATALOG_CACHE_TTL_MS
  const refreshPricing = !cached || (pricingAgeMs >= MODEL_CATALOG_CACHE_TTL_MS && pricingAttemptAgeMs >= MODEL_PRICING_RETRY_INTERVAL_MS)
  if (!refreshModelIds && !refreshPricing && cached) return mergeManagedModelCatalog(cached.modelIds, cached.pricingByModel)

  const refresh = startManagedModelCatalogRefresh(
    upstreamBaseUrl, newApiKey, fetchImpl, cacheKey, pricingGroup, cached,
    refreshModelIds, refreshPricing, ctx, edgeCache,
  )
  if (ctx && cached) {
    ctx.waitUntil(refresh)
    return mergeManagedModelCatalog(cached.modelIds, cached.pricingByModel)
  }
  const refreshed = await refresh
  if (refreshed.entry) return mergeManagedModelCatalog(refreshed.entry.modelIds, refreshed.entry.pricingByModel)
  if (cached) return mergeManagedModelCatalog(cached.modelIds, refreshed.pricingByModel ?? cached.pricingByModel)
  return mergeManagedModelCatalog([], refreshed.pricingByModel)
}

function resolveRequestApi(
  pathname: string,
  geminiModel: string | null,
): CustomEndpointApi | null {
  if (geminiModel) return 'google-generative-ai'
  if (pathname === '/v1/responses') return 'openai-responses'
  if (pathname === '/v1/chat/completions') return 'openai-completions'
  if (pathname === '/v1/messages') return 'anthropic-messages'
  return null
}

async function readRequestedModel(
  request: Request,
  logIdentity?: Pick<GatewayRequestLogDetails, 'user' | 'user_name'>,
): Promise<string | null> {
  try {
    const cloned = request.clone()
    const scan = await extractRequestedModelFromStream(cloned.body)
    if (!scan.ok) {
      if (scan.reason === 'duplicate_model_key') {
        console.warn({
          event: 'model_request_rejected',
          reason: 'duplicate_model_key',
          ...logIdentity,
        })
      }
      return null
    }
    return typeof scan.model === 'string' && scan.model.trim() ? scan.model : null
  } catch {
    return null
  }
}

function buildUpstreamUrl(baseUrl: string, pathname: string, search: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${pathname}${search}`
}

function geminiModelFromPath(pathname: string): string | null {
  const match = /^\/v1beta\/models\/([A-Za-z0-9._-]+):(?:generateContent|streamGenerateContent)$/.exec(pathname)
  return match?.[1] ?? null
}

function isLegacyCatalogPath(pathname: string): boolean {
  return pathname === '/v2/catalog/sources'
    || pathname === '/v2/ranking-snapshots'
    || pathname === '/v2/rankings'
    || /^\/v2\/series\/[a-z0-9-]{1,32}\/[A-Za-z0-9_-]{1,64}\/manifest$/.test(pathname)
}

function safeHttpsOrigin(raw: string | undefined): string | null {
  try {
    const url = new URL(raw ?? '')
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/'
      ? url.origin
      : null
  } catch {
    return null
  }
}

function copyHeader(source: Headers, target: Headers, name: string): void {
  const value = source.get(name)
  if (value) target.set(name, value)
}

function assertSubject(
  payload: GatewayJwtPayload,
): asserts payload is GatewayJwtPayload & { sub: string } {
  if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
    throw new Error('Model access subject is required')
  }
}

function assertScope(payload: GatewayJwtPayload, expectedScope: string): void {
  if (!Array.isArray(payload.scopes) || !payload.scopes.includes(expectedScope)) {
    throw new ForbiddenGatewayTokenError(`${expectedScope} scope is required`)
  }
}

function assertModelTier(
  payload: GatewayJwtPayload,
): asserts payload is GatewayJwtPayload & { model_tier: 'standard' | 'pro' } {
  if (payload.model_tier !== 'standard' && payload.model_tier !== 'pro') {
    throw new ForbiddenGatewayTokenError('Model access tier is not authorized')
  }
}

function readBearerToken(header: string | null): string | null {
  if (!header) return null
  const [scheme, ...rest] = header.trim().split(/\s+/)
  if (scheme?.toLowerCase() !== 'bearer') return null
  const token = rest.join(' ').trim()
  return token || null
}

function readRequiredEnv(value: string | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed || null
}

function normalizeUserName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/[\u0000-\u001F\u007F]/g, '').trim()
  return normalized ? normalized.slice(0, 100) : undefined
}

// Keep the published legacy body until the caller explicitly opts into SDK envelopes.
function modelAccessFailure(request: Request, reason: Parameters<typeof accessFailure>[0]): Response {
  return accessFailure(reason, 'model', readModelCallContext(request.headers),
    request.headers.get('x-storyflow-error-format') === 'sdk-v1' ? 'sdk' : 'legacy')
}

function readModelCallContext(headers: Headers): Pick<GatewayRequestLogDetails, 'model_call_id' | 'attempt' | 'correlation_version' | 'retry_index' | 'requested_model'> {
  const modelCallId = headers.get('x-storyflow-model-call-id')
  const attempt = headers.get('x-storyflow-attempt')
  const retryIndex = headers.get('x-storyflow-retry-index')
  const requestedModel = headers.get('x-storyflow-requested-model')
  return {
    ...(headers.get('x-storyflow-correlation-version') === '2' ? { correlation_version: 2 } : {}),
    ...(retryIndex && /^(?:0|[1-9]\d?)$/.test(retryIndex) ? { retry_index: Number(retryIndex) } : {}),
    ...(requestedModel && /^[A-Za-z0-9._/-]{1,128}$/.test(requestedModel) ? { requested_model: requestedModel } : {}),
    ...(modelCallId && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(modelCallId)
      ? { model_call_id: modelCallId }
      : {}),
    ...(attempt && /^(?:0|[1-9]\d?)$/.test(attempt) && Number(attempt) <= 10
      ? { attempt: Number(attempt) }
      : {}),
  }
}

function logGatewayRequest(
  startedAt: number,
  details: GatewayRequestLogDetails,
): void {
  const entry = {
    ...details,
    duration_ms: Date.now() - startedAt,
  }
  if (details.error || (details.upstream_status !== undefined && details.upstream_status >= 400)) {
    console.error(entry)
  } else {
    console.log(entry)
  }
}
