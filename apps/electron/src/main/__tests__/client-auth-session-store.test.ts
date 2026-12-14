// input: Fake credential manager records for desktop client auth sessions
// output: Regression coverage for bounded identity-session persistence and transient token cleanup
// pos: Guards the identity-session boundary without depending on the real credential backend

import { describe, expect, it, mock } from 'bun:test'
import { LEGACY_MANAGED_LLM_CONNECTION_SLUG, MANAGED_LLM_CONNECTION_SLUGS } from '@craft-agent/shared/config'
import { CredentialManager, credentialIdToAccount, type CredentialBackend, type StoredCredential } from '@craft-agent/shared/credentials'
import { createClientAuthService } from '../client-auth'
import { createClientAuthSessionStore } from '../client-auth-session-store'

function modelToken(exp: number): string {
  return [
    Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
    Buffer.from(JSON.stringify({ exp })).toString('base64url'),
    'signature',
  ].join('.')
}

function createManagerWithBackend(backend: CredentialBackend): CredentialManager {
  const manager = new CredentialManager()
  Object.assign(manager, {
    backends: [backend],
    writeBackend: backend,
    initialized: true,
  })
  return manager
}

describe('createClientAuthSessionStore', () => {
  it.each(['read', 'write'] as const)('continues startup after a credential %s failure and rejects saving', async failure => {
    const storageError = new Error(failure === 'read' ? 'Machine identity unavailable' : 'write failed')
    const set = mock(async () => {})
    const store = createClientAuthSessionStore(createManagerWithBackend({
      name: 'test-backend',
      priority: 100,
      isAvailable: async () => true,
      get: async id => {
        if (failure === 'read') throw storageError
        if (id.type === 'llm_api_key' && id.connectionSlug === LEGACY_MANAGED_LLM_CONNECTION_SLUG) {
          return { value: 'stale-model-token' }
        }
        return null
      },
      set,
      delete: async () => { throw storageError },
      list: async () => [],
    }))
    const reportLoadFailure = mock((_error: unknown) => {})

    expect(await store.load(reportLoadFailure)).toBeNull()
    expect(reportLoadFailure).toHaveBeenCalledTimes(1)
    expect(reportLoadFailure.mock.calls[0]?.[0]).toMatchObject({ errors: [storageError] })
    await expect(store.save({
      user: { provider: 'neon', userId: 'user-1' },
      appSessionToken: 'session-to-save',
    })).rejects.toThrow('Credential deletion could not be confirmed for llm_api_key')
    expect(set).not.toHaveBeenCalled()
  })

  it('reports a backend deletion failure from sign-out and still clears the other credentials', async () => {
    const sessionId = { type: 'client_auth_session' } as const
    const session = {
      user: { provider: 'neon' as const, userId: 'user-1' },
      appSessionToken: 'session-to-revoke',
    }
    const records = new Map<string, StoredCredential>([
      [credentialIdToAccount(sessionId), { value: JSON.stringify(session) }],
    ])
    for (const connectionSlug of [...MANAGED_LLM_CONNECTION_SLUGS, LEGACY_MANAGED_LLM_CONNECTION_SLUG]) {
      records.set(credentialIdToAccount({ type: 'llm_api_key', connectionSlug }), { value: 'stale-model-token' })
    }
    const backend: CredentialBackend = {
      name: 'test-backend',
      priority: 100,
      isAvailable: async () => true,
      get: async id => records.get(credentialIdToAccount(id)) ?? null,
      set: async (id, value) => { records.set(credentialIdToAccount(id), value) },
      delete: async id => {
        if (id.type === 'client_auth_session') throw new Error('write failed')
        return records.delete(credentialIdToAccount(id))
      },
      list: async () => [sessionId],
    }
    const service = createClientAuthService({ required: true, authBrokerUrl: 'https://auth.test' }, {
      initialSession: session,
      sessionStore: createClientAuthSessionStore(createManagerWithBackend(backend)),
      createAuthBrokerClient: () => ({
        revokeSession: async () => {},
        exchangeNeonToken: async () => { throw new Error('not used') },
        exchangeFeishuCode: async () => { throw new Error('not used') },
        refreshModelAccessToken: async () => { throw new Error('not used') },
      }),
    })

    await expect(service.signOut()).rejects.toThrow('Credential deletion could not be confirmed for client_auth_session')
    expect([...records.keys()]).toEqual([credentialIdToAccount(sessionId)])
    service.dispose()
  })

  it('persists only the identity session and removes managed model-token projections', async () => {
    const records = new Map<string, StoredCredential>()
    const keyFor = (id: unknown) => JSON.stringify(id)
    const store = createClientAuthSessionStore({
      get: async (id) => records.get(keyFor(id)) ?? null,
      set: async (id, credential) => {
        records.set(keyFor(id), credential)
      },
      deleteStrict: async (id) => {
        records.delete(keyFor(id))
      },
    })

    const token = modelToken(Math.floor(Date.now() / 1000) + 24 * 60 * 60)
    for (const connectionSlug of [...MANAGED_LLM_CONNECTION_SLUGS, 'wangsu-default']) {
      records.set(keyFor({ type: 'llm_api_key', connectionSlug }), { value: 'legacy-model-token' })
    }
    await store.save({
      user: {
        provider: 'feishu',
        userId: 'ou_user',
        email: 'USER@example.com',
        name: 'User',
        avatarUrl: 'https://example.com/user.png',
      },
      appSessionToken: 'app-session-token',
      modelAccessToken: token,
    })

    for (const connectionSlug of MANAGED_LLM_CONNECTION_SLUGS) {
      expect(records.has(keyFor({
        type: 'llm_api_key',
        connectionSlug,
      }))).toBe(false)
    }
    expect(records.has(keyFor({
      type: 'llm_api_key',
      connectionSlug: 'wangsu-default',
    }))).toBe(false)
    expect(await store.load()).toEqual({
      user: {
        provider: 'feishu',
        userId: 'ou_user',
        email: 'user@example.com',
        name: 'User',
        avatarUrl: 'https://example.com/user.png',
      },
      appSessionToken: 'app-session-token',
    })

    await store.clear()

    expect(records.size).toBe(0)
    expect(await store.load()).toBeNull()
  })

  it('ignores malformed persisted sessions and removes stale managed credentials', async () => {
    let managedCredentialDeleted = false
    let malformedSessionDeleted = false
    const store = createClientAuthSessionStore({
      get: async () => ({ value: JSON.stringify({ user: { provider: 'neon' } }) }),
      set: async () => {},
      deleteStrict: async (id) => {
        if (id.type === 'llm_api_key') managedCredentialDeleted = true
        if (id.type === 'client_auth_session') malformedSessionDeleted = true
      },
    })

    expect(await store.load()).toBeNull()
    expect(managedCredentialDeleted).toBe(true)
    expect(malformedSessionDeleted).toBe(true)
  })

  it('clears a model token that has no renewable app session', async () => {
    const records = new Map<string, StoredCredential>()
    const keyFor = (id: unknown) => JSON.stringify(id)
    records.set(keyFor({ type: 'client_auth_session' }), {
      value: JSON.stringify({
        user: { provider: 'neon', userId: 'user-1' },
        modelAccessToken: modelToken(Math.floor(Date.now() / 1000) + 3600),
      }),
    })
    records.set(keyFor({ type: 'llm_api_key', connectionSlug: 'storyflow-managed' }), {
      value: 'expired',
    })
    const store = createClientAuthSessionStore({
      get: async (id) => records.get(keyFor(id)) ?? null,
      set: async (id, credential) => {
        records.set(keyFor(id), credential)
      },
      deleteStrict: async (id) => { records.delete(keyFor(id)) },
    })

    expect(await store.load()).toBeNull()
    expect(records.size).toBe(0)
  })

  it('preserves a renewable app session while removing its stale model-token projection', async () => {
    const records = new Map<string, StoredCredential>()
    const keyFor = (id: unknown) => JSON.stringify(id)
    records.set(keyFor({ type: 'client_auth_session' }), {
      value: JSON.stringify({
        user: { provider: 'neon', userId: 'user-1' },
        appSessionToken: 'renewable-app-session',
        neonSessionCookie: '__Secure-neon-auth.session_token=encrypted-by-store',
        modelAccessToken: modelToken(Math.floor(Date.now() / 1000) + 60),
      }),
    })
    records.set(keyFor({ type: 'llm_api_key', connectionSlug: 'storyflow-managed' }), {
      value: 'stale-model-token',
    })
    const store = createClientAuthSessionStore({
      get: async (id) => records.get(keyFor(id)) ?? null,
      set: async (id, credential) => {
        records.set(keyFor(id), credential)
      },
      deleteStrict: async (id) => { records.delete(keyFor(id)) },
    })

    expect(await store.load()).toEqual({
      user: { provider: 'neon', userId: 'user-1' },
      appSessionToken: 'renewable-app-session',
    })
    expect(records.get(keyFor({ type: 'client_auth_session' }))).toEqual({
      value: JSON.stringify({
        user: { provider: 'neon', userId: 'user-1' },
        appSessionToken: 'renewable-app-session',
      }),
    })
    expect(records.has(keyFor({
      type: 'llm_api_key',
      connectionSlug: 'storyflow-managed',
    }))).toBe(false)
  })
})
