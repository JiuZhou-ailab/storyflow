// input: Auth broker URLs, Storyflow identity sessions, and broker JSON responses
// output: Bounded HTTPS broker exchanges, transport diagnostics, renewal-failure recovery, and normalized desktop identity with company capabilities
// pos: Main-process network trust boundary beneath the client auth service

import {
  isAccessReason,
  isManagedAccessRefreshError,
  ManagedAccessRefreshError,
} from '@craft-agent/shared/auth/managed-access'
import type { WalletEntriesPage, WalletRequest } from '@craft-agent/shared/billing'
import { isWalletDecimal, isWalletTopupId, type WalletReply } from '../shared/wallet'

import type {
  ClientAuthBrokerClient,
  ClientAuthBrokerExchangeInput,
  ClientAuthBrokerExchangeResult,
  ClientAuthBrokerTokenRefreshInput,
  ClientAuthBrokerTokenRefreshResult,
  ClientAuthBrokerMarketTokenResult,
  ClientAuthBrokerToolTokenResult,
  ClientAuthNeonBrokerExchangeInput,
  ClientAuthUser,
  ClientFeishuBrokerAuthConfig,
  ClientFeishuBrokerPublicConfig,
} from './client-auth'

const DEFAULT_NEON_BROKER_EXCHANGE_PATH = '/api/client-auth/neon/exchange'
const DEFAULT_FEISHU_BROKER_CONFIG_PATH = '/api/client-auth/feishu/config'
const DEFAULT_FEISHU_BROKER_EXCHANGE_PATH = '/api/client-auth/feishu/exchange'
const DEFAULT_CLIENT_AUTH_TOKEN_PATH = '/api/client-auth/token'
const DEFAULT_SKILLS_MARKET_TOKEN_PATH = '/api/client-auth/skills-market/token'
const DEFAULT_TOOL_ACCESS_TOKEN_PATH = '/api/client-auth/tools/token'
const DEFAULT_AUTH_BROKER_REQUEST_TIMEOUT_MS = 15_000

export function normalizeClientAuthBrokerUrl(value: string): string {
  const url = new URL(value)
  const loopbackHttp = url.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !loopbackHttp) {
    throw new Error('Client auth broker URL must use HTTPS, except for loopback development')
  }
  if (url.username || url.password) {
    throw new Error('Client auth broker URL must not contain credentials')
  }
  return url.toString().replace(/\/+$/, '')
}

export class ClientAuthBrokerHttpError extends Error {
  constructor(message: string, readonly status: number, readonly diagnostic?: { reason: string; correlationId?: string }) {
    super(message)
    this.name = 'ClientAuthBrokerHttpError'
    if (diagnostic) this.message += ` (${diagnostic.reason}${diagnostic.correlationId ? '; reference ' + diagnostic.correlationId : ''})`
  }
}

export class DefaultClientAuthBrokerClient implements ClientAuthBrokerClient {
  constructor(private readonly requestTimeoutMs = DEFAULT_AUTH_BROKER_REQUEST_TIMEOUT_MS) {}

  async revokeSession(input: ClientAuthBrokerTokenRefreshInput): Promise<void> {
    await requestBrokerJson(buildBrokerEndpointUrl(input.brokerUrl, '/api/client-auth/session/revoke'), {
      method: 'POST', headers: { Authorization: `Bearer ${input.appSessionToken}` },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    }, 'Session revocation failed')
  }

  async getFeishuAuthConfig(input: { brokerUrl: string }): Promise<ClientFeishuBrokerPublicConfig | null> {
    const endpoint = buildBrokerEndpointUrl(input.brokerUrl, DEFAULT_FEISHU_BROKER_CONFIG_PATH)
    const body = await requestBrokerJson(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    }, 'Feishu broker config request failed', { allowNotFound: true })

