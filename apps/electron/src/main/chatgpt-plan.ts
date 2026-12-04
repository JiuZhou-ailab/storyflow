// Electron stores the verified account; Pi runs OAuth and the local child only gets a Responses bearer.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'
import type { OAuthCredential } from '@earendil-works/pi-ai'
import { registerLazyOAuthFlows } from '@earendil-works/pi-ai/lazy-oauth'
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'
import { generateCallbackPage } from '@craft-agent/shared/auth'
import { addLlmConnection, CHATGPT_PLAN_CONNECTION_SLUG, getLlmConnection, getPiModelsForAuthProvider, updateLlmConnection, type ModelDefinition } from '@craft-agent/shared/config'
import { CONFIG_DIR } from '@craft-agent/shared/config/paths'
import { getCredentialManager, type StoredCredential } from '@craft-agent/shared/credentials'

const ISSUER = 'https://auth.openai.com'
const RESOURCE = 'https://api.openai.com/v1'
const CREDENTIAL = { type: 'chatgpt_plan' } as const
const CONNECT_TIMEOUT_MS = 5 * 60 * 1000
const INVALID_REFRESH = ['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']
// Include Pi's native OAuth modules in the packaged Electron bundle.
registerLazyOAuthFlows()
const oauth = openaiProvider().auth!.oauth!

type ProviderFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface ChatGptPlanService {
  status(): Promise<{ connected: boolean; canReconnect: boolean; account?: string }>
  connect(isLocal: () => boolean, differentAccount?: boolean): Promise<void>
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
      canReconnect: Boolean(existing?.clientId && existing.subject),
      account: existing?.accountLabel,
    }
  }

  async function connect(isLocal: () => boolean, differentAccount = false): Promise<void> {
    if (signIn || signingOut) throw new Error('Another ChatGPT connection operation is in progress.')
    const attempt = new AbortController()
    signIn = attempt
    const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(CONNECT_TIMEOUT_MS)])
    try {
      const store = getCredentialManager()
      const existing = await store.get(CREDENTIAL)
      if (existing?.value && existing.refreshToken) throw new Error('Disconnect ChatGPT before connecting again.')
      const registration = differentAccount ? undefined : existing
      const deviceId = await loadDeviceId()
      signal.throwIfAborted()
      if (!isLocal()) throw new Error('ChatGPT plan is only available in a local workspace.')
      const authorization = await oauth.login({
        signal,
        notify(event) {
          if (event.type !== 'auth_url') return
          void Promise.resolve().then(async () => {
            if (!signal.aborted) await openBrowser(event.url)
          }).catch(() => attempt.abort(new Error('Could not open the browser for ChatGPT sign-in.')))
        },
        // The desktop waits for the loopback callback, not a pasted URL.
        prompt: ({ signal: promptSignal }) => {
          const waiting = promptSignal ?? signal
          waiting.throwIfAborted()
          const { promise, reject } = Promise.withResolvers<string>()
          waiting.addEventListener('abort', () => reject(waiting.reason), { once: true })
          return promise
        },
      }, {
        agentName: 'Storyflow',
        getDeviceId: () => deviceId,
        openaiChatGPT: {
          clientId: registration?.clientId,
          idTokenHint: registration?.idToken,
          renderCallbackPage: isSuccess => generateCallbackPage({
            title: isSuccess ? 'Authorization Complete' : 'Authorization Failed',
            isSuccess,
            appType: 'electron',
          }),
        },
      })
      const { idToken, nonce, clientId } = authorization
      if (typeof idToken !== 'string' || typeof clientId !== 'string' || typeof nonce !== 'string') {
        throw new Error('ChatGPT returned no verifiable identity.')
      }
      const { payload } = await jwtVerify(idToken, jwks, {
        issuer: ISSUER, audience: clientId, algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'nonce'],
      }).catch(() => { throw new Error('ChatGPT identity could not be verified.') })
      if (!payload.sub || payload.nonce !== nonce || (registration?.subject && payload.sub !== registration.subject)) {
        throw new Error('The ChatGPT identity does not match this connection.')
      }
      if (differentAccount && (clientId === existing?.clientId || payload.sub === existing?.subject)) {
        throw new Error('Choose a different ChatGPT account in your browser, then try again.')
      }
      const credential = storeCredential(authorization, {
        clientId,
        idToken,
        subject: payload.sub,
        accountLabel: typeof payload.email === 'string' ? payload.email
          : typeof payload.name === 'string' ? payload.name : undefined,
      })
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
    } catch (error) {
      if (attempt.signal.aborted) throw attempt.signal.reason
      if (signal.aborted) throw new Error('ChatGPT sign-in timed out.')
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
      if (saved.expiresAt && saved.expiresAt > Date.now()) return saved.value
      try {
        const response = await oauth.refresh({
          type: 'oauth', access: saved.value, refresh: saved.refreshToken,
          expires: saved.expiresAt ?? 0, clientId: saved.clientId,
        }, AbortSignal.timeout(15_000))
        const updated = storeCredential(response, saved)
        await store.set(CREDENTIAL, updated)
        return updated.value
      } catch (error) {
        if (!(error instanceof Error) || typeof error.cause !== 'string' || !INVALID_REFRESH.includes(error.cause)) throw error
        await store.set(CREDENTIAL, clearTokens(saved))
        throw new Error('ChatGPT authorization expired or was revoked. Reconnect in Settings → AI → Connections.')
      }
    })
  }

  async function disconnect(stopRuntimes: () => Promise<void>): Promise<boolean> {
    if (signingOut) throw new Error('ChatGPT plan is already disconnecting.')
    signingOut = true
    cancel()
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

  function cancel() {
    signIn?.abort(new Error('ChatGPT sign-in cancelled.'))
  }

  return { status, connect, getAccessToken, disconnect, cancel }
}

async function loadDeviceId(): Promise<string> {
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
  return hostId.slice('urn:uuid:'.length)
}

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

function storeCredential({ access, refresh, expires }: OAuthCredential, identity: Omit<StoredCredential, 'value'>): StoredCredential {
  if (access.startsWith('sk-') || /\s/.test(access)) {
    throw new Error('ChatGPT returned an invalid plan credential.')
  }
  return { ...identity, value: access, refreshToken: refresh, expiresAt: expires }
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
