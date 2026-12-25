import { expect, test } from 'bun:test'
import { MANAGED_MODEL_CATALOG } from '../packages/shared/src/config/managed-model-catalog'
import { verifyManagedModelsLive } from './verify-managed-models-live'
import { protocolCompletion } from '../packages/pi-agent-server/src/managed-fallback.fixture'

function opusThinkingOnlyStream(model: string): Response {
  const events = [
    { type: 'message_start', message: { id: 'thinking-only', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'fixture-signature' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } },
    { type: 'message_stop' },
  ]
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

test('deployment gate calls every catalog model using the desktop native protocol and metadata', async () => {
  const opus = 'claude-opus-5-5'
  const calls: Array<{ id: string; path: string; body: any }> = []
  const catalogVersions: Array<string | null> = []
  let staleV3Catalog = false
  let extraV2Model = false
  let failedModel: string | undefined
  let emptyOpusAttempts = 0
  const catalog = MANAGED_MODEL_CATALOG.map(model => ({
    id: model.id, name: model.name, short_name: model.shortName, description: model.description,
    provider: model.provider, context_window: model.contextWindow, supports_thinking: model.supportsThinking,
    supports_images: model.supportsImages, thinking_level_map: model.thinkingLevelMap,
    fallback_capabilities: model.fallbackCapabilities, api: model.api,
  }))
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/v1/models') {
      expect(request.headers.get('authorization')).toBe('Bearer local-catalog')
      const version = request.headers.get('x-storyflow-model-catalog-version')
      catalogVersions.push(version)
      const catalogVersion = Number(version ?? 1)
      const data = catalog.filter((_, index) =>
        (MANAGED_MODEL_CATALOG[index]?.minimumCatalogVersion ?? 1) <= catalogVersion)
      const gemini = catalog.find(model => model.id === 'gemini-4-argon')!
      if (version === '3' && staleV3Catalog) data.push({ ...gemini, id: 'gemini-3.7-flash' })
      if (version === '2' && extraV2Model) data.push({ ...gemini, id: 'gemini-3.6-pro-preview' })
      return Response.json({ data })
    }
    const body = await request.json() as any
    const id = body.model ?? /\/models\/([^:]+):/.exec(path)?.[1]
    const model = MANAGED_MODEL_CATALOG.find(model => model.id === id)!
    expect(model).toBeDefined()
    calls.push({ id, path, body })
    if (model.api === 'google-generative-ai') {
      expect(request.headers.get('x-goog-api-key')).toBe('local-canary')
      expect(body.generationConfig.thinkingConfig.thinkingLevel).toBe('LOW')
      expect(body.generationConfig.thinkingConfig.thinkingBudget).toBeUndefined()
    } else if (model.api === 'anthropic-messages') {
      expect(request.headers.get('x-api-key')).toBe('local-canary')
      if (id === opus) expect(body.thinking.type).toBe('adaptive')
    } else expect(request.headers.get('authorization')).toBe('Bearer local-canary')
    if (id === failedModel) return new Response(null, { status: 503 })
    if (id === opus && emptyOpusAttempts > 0) {
      emptyOpusAttempts--
      return opusThinkingOnlyStream(id)
    }
    return protocolCompletion(model.api, id)
  } })
  const verify = (verifyGeneration = true) => verifyManagedModelsLive(
    { catalogToken: 'local-catalog', generationToken: 'local-canary', verifyGeneration }, fetch, `http://127.0.0.1:${server.port}`,
  )
  try {
    await verify()
    expect(catalogVersions).toEqual(['3', null, '2'])
    expect(calls.map(call => call.id)).toEqual(MANAGED_MODEL_CATALOG.map(model => model.id))
    expect(calls.find(call => call.id === 'gpt-6.1-sol')?.path).toBe('/v1/responses')
    expect(calls.find(call => call.id === 'gpt-6.3-astra')?.path).toBe('/v1/responses')
    expect(calls.find(call => call.id === opus)?.path).toBe('/v1/messages')
    const argonCall = calls.find(call => call.id === 'gemini-4-argon')
    expect(argonCall?.path).toContain('gemini-4-argon:')
    expect(argonCall?.body.generationConfig.maxOutputTokens).toBe(4096)
    expect(calls.find(call => call.id === 'gemini-4-hydrogen')?.path).toContain('gemini-4-hydrogen:')
    calls.length = 0
    emptyOpusAttempts = 1
    await verify()
    const opusCalls = calls.filter(call => call.id === opus)
    expect(opusCalls).toHaveLength(2)
    expect(opusCalls[1]).toEqual(opusCalls[0])

    calls.length = 0
    emptyOpusAttempts = 3
    await expect(verify()).rejects.toThrow(`Model canary ${opus} (anthropic-messages) did not generate text (stop)`)
    expect(calls.filter(call => call.id === opus)).toHaveLength(2)

    calls.length = 0
    failedModel = opus
    await expect(verify()).rejects.toThrow(`Model canary ${opus} (anthropic-messages) did not generate text (error)`)
    expect(calls.filter(call => call.id === opus)).toHaveLength(1)

    failedModel = 'gpt-6.1-sol'
    await expect(verify()).rejects.toThrow('Model canary gpt-6.1-sol (openai-responses) did not generate text (error)')
    // The same broken model must not be contacted during release.
    calls.length = 0
    catalogVersions.length = 0
    await verify(false)
    expect(calls).toHaveLength(0)
    expect(catalogVersions).toEqual(['3', null, '2'])
    extraV2Model = true
    await expect(verify(false)).rejects.toThrow('v2 desktop catalog changed unexpectedly')
    await expect(verify())
      .rejects.toThrow('v2 desktop catalog changed unexpectedly')
    staleV3Catalog = true
    calls.length = 0
    await expect(verify())
      .rejects.toThrow('Retired model exposed: gemini-3.7-flash')
    expect(calls).toHaveLength(0)
  } finally { server.stop(true) }
}, 30_000)
