import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

let root: string
let previousConfig: string | undefined
const networkFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = networkFetch })
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'storyflow-plan-test-'))
  previousConfig = process.env.CRAFT_CONFIG_DIR
  process.env.CRAFT_CONFIG_DIR = root
  await writeFile(join(root, 'config.json'), JSON.stringify({ workspaces: [], llmConnections: [] }))
})
afterAll(async () => {
  if (previousConfig === undefined) delete process.env.CRAFT_CONFIG_DIR
  else process.env.CRAFT_CONFIG_DIR = previousConfig
  await rm(root, { recursive: true, force: true })
})

test('reconnects the saved ChatGPT account and replaces it only with a verified new registration', async () => {
  // Config paths are read on module load; import only after this test selects its private data directory.
  const { createChatGptPlanService } = await import('../chatgpt-plan')
  const { getLlmConnection, getPiModelsForAuthProvider, migrateLegacyLlmConnectionsConfig } = await import('@craft-agent/shared/config')
  const { CRAFT_LOGO_HTML } = await import('@craft-agent/shared/branding')
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true })
  const jwk = { ...await exportJWK(publicKey), kid: 'test-key' }
  const allowedModel = getPiModelsForAuthProvider('openai')[0]!
  const writer = { subject: 'writer', clientId: 'oaiapp_storyflow_writer', access: 'access-first', refresh: 'refresh-first', expiresIn: 1 }
  const editor = { subject: 'editor', clientId: 'oaiapp_storyflow_editor', access: 'access-second', refresh: 'refresh-second', expiresIn: 3600 }
  let account = writer
  let issuedClient = writer.clientId
  let authorizeClient: string | undefined
  let invalidAudience = false
  const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
  const authorizeUrls: URL[] = []
  const revoked: string[] = []
  let refreshCount = 0
  let refuseConsent = false
  let refuseRefresh = false
  const provider = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const params = init?.body as URLSearchParams | undefined
    if (url.href === 'https://auth.openai.com/.well-known/jwks.json') return Response.json({ keys: [jwk] })
    if (url.href === 'https://auth.openai.com/api/accounts/oauth/token' && params?.get('grant_type') === 'authorization_code') {
      const auth = authorizeUrls.at(-1)!
      expect(params.get('client_id')).toBe(issuedClient)
      expect(params.get('resource')).toBe('https://api.openai.com/v1')
      expect(params.get('redirect_uri')).toBe(auth.searchParams.get('redirect_uri'))
      expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toBe(auth.searchParams.get('code_challenge')!)
      const idToken = await new SignJWT({ email: `${account.subject}@example.test`, nonce: auth.searchParams.get('nonce') })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer(url.origin)
        .setAudience(invalidAudience ? writer.clientId : issuedClient)
        .setSubject(account.subject).setExpirationTime('1h').sign(privateKey)
      return Response.json({
        scope: refuseConsent ? 'openid email' : scope, access_token: account.access,
        refresh_token: account.refresh, expires_in: account.expiresIn, id_token: idToken,
      })
    }
    if (url.href === 'https://auth.openai.com/api/accounts/oauth/token' && params?.get('grant_type') === 'refresh_token') {
      expect(params.get('client_id')).toBe(issuedClient)
      expect(params.get('refresh_token')).toBe('refresh-first')
      refreshCount++
      if (refuseRefresh) return Response.json({ error: 'invalid_grant' }, { status: 400 })
      return Response.json({ scope, access_token: 'access-rotated', refresh_token: 'refresh-rotated', expires_in: 3600 })
    }
    if (url.href === 'https://api.openai.com/v1/models') {
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${account.access}`)
      return Response.json({ models: [
        { slug: 'not-in-storyflow', visibility: 'list' },
        { slug: allowedModel.id.slice(3), display_name: 'Writing model', visibility: 'list' },
      ] })
    }
    if (url.href === 'https://auth.openai.com/api/accounts/oauth/revoke') {
      expect(params!.get('client_id')).toBe(issuedClient)
      revoked.push(params!.get('token')!)
      return new Response(null, { status: 200 })
    }
    throw new Error(`Unexpected provider route ${url.origin}${url.pathname}`)
  }
  globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    return url.origin === 'https://auth.openai.com' ? provider(input, init) : networkFetch(input, init)
  }, { preconnect: networkFetch.preconnect })
  const plan = createChatGptPlanService(async href => {
    const url = new URL(href)
    const previous = authorizeUrls.at(-1)
    authorizeUrls.push(url)
    expect(url.origin).toBe('https://auth.openai.com')
    expect(url.searchParams.get('client_id')).toBe(authorizeClient ?? 'dynamic_agent_client')
    expect(url.searchParams.get('agent_name_hint')).toBe(authorizeClient ? null : 'Storyflow')
    expect(url.searchParams.get('id_token_hint')).toBeNull()
    const hostId = url.searchParams.get('ext_agent_host_id')
    expect(hostId).toMatch(/^urn:uuid:/)
    if (previous) expect(hostId).toBe(previous.searchParams.get('ext_agent_host_id'))
    const callback = new URL(url.searchParams.get('redirect_uri')!)
    expect(callback.hostname).toBe('127.0.0.1')
    callback.search = new URLSearchParams({ state: 'wrong', error: 'access_denied' }).toString()
    const rejected = await fetch(callback)
    expect(rejected.status).toBe(400)
    expect(await rejected.text()).toContain(CRAFT_LOGO_HTML)
    callback.search = new URLSearchParams({
      state: url.searchParams.get('state')!, code: 'auth-code', client_id: authorizeClient ? 'other-client' : 'dynamic_agent_client',
    }).toString()
    expect((await fetch(callback)).status).toBe(400)
    if (authorizeClient) callback.searchParams.delete('client_id')
    else callback.searchParams.set('client_id', issuedClient)
    const accepted = await fetch(callback)
    expect(accepted.status).toBe(200)
    const callbackPage = await accepted.text()
    expect(callbackPage).toContain(CRAFT_LOGO_HTML)
    expect(callbackPage).toContain('Authorization successful')
  }, provider)
  await plan.connect(() => true)
  expect(await plan.status()).toEqual({ connected: true, canReconnect: true, account: 'writer@example.test' })
  migrateLegacyLlmConnectionsConfig()
  const connection = getLlmConnection('chatgpt-plan')
  expect(connection?.piAuthProvider).toBe('openai')
  expect(connection?.models).toEqual([expect.objectContaining({ id: allowedModel.id, name: 'Writing model' })])
  expect(await Promise.all([plan.getAccessToken(), plan.getAccessToken()])).toEqual(['access-rotated', 'access-rotated'])
  expect(refreshCount).toBe(1)
  let stopped = false
  expect(await plan.disconnect(async () => { stopped = true })).toBe(true)
  expect(stopped).toBe(true)
  expect(revoked).toEqual(['refresh-rotated'])
  const savedWriter = { connected: false, canReconnect: true, account: 'writer@example.test' }
  expect(await plan.status()).toEqual(savedWriter)
  await expect(plan.getAccessToken()).rejects.toThrow('Reconnect ChatGPT')
  authorizeClient = writer.clientId
  refuseConsent = true
  await expect(plan.connect(() => true)).rejects.toThrow('chatgpt.tokens.use.direct')
  expect((await plan.status()).connected).toBe(false)
  refuseConsent = false
  refuseRefresh = true
  await plan.connect(() => true)
  await expect(plan.getAccessToken()).rejects.toThrow('authorization expired or was revoked')
  expect(await plan.status()).toMatchObject({ connected: false })

  account = editor
  await expect(plan.connect(() => true)).rejects.toThrow('does not match this connection')
  expect(await plan.status()).toEqual(savedWriter)

  authorizeClient = undefined
  issuedClient = editor.clientId
  invalidAudience = true
  await expect(plan.connect(() => true, true)).rejects.toThrow('identity could not be verified')
  expect(await plan.status()).toEqual(savedWriter)
  await expect(plan.getAccessToken()).rejects.toThrow('Reconnect ChatGPT')

  invalidAudience = false
  account = writer
  await expect(plan.connect(() => true, true)).rejects.toThrow('Choose a different ChatGPT account')
  expect(await plan.status()).toEqual(savedWriter)

  account = editor
  await plan.connect(() => true, true)
  const connectedEditor = { connected: true, canReconnect: true, account: 'editor@example.test' }
  expect(await plan.status()).toEqual(connectedEditor)
  await expect(plan.connect(() => true, true)).rejects.toThrow('Disconnect ChatGPT before connecting again')
  expect(await plan.getAccessToken()).toBe('access-second')
  expect(await plan.disconnect(async () => {})).toBe(true)
  expect(revoked).toEqual(['refresh-rotated', 'refresh-second'])

  authorizeClient = editor.clientId
  await plan.connect(() => true)
  expect(await plan.status()).toEqual(connectedEditor)
  expect(await plan.disconnect(async () => {})).toBe(true)
})

test('cancels a pending browser authorization and surfaces a browser launch failure on retry', async () => {
  // Import after beforeAll selects the isolated credential/config directory.
  const { createChatGptPlanService } = await import('../chatgpt-plan')
  const opened = Promise.withResolvers<URL>()
  let browserFailed = false
  const plan = createChatGptPlanService(async href => {
    if (browserFailed) throw new Error('Unavailable browser')
    opened.resolve(new URL(href))
  })
  const outcome = plan.connect(() => true).then(() => undefined, (error: Error) => error)
  const authorization = await opened.promise
  plan.cancel()
  expect((await outcome)?.message).toBe('ChatGPT sign-in cancelled.')
  await expect(fetch(authorization.searchParams.get('redirect_uri')!, { signal: AbortSignal.timeout(1000) }))
    .rejects.toThrow()
  browserFailed = true
  await expect(plan.connect(() => true)).rejects.toThrow('Could not open the browser')
})
