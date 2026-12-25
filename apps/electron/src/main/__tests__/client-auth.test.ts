// input: Electron client auth config, mocked Neon Auth service, and broker callbacks.
// output: Contract tests for desktop auth state, registration, persistence, and broker login.
// pos: Main-process regression coverage for the desktop auth gate boundary.

import { describe, expect, it } from 'bun:test'
import {
  createClientAuthConfigFromEnv,
  createClientAuthConfigFromRuntimeEnv,
  createClientAuthService,
  type ClientAuthBrokerClient,
  type ClientAuthBrokerExchangeResult,
  type ClientAuthBrokerTokenRefreshResult,
  type ClientAuthNeonService,
} from '../client-auth'
import { ClientAuthBrokerHttpError, classifyModelAccessRefreshFailure } from '../client-auth-broker'
import { ManagedAccessRefreshError } from '@craft-agent/shared/auth/managed-access'

function modelToken(expiresAtMs: number): string {
  return [
    Buffer.from('{}').toString('base64url'),
    Buffer.from(JSON.stringify({ exp: expiresAtMs / 1000 })).toString('base64url'),
    'signature',
  ].join('.')
}

const unusedBrokerMethods: ClientAuthBrokerClient = {
  revokeSession: async () => {},
  exchangeNeonToken: async () => { throw new Error('not used') },
  exchangeFeishuCode: async () => { throw new Error('not used') },
  refreshModelAccessToken: async () => { throw new Error('not used') },
}

it('signs out locally before remote revocation and reports an unconfirmed remote result', async () => {
  const service = createClientAuthService({ required: true, authBrokerUrl: 'https://auth.test' }, {
    initialSession: { user: { provider: 'neon', userId: 'user' }, appSessionToken: 'session-to-revoke' },
    createAuthBrokerClient: () => ({ ...unusedBrokerMethods, revokeSession: async input => {
      expect(input.appSessionToken).toBe('session-to-revoke')
      expect(service.getState().authenticated).toBe(false)
      throw new Error('offline')
    } }),
  })
  await expect(service.signOut()).rejects.toThrow('remote session revocation could not be confirmed')
  expect(service.getState().authenticated).toBe(false)
})

describe('managed model access renewal failures', () => {
  const failingService = (failure: unknown) => createClientAuthService({ required: true, authBrokerUrl: 'https://auth.test' }, {
    initialSession: { user: { provider: 'neon', userId: 'user' }, appSessionToken: 'app-session' },
    createAuthBrokerClient: () => ({ ...unusedBrokerMethods, refreshModelAccessToken: async () => { throw failure } }),
  })

  it.each([
    [new ClientAuthBrokerHttpError('Authentication required', 401, { reason: 'session_revoked', correlationId: 'ref-401' }), 'sign_in', false, 'session_revoked', 'ref-401'],
    [new ClientAuthBrokerHttpError('Invalid client session', 401), 'sign_in', false, undefined, undefined],
    [new ClientAuthBrokerHttpError('Managed access permission denied', 403, { reason: 'account_disabled', correlationId: 'ref-403' }), 'access_removed', true, 'account_disabled', 'ref-403'],
    [new ClientAuthBrokerHttpError('Access service temporarily unavailable', 503, { reason: 'dependency_unavailable' }), 'service_unavailable', true, 'dependency_unavailable', undefined],
    [new ClientAuthBrokerHttpError('Model access refresh failed: HTTP 502', 502), 'service_unavailable', true, undefined, undefined],
    [new TypeError('fetch failed'), 'service_unavailable', true, undefined, undefined],
    [new DOMException('The operation timed out.', 'TimeoutError'), 'service_unavailable', true, undefined, undefined],
  ] as const)('classifies %p as %s and only clears login on identity rejection', async (failure, recovery, keepsLogin, reason, correlationId) => {
    const service = failingService(failure)
    const error = await service.ensureModelAccessToken({ force: true }).catch(caught => caught)
    // Same composition as the Product Host runtime hook.
    const classified = classifyModelAccessRefreshFailure(error, service.getState().authenticated)

    expect(classified).toBeInstanceOf(ManagedAccessRefreshError)
    expect(classified.recovery).toBe(recovery)
    expect(classified.reason).toBe(reason)
    expect(classified.correlationId).toBe(correlationId)
    expect(classified.cause).toBe(failure)
    expect(service.getState().authenticated).toBe(keepsLogin)
    service.dispose()
  })

  it('asks a signed-out client to sign in and keeps already classified failures', async () => {
    const service = createClientAuthService({ required: true, authBrokerUrl: 'https://auth.test' }, {
      createAuthBrokerClient: () => unusedBrokerMethods,
    })
    const error = await service.ensureModelAccessToken({ force: true }).catch(caught => caught)
    expect(classifyModelAccessRefreshFailure(error, service.getState().authenticated).recovery).toBe('sign_in')
    const classified = new ManagedAccessRefreshError('access_removed')
    expect(classifyModelAccessRefreshFailure(classified, true)).toBe(classified)
    service.dispose()
  })
})

const unusedNeonSessionMethods = {
  verifyEmailOtp: async () => {},
  sendEmailVerificationOtp: async () => {},
  getSessionToken: async () => { throw new Error('not used') },
}