    return body ? normalizeFeishuBrokerPublicConfig(body) : null
  }

  async exchangeNeonToken(input: ClientAuthNeonBrokerExchangeInput): Promise<ClientAuthBrokerExchangeResult> {
    const endpoint = buildBrokerEndpointUrl(input.brokerUrl, DEFAULT_NEON_BROKER_EXCHANGE_PATH)
    const body = await requestBrokerJson(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    }, 'Neon broker exchange failed')

    return normalizeBrokerExchangeResult(body, 'neon')
  }

  async exchangeFeishuCode(input: ClientAuthBrokerExchangeInput): Promise<ClientAuthBrokerExchangeResult> {
    const endpoint = buildBrokerEndpointUrl(input.brokerUrl, DEFAULT_FEISHU_BROKER_EXCHANGE_PATH)
    const body = await requestBrokerJson(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        code: input.code,
        redirectUri: input.redirectUri,
        codeVerifier: input.codeVerifier,
      }),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    }, 'Feishu broker exchange failed')

    return normalizeBrokerExchangeResult(body, 'feishu')
  }

  async refreshModelAccessToken(
    input: ClientAuthBrokerTokenRefreshInput,
  ): Promise<ClientAuthBrokerTokenRefreshResult> {
    const endpoint = buildBrokerEndpointUrl(input.brokerUrl, DEFAULT_CLIENT_AUTH_TOKEN_PATH)
    const body = await requestBrokerJson(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.appSessionToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    }, 'Client auth token refresh failed')

    return {
      appSessionToken: requireStringValue(body.appSessionToken, 'app session token'),
      modelAccessToken: requireStringValue(body.modelAccessToken, 'model access token'),
    }
  }

  async issueSkillsMarketToken(
    input: ClientAuthBrokerTokenRefreshInput,
  ): Promise<ClientAuthBrokerMarketTokenResult> {
    const endpoint = buildBrokerEndpointUrl(input.brokerUrl, DEFAULT_SKILLS_MARKET_TOKEN_PATH)
    const body = await requestBrokerJson(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.appSessionToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    }, 'Skills Market token request failed')

    const expiresInSeconds = body.expiresInSeconds
    if (typeof expiresInSeconds !== 'number' || !Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0) {
      throw new Error('Auth broker response did not include a valid Skills Market token lifetime')
    }
    return {
      marketPublishToken: requireStringValue(body.marketPublishToken, 'Skills Market publish token'),
      expiresInSeconds,
    }
  }

  async issueToolAccessToken(
    input: ClientAuthBrokerTokenRefreshInput,
  ): Promise<ClientAuthBrokerToolTokenResult> {
    const endpoint = buildBrokerEndpointUrl(input.brokerUrl, DEFAULT_TOOL_ACCESS_TOKEN_PATH)
    const body = await requestBrokerJson(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.appSessionToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    }, 'Managed tool token request failed')

    return {
      toolAccessToken: requireStringValue(body.toolAccessToken, 'tool access token'),
    }
  }

  async requestWallet(input: ClientAuthBrokerTokenRefreshInput, request: WalletRequest): Promise<WalletReply> {
    const path = '/api/client-auth/wallet'
    const descriptor = describeWalletRequest(request)
    const endpoint = buildBrokerEndpointUrl(input.brokerUrl, path + descriptor.path)
    const response = await fetch(endpoint, {
      method: descriptor.method,
      headers: {
        Authorization: `Bearer ${input.appSessionToken}`,
        Accept: 'application/json',
        ...(descriptor.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: descriptor.body,
      redirect: 'error',
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    })
    const body = await parseJsonObject(response)
    if (!response.ok) {
      const code = typeof body.code === 'string' && /^wallet_[a-z0-9_]{1,73}$/.test(body.code)
        ? body.code : 'wallet_unavailable'
      return { ok: false, code, status: response.status }
    }
    return readWalletReply(request.kind, body)
  }
}

function describeWalletRequest(request: WalletRequest): { path: string; method: string; body?: string } {
  switch (request.kind) {
    case 'wallet': return { path: '', method: 'GET' }
    case 'jumeng': return { path: '/jumeng', method: 'GET' }
    case 'entries': return {
      path: '/entries' + (request.cursor ? `?${new URLSearchParams({ cursor: request.cursor })}` : ''),
      method: 'GET',
    }
    case 'autoTopup': return {
      path: '/auto-topup', method: 'PATCH', body: JSON.stringify({ enabled: request.enabled }),
    }
    case 'createTopup': return {
      path: '/topups', method: 'POST', body: JSON.stringify({ amount: request.amount, requestId: request.requestId }),
    }
    case 'topup': return { path: `/topups/${encodeURIComponent(request.id)}`, method: 'GET' }
    case 'topupByRequestId': return { path: `/topups?${new URLSearchParams({ requestId: request.requestId })}`, method: 'GET' }
  }
}

function readWalletReply(kind: WalletRequest['kind'], body: Record<string, unknown>): WalletReply {
  const unavailable = { ok: false, code: 'wallet_unavailable' } as const
  switch (kind) {
    case 'wallet':
    case 'autoTopup': {
      const { currency, balance, autoTopup, pendingTopup, autoTopupUnconfirmed } = body
      const boundAccount = readObjectValue(body.jumeng)
      const name = readStringValue(boundAccount?.name)
      const userId = typeof boundAccount?.userId === 'string' && /^[1-9]\d*$/.test(boundAccount.userId)
        ? boundAccount.userId : undefined
      if (currency !== 'JM_POINT' || !isWalletDecimal(balance) || typeof autoTopup !== 'boolean'
        || typeof pendingTopup !== 'boolean' || (body.jumeng !== null && (!name || !userId))
        || (autoTopupUnconfirmed !== undefined && typeof autoTopupUnconfirmed !== 'boolean')) return unavailable
      const jumeng = name && userId ? { name, userId } : null
      return { ok: true, data: {
        currency, balance, autoTopup, pendingTopup, jumeng,
        ...(autoTopupUnconfirmed === undefined ? {} : { autoTopupUnconfirmed }),
      } }
    }
    case 'jumeng':
      return isWalletDecimal(body.balance) ? { ok: true, data: { balance: body.balance } } : unavailable
    case 'entries': {
      const { nextCursor } = body
      if (!Array.isArray(body.items) || (nextCursor !== null && typeof nextCursor !== 'string')) return unavailable
      const items: WalletEntriesPage['items'] = []
      for (const value of body.items) {
        const entry = readObjectValue(value)
        if (!entry) return unavailable
        const { id, kind, amount, balanceAfter, model, createdAt } = entry
        if (typeof id !== 'string' || !isWalletDecimal(amount) || !isWalletDecimal(balanceAfter)
          || (kind !== 'manual_topup' && kind !== 'auto_topup' && kind !== 'model_usage')
          || typeof createdAt !== 'number' || !Number.isFinite(createdAt)
          || (model !== undefined && typeof model !== 'string')) return unavailable
        items.push({ id, kind, amount, balanceAfter, createdAt, ...(model === undefined ? {} : { model }) })
      }
      return { ok: true, data: { items, nextCursor } }
    }
    case 'createTopup':
    case 'topupByRequestId':
    case 'topup': {
      const { id, status, amount, creditedAmount, failureCode } = body
      if (!isWalletTopupId(id) || !isWalletDecimal(amount)
        || (status !== 'pending' && status !== 'succeeded' && status !== 'failed')
        || (creditedAmount !== null && !isWalletDecimal(creditedAmount))) return unavailable
      return { ok: true, data: {
        id, status, amount, creditedAmount,
        ...(failureCode === 'wallet_jumeng_insufficient_balance' || failureCode === 'wallet_insufficient_balance'
          || failureCode === 'wallet_recharge_pending' || failureCode === 'wallet_unavailable'
          || failureCode === 'wallet_recharge_unconfirmed' || failureCode === 'wallet_topup_limit' ? { failureCode } : {}),
      } }
    }
  }
}

export async function resolveFeishuBrokerAuthConfig(
  fallback: ClientFeishuBrokerAuthConfig,
  brokerClient: ClientAuthBrokerClient,
): Promise<ClientFeishuBrokerAuthConfig> {
  if (!brokerClient.getFeishuAuthConfig) return fallback

  const brokerConfig = await brokerClient.getFeishuAuthConfig({ brokerUrl: fallback.brokerUrl })
  if (!brokerConfig) return fallback
  if (!brokerConfig.enabled) {
    throw new Error('Feishu login is not configured on the auth broker')
  }

  const appId = readStringValue(brokerConfig.appId)
  if (!appId) {
    throw new Error('Feishu auth broker config did not include an app id')
  }

  const scope = readStringValue(brokerConfig.scope)
  const authBaseUrl = readStringValue(brokerConfig.authBaseUrl)
  return {
    appId,
    brokerUrl: fallback.brokerUrl,
    ...(scope ? { scope } : {}),
    ...(authBaseUrl ? { authBaseUrl } : {}),
  }
}

export function requireAppSessionToken(result: { appSessionToken?: string }): string {
  const token = readStringValue(result.appSessionToken)
  if (!token) throw new Error('Auth broker response did not include an app session token')
  return token
}

export function requireModelAccessToken(result: { modelAccessToken?: string }): string {
  const token = readStringValue(result.modelAccessToken)
  if (!token) throw new Error('Auth broker response did not include a model access token')
  return token
}

export function requireToolAccessToken(result: { toolAccessToken?: string }): string {
  const token = readStringValue(result.toolAccessToken)
  if (!token) throw new Error('Auth broker response did not include a tool access token')
  return token
}

export function normalizeBrokerClientAuthUser(
  value: unknown,
  defaultProvider: ClientAuthUser['provider'] = 'feishu',
): ClientAuthUser {
  const record = readObjectValue(value)
  if (!record) throw new Error('Auth broker exchange response did not include a user')

  const provider = record.provider === 'neon' || record.provider === 'feishu'
    ? record.provider
    : defaultProvider
  const userId = readStringValue(record.userId)
    ?? readStringValue(record.openId)
    ?? readStringValue(record.id)
  if (!userId) throw new Error('Auth broker exchange response did not include a user id')

  const email = readStringValue(record.email)
  const name = readStringValue(record.name)
  const avatarUrl = readStringValue(record.avatarUrl)
  const organizationId = readStringValue(record.organizationId)
  const emailVerified = typeof record.emailVerified === 'boolean' ? record.emailVerified : undefined
  return {
    provider,
    userId,
    ...(organizationId ? { organizationId } : {}),
    ...(email ? { email: email.toLowerCase() } : {}),
    ...(emailVerified !== undefined ? { emailVerified } : {}),
    ...(name ? { name } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
  }
}

export function isRejectedAppSession(error: unknown): boolean {
  return error instanceof ClientAuthBrokerHttpError
    && error.status === 401
}

/**
 * Turn a failed managed-model capability renewal into the next action the user can take.
 * Only an Identity Session rejection (or an already signed-out client) asks for sign-in;
 * broker outages, timeouts and network failures keep the login and say so.
 */
export function classifyModelAccessRefreshFailure(error: unknown, signedIn: boolean): ManagedAccessRefreshError {
  if (isManagedAccessRefreshError(error)) return error
  const brokerError = error instanceof ClientAuthBrokerHttpError ? error : undefined
  const reason = isAccessReason(brokerError?.diagnostic?.reason) ? brokerError.diagnostic.reason : undefined
  const recovery = !signedIn || brokerError?.status === 401 ? 'sign_in'
    : brokerError?.status === 403 ? 'access_removed'
      : 'service_unavailable'
  return new ManagedAccessRefreshError(recovery, { reason, correlationId: brokerError?.diagnostic?.correlationId, cause: error })
}

function normalizeFeishuBrokerPublicConfig(body: Record<string, unknown>): ClientFeishuBrokerPublicConfig {
  const appId = readStringValue(body.appId)
  const scope = readStringValue(body.scope)
  const authBaseUrl = readStringValue(body.authBaseUrl)
  return {
    enabled: body.enabled === true,
    ...(appId ? { appId } : {}),
    ...(scope ? { scope } : {}),
    ...(authBaseUrl ? { authBaseUrl } : {}),
  }
}

function normalizeBrokerExchangeResult(
  body: Record<string, unknown>,
  defaultProvider: ClientAuthUser['provider'],
): ClientAuthBrokerExchangeResult {
  const user = normalizeBrokerClientAuthUser(readObjectValue(body.user), defaultProvider)
  const appSessionToken = readStringValue(body.appSessionToken)
  const modelAccessToken = readStringValue(body.modelAccessToken)
  return {
    user,
    ...(appSessionToken ? { appSessionToken } : {}),
    ...(modelAccessToken ? { modelAccessToken } : {}),
  }
}

function requireStringValue(value: unknown, label: string): string {
  const normalized = readStringValue(value)
  if (!normalized) throw new Error(`Auth broker response did not include a valid ${label}`)
  return normalized
}

function buildBrokerEndpointUrl(baseUrl: string, path: string): string {
  const secureBaseUrl = normalizeClientAuthBrokerUrl(baseUrl)
  const normalizedBase = secureBaseUrl.endsWith('/') ? secureBaseUrl : `${secureBaseUrl}/`
  return new URL(path.replace(/^\/+/, ''), normalizedBase).toString()
}

function formatBrokerNetworkError(endpoint: string, error: unknown): string {
  const cause = error instanceof Error ? readObjectValue(error.cause) : undefined
  const code = readStringValue(cause?.code)
  const detail = error instanceof Error && error.message
    ? ` (${error.message}${code && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? `; ${code}` : ''})`
    : ''
  return `Auth broker is unreachable at ${endpoint}${detail}. `
    + '请检查网络连接及应用设置中的网络代理。仅在确认 broker 已迁移时，在客户端用户数据目录创建 client-auth.json '
    + '（内容形如 {"authBrokerUrl":"https://your-broker"}）以覆盖打包默认值；'
    + 'or set CRAFT_CLIENT_AUTH_BROKER_URL and rebuild the desktop client.'
}

function requestBrokerJson(
  endpoint: string,
  init: RequestInit,
  failurePrefix: string,
  options: { allowNotFound: true },
): Promise<Record<string, unknown> | null>
function requestBrokerJson(
  endpoint: string,
  init: RequestInit,
  failurePrefix: string,
  options?: { allowNotFound?: false },
): Promise<Record<string, unknown>>
async function requestBrokerJson(
  endpoint: string,
  init: RequestInit,
  failurePrefix: string,
  options: { allowNotFound?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  let res: Response
  try {
    res = await fetch(endpoint, init)
  } catch (error) {
    throw new Error(formatBrokerNetworkError(endpoint, error), { cause: error })
  }

  if (options.allowNotFound && res.status === 404) return null

  const body = await parseJsonObject(res)
  if (!res.ok) {
    throw new ClientAuthBrokerHttpError(
      readBrokerError(body) ?? `${failurePrefix}: HTTP ${res.status}`,
      res.status,
      isAccessReason(body.reason) ? {
        reason: body.reason,
        ...(typeof body.correlation_id === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(body.correlation_id) ? { correlationId: body.correlation_id } : {}),
      } : undefined,
    )
  }
  return body
}

async function parseJsonObject(res: Response): Promise<Record<string, unknown>> {
  try {
    const body = await res.json()
    return readObjectValue(body) ?? {}
  } catch {
    return {}
  }
}

function readBrokerError(body: Record<string, unknown>): string | undefined {
  const error = readObjectValue(body.error)
  return readStringValue(error?.message)
    ?? readStringValue(body.message)
    ?? readStringValue(body.error)
}

function readObjectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readStringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}
