// The desktop owns this OAuth session. Pi receives only a short-lived bearer for the public Responses endpoint.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'
import { createCallbackServer } from '@craft-agent/shared/auth/callback-server'
import { addLlmConnection, CHATGPT_PLAN_CONNECTION_SLUG, getLlmConnection, getPiModelsForAuthProvider, updateLlmConnection, type ModelDefinition } from '@craft-agent/shared/config'
import { CONFIG_DIR } from '@craft-agent/shared/config/paths'
import { getCredentialManager, type StoredCredential } from '@craft-agent/shared/credentials'

const ISSUER = 'https://auth.openai.com'
const RESOURCE = 'https://api.openai.com/v1'
const CALLBACK_PATH = '/auth/callback'
const DIRECT_SCOPE = 'chatgpt.tokens.use.direct'
const CREDENTIAL = { type: 'chatgpt_plan' } as const
const CONNECT_TIMEOUT_MS = 5 * 60 * 1000
const REFRESH_MARGIN_MS = 3 * 60 * 1000

type ProviderFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface ChatGptPlanService {
  status(): Promise<{ connected: boolean; account?: string }>
  connect(isLocal: () => boolean): Promise<void>
  getAccessToken(): Promise<string>
  disconnect(stopRuntimes: () => Promise<void>): Promise<boolean>
  cancel(): void
}

