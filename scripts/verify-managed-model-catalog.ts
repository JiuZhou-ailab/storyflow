// input: Authenticated catalog from a full-access deployment canary (never an end-user fallback)
// output: A release gate rejecting missing models and incompatible protocol metadata
// pos: Shared check for deployed gateway/client catalog compatibility
import { isDeepStrictEqual } from 'node:util'
import { SignJWT } from 'jose'
import { RELEASE_MODEL_CANARY_AUDIENCE, RELEASE_MODEL_CANARY_HEADER, releaseModelCanaryTokenHash } from '../packages/shared/src/auth/release-model-canary'
import { MANAGED_MODEL_CATALOG, type ManagedModelDefinition } from '../packages/shared/src/config/managed-model-catalog'
import { MODEL_THINKING_FORMATS } from '../packages/shared/src/config/models'

const THINKING_LEVEL_KEYS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const MODEL_APIS = new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'])
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

// Mirror parseManagedModelDefinition in server-core/model-fetchers/index.ts.
// The desktop parses ALL entries before protocol filtering; one bad extra model
// also invalidates the response and leaves users on their stale cached catalog.
function validateDesktopModel(entry: unknown): asserts entry is Record<string, unknown> & { id: string } {
  if (!isRecord(entry)
    || !isNonEmptyString(entry.id) || !isNonEmptyString(entry.name) || !isNonEmptyString(entry.short_name)
    || typeof entry.description !== 'string'
    || (entry.provider !== 'pi' && entry.provider !== 'anthropic')
    || typeof entry.context_window !== 'number' || !Number.isSafeInteger(entry.context_window) || entry.context_window <= 0
    || typeof entry.supports_thinking !== 'boolean' || typeof entry.supports_images !== 'boolean'
    || !MODEL_APIS.has(entry.api as string)) {
    throw new Error('Invalid managed model catalog entry')
  }
  const thinking = entry.thinking_level_map
  if (thinking !== undefined && (!isRecord(thinking)
    || Object.entries(thinking).some(([key, value]) =>
      !THINKING_LEVEL_KEYS.has(key) || (typeof value !== 'string' && value !== null)))) {
    throw new Error(`Invalid thinking level map: ${entry.id}`)
  }
  if (entry.thinking_format !== undefined && !(MODEL_THINKING_FORMATS as readonly unknown[]).includes(entry.thinking_format)) {
    throw new Error(`Invalid thinking format: ${entry.id}`)
  }
  const fallback = entry.fallback_capabilities
  if (fallback !== undefined && (!isRecord(fallback)
    || typeof fallback.maxOutputTokens !== 'number' || !Number.isSafeInteger(fallback.maxOutputTokens)
    || fallback.maxOutputTokens <= 0 || typeof fallback.tools !== 'boolean' || fallback.structuredOutput !== 'prompt')) {
    throw new Error(`Invalid fallback capabilities: ${entry.id}`)
  }
}

export function verifyManagedModelCatalog(body: unknown, expectedModels: readonly ManagedModelDefinition[] = MANAGED_MODEL_CATALOG): void {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { data?: unknown }).data)) {
    throw new Error('Invalid managed model catalog')
  }
  const entries = (body as { data: unknown[] }).data
  const byId = new Map<string, Record<string, unknown>>()
  for (const entry of entries) {
    validateDesktopModel(entry)
    const model = entry
    if (byId.has(model.id)) throw new Error(`Duplicate managed model: ${model.id}`)
    byId.set(model.id, model)
  }
  const failures: string[] = []
  for (const expected of expectedModels) {
    const actual = byId.get(expected.id)
    if (!actual) {
      failures.push(`Missing managed release model: ${expected.id}`)
      continue
    }
    // These fields are required by the desktop's authenticated catalog parser.
    // Check protocol ownership too: presence alone does not prove discoverability.
    if (actual.api !== expected.api || actual.provider !== expected.provider
      || typeof actual.name !== 'string' || actual.short_name !== expected.shortName
      || typeof actual.description !== 'string'
      || !Number.isSafeInteger(actual.context_window) || Number(actual.context_window) <= 0
      || actual.supports_thinking !== expected.supportsThinking || actual.supports_images !== expected.supportsImages
      || (expected.thinkingLevelMap !== undefined && !isDeepStrictEqual(actual.thinking_level_map, expected.thinkingLevelMap))
      || actual.thinking_format !== expected.thinkingFormat
      || (expected.fallbackCapabilities !== undefined && !isDeepStrictEqual(actual.fallback_capabilities, expected.fallbackCapabilities))) {
      failures.push(`Incompatible managed release model: ${expected.id}`)
    }
  }
  if (failures.length) throw new Error(failures.join('\n'))
}

