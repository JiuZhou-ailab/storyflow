// input: Encrypted credential manager entries and bounded Storyflow identity sessions
// output: Minimal durable identity sessions plus cleanup of transient or legacy credentials
// pos: Main-process persistence boundary; model capability tokens remain process-local

import { getCredentialManager, type CredentialId, type CredentialManager } from '@craft-agent/shared/credentials'
import {
  LEGACY_MANAGED_LLM_CONNECTION_SLUG,
  MANAGED_LLM_CONNECTION_SLUGS,
} from '@craft-agent/shared/config'
import type {
  ClientAuthSession,
  ClientAuthSessionStore,
  ClientAuthUser,
} from './client-auth'
import { isClientModelAccessTokenFresh } from './client-auth-token-lifecycle'

const CLIENT_AUTH_SESSION_ID = { type: 'client_auth_session' as const }
const MANAGED_MODEL_CREDENTIAL_IDS: CredentialId[] = [
  ...MANAGED_LLM_CONNECTION_SLUGS,
  LEGACY_MANAGED_LLM_CONNECTION_SLUG,
].map(connectionSlug => ({ type: 'llm_api_key', connectionSlug }))
type ClientAuthCredentialManager = Pick<CredentialManager, 'get' | 'set' | 'deleteStrict'>

export interface PersistentClientAuthSessionStore extends ClientAuthSessionStore {
  load(onLoadError?: (error: unknown) => void): Promise<ClientAuthSession | null>
}

export function createClientAuthSessionStore(
  credentialManager: ClientAuthCredentialManager = getCredentialManager(),
): PersistentClientAuthSessionStore {
  return {
    async load(onLoadError): Promise<ClientAuthSession | null> {
      try {
        const credential = await credentialManager.get(CLIENT_AUTH_SESSION_ID)
        const session = credential?.value ? parseClientAuthSession(credential.value) : null
        if (!session?.appSessionToken) {
          if (credential) {
            await clearStoredSession(credentialManager)
          } else {
            await clearManagedModelCredentials(credentialManager)
          }
          return null
        }

        const renewableSession = withoutModelAccessToken(session)
        const serializedSession = JSON.stringify(renewableSession)
        if (credential?.value !== serializedSession) {
          await credentialManager.set(CLIENT_AUTH_SESSION_ID, {
            value: serializedSession,
          })
        }
        await clearManagedModelCredentials(credentialManager)
        return renewableSession
      } catch (error) {
        onLoadError?.(error)
        return null
      }
    },

    async save(session: ClientAuthSession): Promise<void> {
      if (!session.appSessionToken) {
        throw new Error('Client auth session cannot be renewed')
      }
      if (session.modelAccessToken && !isClientModelAccessTokenFresh(session.modelAccessToken)) {
        throw new Error('Model access token is invalid or expired')
      }
      await clearManagedModelCredentials(credentialManager)
      await credentialManager.set(CLIENT_AUTH_SESSION_ID, {
        value: JSON.stringify(withoutModelAccessToken(session)),
      })
    },

    async clear(): Promise<void> {
      await clearStoredSession(credentialManager)
    },
  }
}

async function clearStoredSession(credentialManager: ClientAuthCredentialManager): Promise<void> {
  await clearCredentials(credentialManager, [
    CLIENT_AUTH_SESSION_ID,
    ...MANAGED_MODEL_CREDENTIAL_IDS,
  ])
}

// ponytail: cleanup is limited to reserved pre-migration credential IDs; remove only
// when supported upgrade paths prove these IDs cannot remain, not merely after one release.
async function clearManagedModelCredentials(
  credentialManager: ClientAuthCredentialManager,
): Promise<void> {
  await clearCredentials(credentialManager, MANAGED_MODEL_CREDENTIAL_IDS)
}

async function clearCredentials(
  credentialManager: ClientAuthCredentialManager,
  ids: CredentialId[],
): Promise<void> {
  const failures: unknown[] = []
  for (const id of ids) {
    try {
      await credentialManager.deleteStrict(id)
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) throw failures[0]
}

function parseClientAuthSession(value: string): ClientAuthSession | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null
  }

  const record = parsed as Record<string, unknown>
  const user = parseClientAuthUser(record.user)
  if (!user) return null

  const appSessionToken = typeof record.appSessionToken === 'string' && record.appSessionToken.trim()
    ? record.appSessionToken.trim()
    : undefined
  const modelAccessToken = typeof record.modelAccessToken === 'string' && record.modelAccessToken.trim()
    ? record.modelAccessToken.trim()
    : undefined
  return {
    user,
    ...(appSessionToken ? { appSessionToken } : {}),
    ...(modelAccessToken ? { modelAccessToken } : {}),
  }
}

function withoutModelAccessToken(session: ClientAuthSession): ClientAuthSession {
  return {
    user: session.user,
    ...(session.appSessionToken ? { appSessionToken: session.appSessionToken } : {}),
  }
}

function parseClientAuthUser(value: unknown): ClientAuthUser | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }

  const record = value as Record<string, unknown>
  const provider = record.provider === 'neon' || record.provider === 'feishu'
    ? record.provider
    : null
  const userId = typeof record.userId === 'string' && record.userId.trim()
    ? record.userId.trim()
    : null

  if (!provider || !userId) return null

  const email = typeof record.email === 'string' && record.email.trim()
    ? record.email.trim().toLowerCase()
    : undefined
  const emailVerified = typeof record.emailVerified === 'boolean'
    ? record.emailVerified
    : undefined
  const name = typeof record.name === 'string' && record.name.trim()
    ? record.name.trim()
    : undefined
  const avatarUrl = typeof record.avatarUrl === 'string' && record.avatarUrl.trim()
    ? record.avatarUrl.trim()
    : undefined

  return {
    provider,
    userId,
    ...(email ? { email } : {}),
    ...(emailVerified !== undefined ? { emailVerified } : {}),
    ...(name ? { name } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
  }
}