export function createChatGptPlanService(openBrowser: (url: string) => Promise<unknown>, fetchImpl: ProviderFetch = globalThis.fetch): ChatGptPlanService {
  const jwks = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`), { [customFetch]: fetchImpl })
  let pending = Promise.resolve<unknown>(undefined)
  let signIn: AbortController | undefined
  let signingOut = false

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation)
    pending = result.catch(() => undefined)
    return result
  }

  async function status() {
    const existing = await getCredentialManager().get(CREDENTIAL)
    return {
      connected: Boolean(existing?.value && existing.refreshToken && getLlmConnection(CHATGPT_PLAN_CONNECTION_SLUG)),
      account: existing?.accountLabel,
    }
  }

  async function connect(isLocal: () => boolean): Promise<void> {
    if (signIn || signingOut) throw new Error('Another ChatGPT connection operation is in progress.')
    const attempt = new AbortController()
    signIn = attempt
    const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(CONNECT_TIMEOUT_MS)])
    try {
      const store = getCredentialManager()
      const existing = await store.get(CREDENTIAL)
      const hostId = await loadHostId()
      const state = randomBytes(32).toString('base64url')
      const nonce = randomBytes(32).toString('base64url')
      const verifier = randomBytes(32).toString('base64url')
      const callback = await createCallbackServer({
        appType: 'electron', host: '127.0.0.1', callbackPaths: [CALLBACK_PATH], expectedState: state, signal,
      })
      const redirectUri = callback.url + CALLBACK_PATH
      try {
        const authorize = new URL(`${ISSUER}/api/accounts/authorize`)
        authorize.search = new URLSearchParams({
          client_id: existing?.clientId ?? 'dynamic_agent_client',
          ...(existing?.clientId ? {} : { agent_name_hint: 'Storyflow' }),
          ...(existing?.idToken ? { id_token_hint: existing.idToken } : {}),
          ext_agent_host_id: hostId,
          response_type: 'code',
          redirect_uri: redirectUri,
          scope: `openid profile email offline_access resource.invoke ${DIRECT_SCOPE}`,
          resource: RESOURCE,
          state,
          nonce,
          code_challenge_method: 'S256',
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        }).toString()
        signal.throwIfAborted()
        if (!isLocal()) throw new Error('ChatGPT plan is only available in a local workspace.')
        // Wait for the callback and the browser launch together, attaching rejection handling before either settles.
        const [{ query }] = await Promise.all([callback.promise, openBrowser(authorize.href)])
        if (query.error === 'access_denied') throw new Error('ChatGPT plan access was not granted.')
        if (!query.code || query.error) throw new Error('ChatGPT did not complete authorization.')
        const clientId = existing?.clientId ?? query.client_id
        if (!clientId || clientId === 'dynamic_agent_client' || (query.client_id && query.client_id !== clientId)) {
          throw new Error('ChatGPT returned an invalid client registration.')
        }
        const tokens = await requestTokens(fetchImpl, {
          grant_type: 'authorization_code', client_id: clientId, code: query.code,
          code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE,
        }, signal)
        if (typeof tokens.id_token !== 'string') throw new Error('ChatGPT returned no verifiable identity.')
        const { payload } = await jwtVerify(tokens.id_token, jwks, {
          issuer: ISSUER, audience: clientId, algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'nonce'],
        }).catch(() => { throw new Error('ChatGPT identity could not be verified.') })
        if (!payload.sub || payload.nonce !== nonce || (existing?.subject && payload.sub !== existing.subject)) {
          throw new Error('The ChatGPT identity does not match this connection.')
        }
        const identity = {
          clientId,
          idToken: tokens.id_token,
          subject: payload.sub,
          accountLabel: typeof payload.email === 'string' ? payload.email
            : typeof payload.name === 'string' ? payload.name : undefined,
        }
        const credential = asCredential(tokens, identity)
        const models = await listModels(fetchImpl, credential.value, signal)
        await serialize(async () => {
          signal.throwIfAborted()
          if (!isLocal() || signingOut) throw new Error('ChatGPT plan is only available in a local workspace.')
          const previous = getLlmConnection(CHATGPT_PLAN_CONNECTION_SLUG)
          const connection = {
            name: 'ChatGPT Plan', providerType: 'pi', piAuthProvider: 'openai', authType: 'oauth',
            models, defaultModel: models.some(model => model.id === previous?.defaultModel)
              ? previous?.defaultModel : models[0]!.id,
            modelSelectionMode: 'userDefined3Tier', createdAt: previous?.createdAt ?? Date.now(),
          } as const
          const saved = previous ? updateLlmConnection(CHATGPT_PLAN_CONNECTION_SLUG, connection)
            : addLlmConnection({ slug: CHATGPT_PLAN_CONNECTION_SLUG, ...connection })
          if (!saved) throw new Error('Could not save the ChatGPT model connection.')
          await store.set(CREDENTIAL, credential)
        })
      } finally {
        await callback.close()
      }
    } catch (error) {
      if (signal.aborted) throw new Error(attempt.signal.aborted ? 'ChatGPT sign-in cancelled.' : 'ChatGPT sign-in timed out.')
      throw error
    } finally {
      signIn = undefined
    }
  }

  function getAccessToken(): Promise<string> {
    if (signingOut) return Promise.reject(new Error('ChatGPT plan is disconnecting.'))
    return serialize(async () => {
      const store = getCredentialManager()
      const saved = await store.get(CREDENTIAL)
      if (!saved?.value || !saved.clientId || !saved.refreshToken) {
        throw new Error('Reconnect ChatGPT in Settings → AI → Connections to use this plan.')
      }
      if (saved.expiresAt && saved.expiresAt - Date.now() > REFRESH_MARGIN_MS) return saved.value
      try {
        const response = await requestTokens(fetchImpl, {
          grant_type: 'refresh_token', client_id: saved.clientId, refresh_token: saved.refreshToken, resource: RESOURCE,
        }, AbortSignal.timeout(15_000))
        const updated = asCredential(response, saved)
        await store.set(CREDENTIAL, updated)
        return updated.value
      } catch (error) {
        if (!(error instanceof RefreshRejected)) throw error
        await store.set(CREDENTIAL, clearTokens(saved))
        throw new Error('ChatGPT authorization expired or was revoked. Reconnect in Settings → AI → Connections.')
      }
    })
  }

  async function disconnect(stopRuntimes: () => Promise<void>): Promise<boolean> {
    if (signingOut) throw new Error('ChatGPT plan is already disconnecting.')
    signingOut = true
    signIn?.abort()
    try {
      const saved = await serialize(async () => {
        const store = getCredentialManager()
        const current = await store.get(CREDENTIAL)
        if (current) await store.set(CREDENTIAL, clearTokens(current))
        return current
      })
      const [, revoked] = await Promise.all([stopRuntimes(), revoke(fetchImpl, saved)])
      return revoked
    } finally {
      signingOut = false
    }
  }

  return { status, connect, getAccessToken, disconnect, cancel: () => signIn?.abort() }
}

async function loadHostId(): Promise<string> {
  const path = join(CONFIG_DIR, 'chatgpt-plan-host-id')
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 })
  try {
    await writeFile(path, `urn:uuid:${randomUUID()}`, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const hostId = (await readFile(path, 'utf8')).trim()
  if (!/^urn:uuid:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(hostId)) {
    throw new Error('The local ChatGPT installation identifier is invalid.')
  }
  return hostId
}

class RefreshRejected extends Error {}

async function revoke(fetchImpl: ProviderFetch, saved: StoredCredential | null): Promise<boolean> {
  if (!saved?.refreshToken || !saved.clientId) return true
  try {
    const response = await fetchImpl(`${ISSUER}/api/accounts/oauth/revoke`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ token: saved.refreshToken, token_type_hint: 'refresh_token', client_id: saved.clientId }),
    })
    return response.ok
  } catch {
    return false
  }
}

async function requestTokens(fetchImpl: ProviderFetch, body: Record<string, string>, signal: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetchImpl(`${ISSUER}/api/accounts/oauth/token`, {
    method: 'POST', redirect: 'error', body: new URLSearchParams(body), signal,
  }).catch(() => { throw new Error('Could not reach ChatGPT to authorize this connection.') })
  const json = await response.json().catch(() => null)
  if (!response.ok) {
    const invalidRefresh = ['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']
    if (body.grant_type === 'refresh_token' && invalidRefresh.includes(json?.error)) throw new RefreshRejected()
    throw new Error(`ChatGPT could not authorize the connection (HTTP ${response.status}).`)
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('ChatGPT returned an invalid token response.')
  return json
}

function asCredential(tokens: Record<string, unknown>, identity: Omit<StoredCredential, 'value'>): StoredCredential {
  const { access_token: access, refresh_token: refresh, expires_in: expires, scope } = tokens
  if (typeof scope !== 'string' || !scope.split(/\s+/).includes(DIRECT_SCOPE)) {
    throw new Error('ChatGPT plan usage was not authorized.')
  }
  if (typeof access !== 'string' || !access || access.startsWith('sk-') || typeof refresh !== 'string' || !refresh
    || typeof expires !== 'number' || !Number.isFinite(expires) || expires <= 0) {
    throw new Error('ChatGPT returned an invalid plan credential.')
  }
  return { ...identity, value: access, refreshToken: refresh, expiresAt: Date.now() + expires * 1000 }
}

function clearTokens(saved: StoredCredential): StoredCredential {
  return { value: '', clientId: saved.clientId, subject: saved.subject, accountLabel: saved.accountLabel }
}

async function listModels(fetchImpl: ProviderFetch, token: string, signal: AbortSignal): Promise<ModelDefinition[]> {
  const response = await fetchImpl(`${RESOURCE}/models`, {
    headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal,
  }).catch(() => { throw new Error('Could not reach OpenAI to list ChatGPT plan models.') })
  if (!response.ok) throw new Error(`OpenAI did not return ChatGPT plan models (HTTP ${response.status}).`)
  const body = await response.json()
  const supported = new Map(getPiModelsForAuthProvider('openai').map(model => [model.id.slice(3), model]))
  const models = Array.isArray(body?.models) ? body.models.flatMap((item: { slug?: string; display_name?: string; visibility?: string } | null) => {
    const model = item?.visibility === 'list' && item.slug ? supported.get(item.slug) : undefined
    if (!model) return []
    const name = typeof item?.display_name === 'string' && item.display_name ? item.display_name : model.name
    return [{ ...model, name, shortName: name }]
  }) : []
  if (!models.length) throw new Error('No ChatGPT plan model available to this account is supported by this version of Storyflow.')
  return models
}