if (import.meta.main) {
  const { dirname, join } = await import('node:path')
  const catalogPath = process.env.MODEL_CATALOG_RESPONSE_PATH
  const tokenPath = process.env.MODEL_ACCESS_TOKEN_RESPONSE_PATH ?? (catalogPath && join(dirname(catalogPath), 'token-response.json'))
  if (!tokenPath) throw new Error('MODEL_ACCESS_TOKEN_RESPONSE_PATH is required')
  const { appSessionToken, modelAccessToken } = await Bun.file(tokenPath).json()
  if (typeof appSessionToken !== 'string' || !appSessionToken) throw new Error('Missing canary app session')
  if (typeof modelAccessToken !== 'string' || !modelAccessToken) throw new Error('Missing model catalog capability')
  const secret = process.env.STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET?.trim()
  if (!secret) throw new Error('STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET is required')
  const proof = await new SignJWT({ gemini_token_hash: await releaseModelCanaryTokenHash(modelAccessToken) })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience(RELEASE_MODEL_CANARY_AUDIENCE)
    .setSubject(await releaseModelCanaryTokenHash(appSessionToken))
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(new TextEncoder().encode(secret))
  const response = await fetch('https://storyflow-auth.zjding.com/api/client-auth/token', {
    method: 'POST',
    headers: { Authorization: `Bearer ${appSessionToken}`, [RELEASE_MODEL_CANARY_HEADER]: proof },
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`Broker release model canary token exchange failed (HTTP ${response.status})`)
  const { modelCanaryAccessToken } = await response.json() as { modelCanaryAccessToken?: string }
  if (typeof modelCanaryAccessToken !== 'string' || !modelCanaryAccessToken) {
    throw new Error('Missing release model canary capability. Deploy the updated managed auth services before verification.')
  }
  // TEMPORARY (#701): sample the fixed non-streaming Gemini probe at two budgets. Removed before review.
  // Prints finish reasons and token counts only; never the body, text or credentials.
  for (const [maxOutputTokens, samples] of [[64, 15], [4096, 5]] as const) {
    for (let sample = 1; sample <= samples; sample++) {
      const probe = await fetch('https://storyflow-model.zjding.com/v1beta/models/gemini-3.8-flash:generateContent', {
        method: 'POST',
        headers: { 'x-goog-api-key': modelCanaryAccessToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }],
          generationConfig: { maxOutputTokens, thinkingConfig: { thinkingLevel: 'low' } },
        }),
        signal: AbortSignal.timeout(60_000),
      }).catch(() => undefined)
      const body = probe?.ok ? await probe.json().catch(() => undefined) as any : undefined
      const candidate = body?.candidates?.[0]
      const reason = /^[A-Z_]{1,40}$/.test(candidate?.finishReason ?? '') ? candidate.finishReason : 'unknown'
      const count = (key: string) => Number.isSafeInteger(body?.usageMetadata?.[key]) ? body.usageMetadata[key] : 'n/a'
      const text = Boolean(candidate?.content?.parts?.some((part: any) => typeof part?.text === 'string' && !part.thought && part.text.trim()))
      console.log(`[#701 probe] budget=${maxOutputTokens} #${sample} http=${probe?.status ?? 'network'} finishReason=${reason} text=${text}`
        + ` thoughts=${count('thoughtsTokenCount')} candidates=${count('candidatesTokenCount')} prompt=${count('promptTokenCount')} total=${count('totalTokenCount')}`)
    }
  }
  const { verifyManagedModelsLive } = await import('./verify-managed-models-live')
  await verifyManagedModelsLive({
    catalogToken: modelAccessToken,
    generationToken: modelCanaryAccessToken,
    verifyGeneration: process.env.VERIFY_MODEL_GENERATION !== 'false',
  })
}