function neonBroker(user: ClientAuthBrokerExchangeResult['user']): ClientAuthBrokerClient {
  return {
    ...unusedBrokerMethods,
    exchangeNeonToken: async () => ({
      user,
      appSessionToken: 'app-session-token',
      modelAccessToken: 'model-access-token',
    }),
  }
}

describe('client auth', () => {
  it('keeps shell access separate from managed-account authentication', () => {
    const service = createClientAuthService({ required: false })
    expect(service.getState()).toEqual({
      required: false,
      configured: false,
      authenticated: false,
      emailPasswordEnabled: false,
      emailSignUpEnabled: false,
      feishuLoginEnabled: false,
    })
  })

  it('keeps packaged local workspace access available by default', () => {
    const config = createClientAuthConfigFromEnv({
      CRAFT_IS_PACKAGED: '1',
    })
    const service = createClientAuthService(config)
    expect(service.getState()).toEqual({
      required: false,
      configured: false,
      authenticated: false,
      emailPasswordEnabled: false,
      emailSignUpEnabled: false,
      feishuLoginEnabled: false,
    })
  })

  it('allows explicitly disabling client auth in packaged runtime', () => {
    const config = createClientAuthConfigFromEnv({
      CRAFT_IS_PACKAGED: '1',
      CRAFT_CLIENT_AUTH_REQUIRED: 'false',
    })
    const service = createClientAuthService(config)
    expect(service.getState()).toEqual({
      required: false,
      configured: false,
      authenticated: false,
      emailPasswordEnabled: false,
      emailSignUpEnabled: false,
      feishuLoginEnabled: false,
    })
  })

  it('uses bundled auth values when runtime process env is empty in packaged builds', () => {
    const config = createClientAuthConfigFromRuntimeEnv({}, {
      CRAFT_CLIENT_AUTH_REQUIRED: 'true',
      CRAFT_CLIENT_AUTH_BROKER_URL: 'https://auth.storyflow.example.com',
      CRAFT_CLIENT_FEISHU_APP_ID: 'cli_test',
      CRAFT_CLIENT_NEON_AUTH_BASE_URL: 'https://auth.example.com',
      CRAFT_CLIENT_NEON_AUTH_USERNAME_EMAIL_DOMAIN: 'users.craft.invalid',
    })
    expect(config.required).toBe(true)
    expect(config.authBrokerUrl).toBe('https://auth.storyflow.example.com')
    expect(config.feishuBrokerAuth?.appId).toBe('cli_test')
    expect(config.neonAuth?.baseUrl).toBe('https://auth.example.com')
    expect(config.neonAuth?.usernameEmailDomain).toBe('users.craft.invalid')
  })

  it('does not let empty runtime env values erase bundled auth config', () => {
    const config = createClientAuthConfigFromRuntimeEnv({
      CRAFT_CLIENT_AUTH_BROKER_URL: '',
      CRAFT_CLIENT_FEISHU_APP_ID: '',
    }, {
      CRAFT_CLIENT_AUTH_REQUIRED: 'true',
      CRAFT_CLIENT_AUTH_BROKER_URL: 'https://auth.storyflow.example.com',
      CRAFT_CLIENT_FEISHU_APP_ID: 'cli_test',
    })
    expect(config.authBrokerUrl).toBe('https://auth.storyflow.example.com')
    expect(config.feishuBrokerAuth?.appId).toBe('cli_test')
  })

  it('blocks required auth when Neon Auth is not configured', async () => {
    const service = createClientAuthService({ required: true })
    expect(service.getState()).toEqual({
      required: true,
      configured: false,
      authenticated: false,
      emailPasswordEnabled: false,
      emailSignUpEnabled: false,
      feishuLoginEnabled: false,
    })
    await expect(service.signIn({ identifier: 'zjding', password: 'secret' }))
      .rejects
      .toThrow('Client auth is not configured')
  })

  it('does not expose Neon login when the renewable-session broker is missing', async () => {
    const service = createClientAuthService({
      required: true,
      neonAuth: { baseUrl: 'https://auth.example.com' },
    })

    expect(service.getState()).toMatchObject({
      configured: false,
      authenticated: false,
      emailPasswordEnabled: false,
    })
    await expect(service.signIn({ identifier: 'user@example.com', password: 'secret' }))
      .rejects
      .toThrow('Client auth is not configured')
  })

  it('stores the verified Neon Auth identity after password sign-in', async () => {
    const calls: Array<{ email: string, password: string, origin?: string }> = []
    const fakeNeonAuth: ClientAuthNeonService = {
      ...unusedNeonSessionMethods,
      isConfigured: () => true,
      getClientConfig: () => ({
        enabled: true,
        baseUrl: 'https://auth.example.com',
        usernameLoginEnabled: true,
      }),
      authenticateWithEmailPassword: async (input) => {
        calls.push({
          email: input.email,
          password: input.password,
          origin: input.origin,
        })
        return { status: 'authenticated', token: 'jwt-token' }
      },
      verifyToken: async (token) => {
        expect(token).toBe('jwt-token')
        return {
          provider: 'neon',
          userId: 'user-1',
          subject: 'neon:user-1',
          email: 'zjding@users.craft.invalid',
          emailVerified: true,
          name: 'zjding',
        }
      },
    }

    const service = createClientAuthService({
      required: true,
      neonAuthOrigin: 'http://localhost:9100',
      authBrokerUrl: 'https://auth.storyflow.example.com',
      neonAuth: {
        baseUrl: 'https://auth.example.com',
        usernameEmailDomain: 'users.craft.invalid',
      },
    }, {
      createNeonAuthService: () => fakeNeonAuth,
      createAuthBrokerClient: () => neonBroker({
        provider: 'neon',
        userId: 'user-1',
        email: 'zjding@users.craft.invalid',
        emailVerified: true,
        name: 'zjding',
      }),
    })

    const signedIn = await service.signIn({ identifier: 'zjding', password: 'secret' })

    expect(calls).toEqual([
      { email: 'zjding', password: 'secret', origin: 'http://localhost:9100' },
    ])
    expect(signedIn).toEqual({
      provider: 'neon',
      userId: 'user-1',
      email: 'zjding@users.craft.invalid',
      emailVerified: true,
      name: 'zjding',
    })
    expect(service.getState()).toEqual({
      required: true,
      configured: true,
      authenticated: true,
      emailPasswordEnabled: true,
      emailSignUpEnabled: false,
      feishuLoginEnabled: false,
      usernameLoginEnabled: true,
      user: signedIn,
    })
  })

  it('keeps email sign-up disabled unless the desktop config explicitly enables it', async () => {
    const calls: Array<{ mode: string }> = []
    const fakeNeonAuth: ClientAuthNeonService = {
      ...unusedNeonSessionMethods,
      isConfigured: () => true,
      getClientConfig: () => ({ enabled: true, emailSignUpEnabled: false }),
      authenticateWithEmailPassword: async (input) => {
        calls.push({ mode: input.mode })
        return { status: 'authenticated', token: 'unexpected-token' }
      },
      verifyToken: async () => {
        throw new Error('verifyToken should not be called')
      },
    }
    const service = createClientAuthService(
      {
        required: true,
        authBrokerUrl: 'https://auth.storyflow.example.com',
        neonAuth: { baseUrl: 'https://auth.example.com' },
      },
      {
        createNeonAuthService: () => fakeNeonAuth,
        createAuthBrokerClient: () => neonBroker({ provider: 'neon', userId: 'pending-user' }),
      },
    )

    expect(service.getState()).toEqual({
      required: true,
      configured: true,
      authenticated: false,
      emailPasswordEnabled: true,
      emailSignUpEnabled: false,
      feishuLoginEnabled: false,
    })
    await expect(service.signUp({
      identifier: 'new@example.com',
      password: 'secret',
    })).rejects.toThrow('Email sign-up is disabled')
    expect(calls).toEqual([])
  })

  it('restores a persisted desktop auth session on process start', () => {
    const service = createClientAuthService({
      required: true,
      authBrokerUrl: 'https://auth.storyflow.example.com',
    }, {
      createAuthBrokerClient: () => unusedBrokerMethods,
      initialSession: {
        user: {
          provider: 'neon',
          userId: 'user-1',
          email: 'user@example.com',
        },
        appSessionToken: 'app-session-token',
        modelAccessToken: 'model-access-token',
      },
    })

    expect(service.getState()).toEqual({
      required: true,
      configured: false,
      authenticated: true,
      emailPasswordEnabled: false,
      emailSignUpEnabled: false,
      feishuLoginEnabled: false,
      user: {
        provider: 'neon',
        userId: 'user-1',
        email: 'user@example.com',
      },
    })
  })

  it('uses the renewable app session, not a model-token projection, as required-auth identity', () => {
    const legacyService = createClientAuthService({ required: true }, {
      initialSession: {
        user: {
          provider: 'neon',
          userId: 'user-1',
        },
        modelAccessToken: 'legacy-model-token',
      },
    })
    const renewableService = createClientAuthService({
      required: true,
      authBrokerUrl: 'https://auth.storyflow.example.com',
    }, {
      createAuthBrokerClient: () => unusedBrokerMethods,
      initialSession: {
        user: {
          provider: 'neon',
          userId: 'user-1',
        },
        appSessionToken: 'app-session-token',
      },
    })

    expect(legacyService.getState().authenticated).toBe(false)
    expect(renewableService.getState().authenticated).toBe(true)
  })

  it('persists and clears the desktop auth session around password sign-in', async () => {
    const savedSessions: unknown[] = []
    let clearCount = 0
    const fakeNeonAuth: ClientAuthNeonService = {
      ...unusedNeonSessionMethods,
      isConfigured: () => true,
      getClientConfig: () => ({ enabled: true }),
      authenticateWithEmailPassword: async () => ({ status: 'authenticated', token: 'jwt-token' }),
      verifyToken: async () => ({
        provider: 'neon',
        userId: 'user-1',
        subject: 'neon:user-1',
        email: 'user@example.com',
      }),
    }

    const service = createClientAuthService({
      required: true,
      authBrokerUrl: 'https://auth.storyflow.example.com',
      neonAuth: { baseUrl: 'https://auth.example.com' },
    }, {
      createNeonAuthService: () => fakeNeonAuth,
      createAuthBrokerClient: () => neonBroker({
        provider: 'neon',
        userId: 'user-1',
        email: 'user@example.com',
      }),
      sessionStore: {
        save: async (session) => { savedSessions.push(session) },
        clear: async () => { clearCount += 1 },
      },
    })

    await service.signIn({ identifier: 'user@example.com', password: 'secret' })
    await service.signOut()

    expect(savedSessions).toEqual([{
      user: {
        provider: 'neon',
        userId: 'user-1',
        email: 'user@example.com',
      },
      appSessionToken: 'app-session-token',
      modelAccessToken: 'model-access-token',
    }])
    expect(clearCount).toBe(1)
    expect(service.getState().authenticated).toBe(false)
  })

  it('rejects a Neon broker login without a renewable app session', async () => {
    const fakeNeonAuth: ClientAuthNeonService = {
      ...unusedNeonSessionMethods,
      isConfigured: () => true,
      getClientConfig: () => ({ enabled: true }),
      authenticateWithEmailPassword: async () => ({ status: 'authenticated', token: 'jwt-token' }),
      verifyToken: async () => ({
        provider: 'neon',
        userId: 'user-1',
        subject: 'neon:user-1',
      }),
    }
    let saveCount = 0
    const service = createClientAuthService({
      required: true,
      neonAuth: { baseUrl: 'https://auth.example.com' },
      authBrokerUrl: 'https://auth.storyflow.example.com',
    }, {
      createNeonAuthService: () => fakeNeonAuth,
      createAuthBrokerClient: () => ({
        ...unusedBrokerMethods,
        exchangeNeonToken: async () => ({
          user: { provider: 'neon', userId: 'user-1' },
          modelAccessToken: 'model-access-token',
        }),
      }),
      sessionStore: {
        save: async () => { saveCount += 1 },
        clear: async () => {},
      },
    })

    await expect(service.signIn({ identifier: 'user@example.com', password: 'secret' }))
      .rejects
      .toThrow('app session token')
    expect(saveCount).toBe(0)
    expect(service.getState().authenticated).toBe(false)
  })

  it('registers a Neon Auth email account and signs in when the provider returns a token', async () => {
    const events: string[] = []
    const calls: Array<{ mode: string, email: string, password: string, name?: string, origin?: string }> = []
    const fakeNeonAuth: ClientAuthNeonService = {
      ...unusedNeonSessionMethods,
      isConfigured: () => true,
      getClientConfig: () => ({ enabled: true, emailSignUpEnabled: true }),
      authenticateWithEmailPassword: async (input) => {
        events.push('neon-sign-up')
        calls.push({
          mode: input.mode,
          email: input.email,
          password: input.password,
          name: input.name,
          origin: input.origin,
        })
        return { status: 'authenticated', token: 'signup-jwt-token' }
      },
      verifyToken: async (token) => {
        expect(token).toBe('signup-jwt-token')
        return {
          provider: 'neon',
          userId: 'user-registered',
          subject: 'neon:user-registered',
          email: 'new@example.com',
          emailVerified: true,
          name: 'New User',
        }
      },
    }
    const service = createClientAuthService({
      required: true,
      neonAuthOrigin: 'http://localhost:9100',
      authBrokerUrl: 'https://auth.storyflow.example.com',
      neonAuth: { baseUrl: 'https://auth.example.com', emailSignUpEnabled: true },
    }, {
      createNeonAuthService: () => fakeNeonAuth,
      createAuthBrokerClient: () => ({
        ...unusedBrokerMethods,
        exchangeNeonToken: async (input) => {
          events.push('exchange')
          expect(input.token).toBe('signup-jwt-token')
          return {
            user: {
              provider: 'neon',
              userId: 'user-registered',
              email: 'new@example.com',
              emailVerified: true,
              name: 'New User',
            },
            appSessionToken: 'app-session-token',
            modelAccessToken: 'model-access-token',
          }
        },
      }),
    })

    const result = await service.signUp({
      identifier: 'new@example.com',
      password: 'secret',
      name: 'New User',
    })

    expect(calls).toEqual([{
      mode: 'sign-up',
      email: 'new@example.com',
      password: 'secret',
      name: 'New User',
      origin: 'http://localhost:9100',
    }])
    expect(result).toEqual({
      status: 'authenticated',
      user: {
        provider: 'neon',
        userId: 'user-registered',
        email: 'new@example.com',
        emailVerified: true,
        name: 'New User',
      },
    })
    expect(service.getState().authenticated).toBe(true)
    expect(events).toEqual(['neon-sign-up', 'exchange'])
  })

  it('keeps the client unauthenticated when Neon Auth registration requires email verification', async () => {
    const fakeNeonAuth: ClientAuthNeonService = {
      ...unusedNeonSessionMethods,
      isConfigured: () => true,
      getClientConfig: () => ({ enabled: true, emailSignUpEnabled: true }),
      authenticateWithEmailPassword: async () => ({
        status: 'verification-required',
        user: {
          id: 'pending-user',
          email: 'pending@example.com',
          emailVerified: false,
          name: 'Pending User',
        },
      }),
      verifyToken: async () => {
        throw new Error('verifyToken should not be called')
      },
    }
    const service = createClientAuthService(
      {
        required: true,
        authBrokerUrl: 'https://auth.storyflow.example.com',
        neonAuth: { baseUrl: 'https://auth.example.com', emailSignUpEnabled: true },
      },
      {
        createNeonAuthService: () => fakeNeonAuth,
        createAuthBrokerClient: () => neonBroker({ provider: 'neon', userId: 'pending-user' }),
      },
    )

    const result = await service.signUp({
      identifier: 'pending@example.com',
      password: 'secret',
      name: 'Pending User',
    })

    expect(result).toEqual({
      status: 'verification-required',
      user: {
        provider: 'neon',
        userId: 'pending-user',
        email: 'pending@example.com',
        emailVerified: false,
        name: 'Pending User',
      },
    })
    expect(service.getState().authenticated).toBe(false)
  })

  it('delegates email verification to Neon Auth without exposing the session cookie', async () => {
    let verificationInput: unknown
    const service = createClientAuthService({
      required: true,
      authBrokerUrl: 'https://auth.storyflow.example.com',
      neonAuthOrigin: 'http://localhost:9100',
      neonAuth: { baseUrl: 'https://auth.example.com', emailSignUpEnabled: true },
    }, {
      createNeonAuthService: () => ({
        ...unusedNeonSessionMethods,
        isConfigured: () => true,
        getClientConfig: () => ({ enabled: true, emailSignUpEnabled: true }),
        authenticateWithEmailPassword: async () => { throw new Error('not used') },
        verifyEmailOtp: async (input) => { verificationInput = input },
        verifyToken: async () => { throw new Error('not used') },
      }),
      createAuthBrokerClient: () => unusedBrokerMethods,
    })

    await service.verifyEmailOtp({ email: 'invitee@example.com', otp: '123456' })
    expect(verificationInput).toEqual({
      email: 'invitee@example.com',
      otp: '123456',
      origin: 'http://localhost:9100',
    })
  })

  it('delegates verification-email resend to Neon Auth', async () => {
    let resendInput: unknown
    const service = createClientAuthService({
      required: true,
      authBrokerUrl: 'https://auth.storyflow.example.com',
      neonAuthOrigin: 'http://localhost:9100',
      neonAuth: { baseUrl: 'https://auth.example.com', emailSignUpEnabled: true },
    }, {
      createNeonAuthService: () => ({
        ...unusedNeonSessionMethods,
        isConfigured: () => true,
        getClientConfig: () => ({ enabled: true, emailSignUpEnabled: true }),
        authenticateWithEmailPassword: async () => { throw new Error('not used') },
        sendEmailVerificationOtp: async (input) => { resendInput = input },
        verifyToken: async () => { throw new Error('not used') },
      }),
      createAuthBrokerClient: () => unusedBrokerMethods,
    })

    await service.sendEmailVerificationOtp({ email: 'invitee@example.com' })
    expect(resendInput).toEqual({
      email: 'invitee@example.com',
      origin: 'http://localhost:9100',
    })
  })

  it('keeps the client unauthenticated when sign-up does not prove email verification', async () => {
    const fakeNeonAuth: ClientAuthNeonService = {
      ...unusedNeonSessionMethods,
      isConfigured: () => true,
      getClientConfig: () => ({ enabled: true, emailSignUpEnabled: true }),
      authenticateWithEmailPassword: async () => ({ status: 'authenticated', token: 'signup-jwt-token' }),
      verifyToken: async (token) => {
        expect(token).toBe('signup-jwt-token')
        return {
          provider: 'neon',
          userId: 'pending-user',
          subject: 'neon:pending-user',
          email: 'pending@example.com',
          name: 'Pending User',
        }
      },
    }
    const service = createClientAuthService(
      {
        required: true,
        authBrokerUrl: 'https://auth.storyflow.example.com',
        neonAuth: { baseUrl: 'https://auth.example.com', emailSignUpEnabled: true },
      },
      {
        createNeonAuthService: () => fakeNeonAuth,
        createAuthBrokerClient: () => neonBroker({ provider: 'neon', userId: 'pending-user' }),
      },
    )

    const result = await service.signUp({
      identifier: 'pending@example.com',
      password: 'secret',
      name: 'Pending User',
    })

    expect(result).toEqual({
      status: 'verification-required',
      user: {
        provider: 'neon',
        userId: 'pending-user',
        email: 'pending@example.com',
        name: 'Pending User',
      },
    })
    expect(service.getState().authenticated).toBe(false)
  })

  it('silently refreshes a stale model token and persists rotated broker tokens', async () => {
    const now = Date.UTC(2026, 6, 27)
    const refreshedModelToken = modelToken(now + 24 * 60 * 60 * 1000)
    const savedSessions: unknown[] = []
    const changes: unknown[] = []
    let refreshCount = 0
    const broker: ClientAuthBrokerClient = {
      ...unusedBrokerMethods,
      refreshModelAccessToken: async (input) => {
        refreshCount += 1
        expect(input).toEqual({
          brokerUrl: 'https://auth.storyflow.example.com',
          appSessionToken: 'old-app-session',
        })
        return {
          appSessionToken: 'rotated-app-session',
          modelAccessToken: refreshedModelToken,
        }
      },
    }
    const service = createClientAuthService({
      required: true,
      authBrokerUrl: 'https://auth.storyflow.example.com',
      neonAuth: { baseUrl: 'https://auth.example.com' },
    }, {
      createAuthBrokerClient: () => broker,
      createNeonAuthService: () => ({
        ...unusedNeonSessionMethods,
        isConfigured: () => true,
        getClientConfig: () => ({ enabled: true }),
        authenticateWithEmailPassword: async () => { throw new Error('not used') },
        verifyToken: async () => { throw new Error('not used') },
        getSessionToken: async () => { throw new Error('identity provider must not run during capability renewal') },
      }),
      initialSession: {
        user: { provider: 'neon', userId: 'user-1' },
        appSessionToken: 'old-app-session',
        modelAccessToken: modelToken(now + 60_000),
      },
      now: () => now,
      sessionStore: {
        save: async (session) => { savedSessions.push(session) },
        clear: async () => {},
      },
      onAuthChange: async (change) => { changes.push(change) },
    })
    const [result, duplicate] = await Promise.all([
      service.ensureModelAccessToken(),
      service.ensureModelAccessToken(),
    ])
    expect(result).toEqual({ token: refreshedModelToken, refreshed: true })
    expect(duplicate).toEqual(result)
    expect(refreshCount).toBe(1)
    expect(savedSessions).toEqual([{
      user: { provider: 'neon', userId: 'user-1' },
      appSessionToken: 'rotated-app-session',
      modelAccessToken: refreshedModelToken,
    }])
    expect(changes).toHaveLength(1)
    service.dispose()
  })

  it('issues a Skills Market token without persisting the capability', async () => {
    const savedSessions: unknown[] = []
    const broker: ClientAuthBrokerClient = {
      ...unusedBrokerMethods,
      issueSkillsMarketToken: async (input) => {
        expect(input).toEqual({
          brokerUrl: 'https://auth.storyflow.example.com',
          appSessionToken: 'app-session-token',
        })
        return { marketPublishToken: 'market-publish-token', expiresInSeconds: 300 }
      },
    }
    const service = createClientAuthService({
      required: true,
      authBrokerUrl: 'https://auth.storyflow.example.com',
    }, {
      createAuthBrokerClient: () => broker,
      initialSession: {
        user: { provider: 'feishu', userId: 'user-1' },
        appSessionToken: 'app-session-token',
      },
      sessionStore: {
        save: async session => { savedSessions.push(session) },
        clear: async () => {},
      },
    })

    expect(await service.issueSkillsMarketAccessToken()).toBe('market-publish-token')
    expect(savedSessions).toEqual([])
  })

  it('does not let a fresh non-force preflight swallow a forced gateway retry', async () => {
    const now = Date.UTC(2026, 6, 27)
    const freshToken = modelToken(now + 24 * 60 * 60 * 1000)
    const rotatedToken = modelToken(now + 24 * 60 * 60 * 1000 + 1_000)
    let refreshCount = 0
    const broker: ClientAuthBrokerClient = {
      ...unusedBrokerMethods,
      refreshModelAccessToken: async () => {
        refreshCount += 1
        return {
          appSessionToken: 'rotated-app-session',
          modelAccessToken: rotatedToken,
        }
      },
    }
    const service = createClientAuthService({
      required: true,
      authBrokerUrl: 'https://auth.storyflow.example.com',
    }, {
      createAuthBrokerClient: () => broker,
      initialSession: {
        user: { provider: 'feishu', userId: 'user-1' },
        appSessionToken: 'old-app-session',
        modelAccessToken: freshToken,
      },
      now: () => now,
    })

    const [normal, forced] = await Promise.all([
      service.ensureModelAccessToken(),
      service.ensureModelAccessToken({ force: true }),
    ])

    expect(normal).toEqual({ token: freshToken, refreshed: false })
    expect(forced).toEqual({ token: rotatedToken, refreshed: true })
    expect(refreshCount).toBe(1)
  })

  it('lets sign-out win over an older in-flight token refresh', async () => {
    let resolveRefresh!: (value: ClientAuthBrokerTokenRefreshResult) => void
    const refreshResponse = new Promise<ClientAuthBrokerTokenRefreshResult>((resolve) => {
      resolveRefresh = resolve
    })
    const savedSessions: unknown[] = []
    const broker: ClientAuthBrokerClient = {
      ...unusedBrokerMethods,
      refreshModelAccessToken: async () => refreshResponse,
    }
    const service = createClientAuthService({
      required: true,
      authBrokerUrl: 'https://auth.storyflow.example.com',
    }, {
      createAuthBrokerClient: () => broker,
      initialSession: {
        user: { provider: 'feishu', userId: 'old-user' },
        appSessionToken: 'old-app-session',
      },
      sessionStore: {
        save: async (session) => { savedSessions.push(session) },
        clear: async () => {},
      },
    })
    const pendingRefresh = service.ensureModelAccessToken()
    await service.signOut()
    resolveRefresh({
      appSessionToken: 'late-app-session',
      modelAccessToken: modelToken(Date.now() + 60 * 60 * 1000),
    })
    await expect(pendingRefresh).rejects.toThrow('session changed')
    expect(savedSessions).toEqual([])
    expect(service.getState().authenticated).toBe(false)
  })

  it('reads Electron client auth config from client env with WebUI Neon fallback, sign-up flag, and a stable Origin', () => {
    const config = createClientAuthConfigFromEnv({
      CRAFT_CLIENT_AUTH_REQUIRED: 'true',
      CRAFT_WEBUI_NEON_AUTH_BASE_URL: 'https://auth.example.com',
      CRAFT_WEBUI_NEON_AUTH_USERNAME_EMAIL_DOMAIN: 'users.craft.invalid',
      CRAFT_WEBUI_NEON_AUTH_SIGN_UP_ENABLED: 'true',
    })

    expect(config).toEqual({
      required: true,
      neonAuthOrigin: 'http://localhost:9100',
      neonAuth: {
        baseUrl: 'https://auth.example.com',
        usernameEmailDomain: 'users.craft.invalid',
        emailSignUpEnabled: true,
      },
    })
  })

  it('prefers the client Neon sign-up flag over the WebUI fallback', () => {
    const config = createClientAuthConfigFromEnv({
      CRAFT_CLIENT_AUTH_REQUIRED: 'true',
      CRAFT_CLIENT_NEON_AUTH_BASE_URL: 'https://auth.example.com',
      CRAFT_CLIENT_NEON_AUTH_SIGN_UP_ENABLED: 'false',
      CRAFT_WEBUI_NEON_AUTH_SIGN_UP_ENABLED: 'true',
    })

    expect(config.neonAuth?.emailSignUpEnabled).toBe(false)
  })

  it('allows overriding the Neon Auth Origin for Electron client sign-in', () => {
    const config = createClientAuthConfigFromEnv({
      CRAFT_CLIENT_AUTH_REQUIRED: 'true',
      CRAFT_CLIENT_NEON_AUTH_BASE_URL: 'https://auth.example.com',
      CRAFT_CLIENT_NEON_AUTH_ORIGIN: 'http://127.0.0.1:3100',
    })

    expect(config.neonAuthOrigin).toBe('http://127.0.0.1:3100')
  })

  it('exchanges Feishu OAuth callbacks through the auth broker instead of a local app secret', async () => {
    const openedUrls: string[] = []
    const exchanges: Array<{
      code: string
      redirectUri: string
      codeVerifier: string
    }> = []
    let callbackState = ''
    let resolveCallback: ((value: { query: Record<string, string> }) => void) | null = null
    const broker: ClientAuthBrokerClient = {
      ...unusedBrokerMethods,
      exchangeFeishuCode: async (input) => {
        exchanges.push({
          code: input.code,
          redirectUri: input.redirectUri,
          codeVerifier: input.codeVerifier,
        })
        expect(input.brokerUrl).toBe('https://auth.storyflow.example.com')
        return {
          user: {
            provider: 'feishu',
            userId: 'ou_broker',
            email: 'broker@example.com',
            name: 'Broker User',
          },
          appSessionToken: 'app-session-token',
          modelAccessToken: 'model-access-token',
        }
      },
    }
    const service = createClientAuthService({
      required: true,
      feishuCallbackPort: 6477,
      feishuBrokerAuth: {
        appId: 'cli_test',
        brokerUrl: 'https://auth.storyflow.example.com',
      },
    }, {
      createAuthBrokerClient: () => broker,
      createCallbackServer: async () => ({
        url: 'http://localhost:6477',
        promise: new Promise((resolve) => {
          resolveCallback = resolve
        }),
        close: () => {},
      }),
      openExternal: async (url) => {
        openedUrls.push(url)
        callbackState = new URL(url).searchParams.get('state') ?? ''
        resolveCallback?.({
          query: {
            code: 'feishu-code',
            state: callbackState,
          },
        })
      },
    })

    const signedIn = await service.signInWithFeishu()

    const openedUrl = new URL(openedUrls[0]!)
    expect(openedUrl.origin + openedUrl.pathname).toBe('https://accounts.feishu.cn/open-apis/authen/v1/authorize')
    expect(openedUrl.searchParams.get('client_id')).toBe('cli_test')
    expect(openedUrl.searchParams.get('redirect_uri')).toBe('http://localhost:6477/callback')
    expect(openedUrl.searchParams.get('code_challenge')).toBeTruthy()
    expect(exchanges).toHaveLength(1)
    expect(exchanges[0]?.code).toBe('feishu-code')
    expect(exchanges[0]?.redirectUri).toBe('http://localhost:6477/callback')
    expect(exchanges[0]?.codeVerifier).toBeTruthy()
    expect(signedIn).toEqual({
      provider: 'feishu',
      userId: 'ou_broker',
      email: 'broker@example.com',
      name: 'Broker User',
    })
    expect(service.getState()).toEqual({
      required: true,
      configured: true,
      authenticated: true,
      emailPasswordEnabled: false,
      emailSignUpEnabled: false,
      feishuLoginEnabled: true,
      user: signedIn,
    })
  })

  it('uses the broker Feishu app id instead of the packaged fallback app id', async () => {
    const openedUrls: string[] = []
    let callbackState = ''
    let resolveCallback: ((value: { query: Record<string, string> }) => void) | null = null
    const broker = {
      ...unusedBrokerMethods,
      getFeishuAuthConfig: async () => ({
        enabled: true,
        appId: 'cli_user_deployment',
      }),
      exchangeFeishuCode: async () => ({
        user: {
          provider: 'feishu' as const,
          userId: 'ou_user',
        },
        appSessionToken: 'app-session-token',
        modelAccessToken: 'model-access-token',
      }),
    }
    const service = createClientAuthService({
      required: true,
      feishuCallbackPort: 6477,
      feishuBrokerAuth: {
        appId: 'cli_packaged_generic',
        brokerUrl: 'https://auth.storyflow.example.com',
      },
    }, {
      createAuthBrokerClient: () => broker,
      createCallbackServer: async () => ({
        url: 'http://localhost:6477',
        promise: new Promise((resolve) => {
          resolveCallback = resolve
        }),
        close: () => {},
      }),
      openExternal: async (url) => {
        openedUrls.push(url)
        callbackState = new URL(url).searchParams.get('state') ?? ''
        resolveCallback?.({
          query: {
            code: 'feishu-code',
            state: callbackState,
          },
        })
      },
    })

    await service.signInWithFeishu()

    const openedUrl = new URL(openedUrls[0]!)
    expect(openedUrl.searchParams.get('client_id')).toBe('cli_user_deployment')
  })

  it('rejects a Feishu broker login without a renewable app session', async () => {
    let callbackState = ''
    let resolveCallback: ((value: { query: Record<string, string> }) => void) | null = null
    const broker: ClientAuthBrokerClient = {
      ...unusedBrokerMethods,
      exchangeFeishuCode: async () => ({
        user: { provider: 'feishu', userId: 'ou_user' },
        modelAccessToken: 'model-access-token',
      }),
    }
    const service = createClientAuthService({
      required: true,
      feishuBrokerAuth: {
        appId: 'cli_test',
        brokerUrl: 'https://auth.storyflow.example.com',
      },
    }, {
      createAuthBrokerClient: () => broker,
      createCallbackServer: async () => ({
        url: 'http://localhost:6477',
        promise: new Promise((resolve) => {
          resolveCallback = resolve
        }),
        close: () => {},
      }),
      openExternal: async (url) => {
        callbackState = new URL(url).searchParams.get('state') ?? ''
        resolveCallback?.({
          query: {
            code: 'feishu-code',
            state: callbackState,
          },
        })
      },
    })

    await expect(service.signInWithFeishu())
      .rejects
      .toThrow('app session token')
    expect(service.getState().authenticated).toBe(false)
  })

  it('times out Feishu sign-in when the browser never returns to the callback URL', async () => {
    let closeCalled = false
    const broker: ClientAuthBrokerClient = {
      ...unusedBrokerMethods,
    }
    const service = createClientAuthService({
      required: true,
      feishuCallbackPort: 6477,
      feishuLoginTimeoutMs: 5,
      feishuBrokerAuth: {
        appId: 'cli_test',
        brokerUrl: 'https://auth.storyflow.example.com',
      },
    }, {
      createAuthBrokerClient: () => broker,
      createCallbackServer: async () => ({
        url: 'http://localhost:6477',
        promise: new Promise(() => {}),
        close: () => {
          closeCalled = true
        },
      }),
      openExternal: async () => {},
    })

    await expect(service.signInWithFeishu())
      .rejects
      .toThrow('Feishu login timed out')
    expect(closeCalled).toBe(true)
    expect(service.getState().authenticated).toBe(false)
  })

  it('cancels Feishu during broker exchange without persisting a session', async () => {
    let callback!: (value: { query: Record<string, string> }) => void
    let started!: () => void
    let release!: () => void
    const exchanging = new Promise<void>(resolve => { started = resolve })
    const response = new Promise<void>(resolve => { release = resolve })
    let saves = 0
    const service = createClientAuthService({
      required: true,
      feishuBrokerAuth: { appId: 'fixture', brokerUrl: 'https://auth.test' },
    }, {
      createAuthBrokerClient: () => ({
        ...unusedBrokerMethods,
        exchangeFeishuCode: async () => {
          started()
          await response
          return {
            user: { provider: 'feishu', userId: 'fixture' },
            appSessionToken: 'fixture-session',
            modelAccessToken: 'fixture-model',
          }
        },
      }),
      createCallbackServer: async () => ({
        url: 'http://localhost:6477',
        promise: new Promise(resolve => { callback = resolve }),
        close() {},
      }),
      openExternal: async url => callback({ query: { state: new URL(url).searchParams.get('state')!, code: 'fixture' } }),
      sessionStore: { save: async () => { saves++ }, clear: async () => {} },
    })

    const pending = service.signInWithFeishu()
    await exchanging
    service.cancelFeishuSignIn()
    release()
    await expect(pending).rejects.toThrow('Feishu login was cancelled')
    expect(saves).toBe(0)
    expect(service.getState().authenticated).toBe(false)
  })

  it('cancels a pending Feishu sign-in attempt', async () => {
    let closeCalled = false
    let markBrowserOpened: (() => void) | null = null
    const browserOpened = new Promise<void>((resolve) => {
      markBrowserOpened = resolve
    })
    const broker: ClientAuthBrokerClient = {
      ...unusedBrokerMethods,
    }
    const service = createClientAuthService({
      required: true,
      feishuCallbackPort: 6477,
      feishuLoginTimeoutMs: 60_000,
      feishuBrokerAuth: {
        appId: 'cli_test',
        brokerUrl: 'https://auth.storyflow.example.com',
      },
    }, {
      createAuthBrokerClient: () => broker,
      createCallbackServer: async () => ({
        url: 'http://localhost:6477',
        promise: new Promise(() => {}),
        close: () => {
          closeCalled = true
        },
      }),
      openExternal: async () => {
        markBrowserOpened?.()
      },
    })

    const pending = service.signInWithFeishu()
    await browserOpened

    service.cancelFeishuSignIn()

    await expect(pending)
      .rejects
      .toThrow('Feishu login was cancelled')
    expect(closeCalled).toBe(true)
    expect(service.getState().authenticated).toBe(false)
  })

})
