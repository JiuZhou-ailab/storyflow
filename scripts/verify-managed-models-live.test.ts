import { expect, test } from 'bun:test'
import {
  MANAGED_MODEL_CATALOG,
  MANAGED_MODEL_CATALOG_VERSION,
  managedModelsForCatalogVersion,
  type ManagedModelDefinition,
} from '../packages/shared/src/config/managed-model-catalog'
import { verifyManagedModelsLive } from './verify-managed-models-live'
import { protocolCompletion } from '../packages/pi-agent-server/src/managed-fallback.fixture'

/** A relay that thinks regardless of `thinking: {type: "disabled"}`. */
function reasoningThenText(model: string): Response {
  const chunk = (delta: object, finish_reason: string | null) => ({
    id: 'thinking', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason }],
  })
  return new Response([chunk({ role: 'assistant', reasoning_content: 'Thinking.' }, null), chunk({ content: 'OK' }, null), chunk({}, 'stop')]
    .map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
}

/** Generic `low` canary, then `off`, then each advertised level (Pi's clamp order). */
const DEEPSEEK_CALLS: Record<string, Array<{ thinking: string; effort?: string }>> = {
  'DeepSeek V4 Pro': [
    { thinking: 'enabled', effort: 'high' }, { thinking: 'disabled' },
    { thinking: 'enabled', effort: 'high' }, { thinking: 'enabled', effort: 'max' },
  ],
  'DeepSeek V4.1 Flash': [
    { thinking: 'enabled', effort: 'low' }, { thinking: 'disabled' },
    { thinking: 'enabled', effort: 'low' }, { thinking: 'enabled', effort: 'high' }, { thinking: 'enabled', effort: 'max' },
  ],
}

/** Gemini spending its whole output budget on thoughts: HTTP 200, usage, and no answer (#701). */
function geminiThinkingOnlyStream(finishReason: string): Response {
  const chunk = {
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'private-thought', thought: true }] }, finishReason }],
    usageMetadata: { promptTokenCount: 5, thoughtsTokenCount: 61, totalTokenCount: 66 },
  }
  return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}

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
  let staleLatestCatalog = false
  let extraV2Model = false
  let failedModel: string | undefined
  let emptyOpusAttempts = 0
  let emptyGeminiReason: string | undefined
  let relayIgnoresDisabledThinking = false
  let rejectedEffort: string | undefined
  const serialize = (model: ManagedModelDefinition) => ({
    id: model.id, name: model.name, short_name: model.shortName, description: model.description,
    provider: model.provider, context_window: model.contextWindow, supports_thinking: model.supportsThinking,
    supports_images: model.supportsImages, thinking_level_map: model.thinkingLevelMap,
    ...(model.thinkingFormat ? { thinking_format: model.thinkingFormat } : {}),
    fallback_capabilities: model.fallbackCapabilities, api: model.api,
  })
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/v1/models') {
      expect(request.headers.get('authorization')).toBe('Bearer local-catalog')
      const version = request.headers.get('x-storyflow-model-catalog-version')
      catalogVersions.push(version)
      const catalogVersion = Number(version ?? 1)
      const data = managedModelsForCatalogVersion(MANAGED_MODEL_CATALOG, catalogVersion).map(serialize)
      const gemini = serialize(MANAGED_MODEL_CATALOG.find(model => model.id === 'gemini-4-argon')!)
      if (version === MANAGED_MODEL_CATALOG_VERSION && staleLatestCatalog) data.push({ ...gemini, id: 'gemini-3.7-flash' })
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
    if (id === failedModel) return new Response('rejected key local-canary', { status: 503 })
    if (id === 'gemini-3.8-flash' && emptyGeminiReason) return geminiThinkingOnlyStream(emptyGeminiReason)
    if (model.thinkingFormat && rejectedEffort && body.reasoning_effort === rejectedEffort) return new Response(null, { status: 400 })
    if (model.thinkingFormat && relayIgnoresDisabledThinking) return reasoningThenText(id)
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
    expect(catalogVersions).toEqual(['4', null, '2', '3'])
    expect(calls.map(call => call.id)).toEqual(MANAGED_MODEL_CATALOG.flatMap(model =>
      Array.from({ length: DEEPSEEK_CALLS[model.name]?.length ?? 1 }, () => model.id)))
    for (const model of MANAGED_MODEL_CATALOG.filter(model => model.thinkingFormat)) {
      expect(calls.filter(call => call.id === model.id).map(({ body }) => ({
        thinking: body.thinking?.type, ...(body.reasoning_effort ? { effort: body.reasoning_effort } : {}),
      }))).toEqual(DEEPSEEK_CALLS[model.name]!)
    }
    expect(calls.find(call => call.id === 'gpt-6.1-sol')?.path).toBe('/v1/responses')
    expect(calls.find(call => call.id === 'gpt-6.3-astra')?.path).toBe('/v1/responses')
    expect(calls.find(call => call.id === opus)?.path).toBe('/v1/messages')
    const argonCall = calls.find(call => call.id === 'gemini-4-argon')
    expect(argonCall?.path).toContain('gemini-4-argon:')
    expect(argonCall?.body.generationConfig.maxOutputTokens).toBe(4096)
    expect(calls.find(call => call.id === 'gemini-4-hydrogen')?.path).toContain('gemini-4-hydrogen:')
    // The only live Gemini positive path: the header is asserted above, the budget leaves room to think.
    const geminiCalls = calls.filter(call => call.id === 'gemini-3.8-flash')
    expect(geminiCalls).toHaveLength(1)
    expect(geminiCalls[0]!.path).toBe('/v1beta/models/gemini-3.8-flash:streamGenerateContent')
    expect(geminiCalls[0]!.body.generationConfig.maxOutputTokens).toBe(4096)

    const failure = () => verify().then(() => { throw new Error('expected the canary to fail') }, (error: Error) => error.message)
    calls.length = 0
    emptyGeminiReason = 'MAX_TOKENS'
    expect(await failure()).toBe('Model canary gemini-3.8-flash (google-generative-ai) did not generate text '
      + '(length; finishReason: MAX_TOKENS, tokens: input 5, output 61, thinking 61, total 66)')
    expect(calls.filter(call => call.id === 'gemini-3.8-flash')).toHaveLength(1)
    emptyGeminiReason = 'STOP'
    expect(await failure()).toContain('(stop; finishReason: STOP, tokens: input 5, output 61, thinking 61, total 66)')
    emptyGeminiReason = 'leaked key-123'
    expect(await failure()).toContain('(error; finishReason: unknown, ')
    emptyGeminiReason = undefined
    failedModel = 'gemini-3.8-flash'
    expect(await failure()).toBe('Model canary gemini-3.8-flash (google-generative-ai) did not generate text '
      + '(error; finishReason: none, tokens: input 0, output 0, thinking n/a, total 0)')
    failedModel = undefined

    calls.length = 0
    emptyOpusAttempts = 1
    await verify()
    const opusCalls = calls.filter(call => call.id === opus)
    expect(opusCalls).toHaveLength(2)
    expect(opusCalls[1]).toEqual(opusCalls[0])

    calls.length = 0
    emptyOpusAttempts = 3
    await expect(verify()).rejects.toThrow(`Model canary ${opus} (anthropic-messages) did not generate text (stop; finishReason: end_turn, `)
    expect(calls.filter(call => call.id === opus)).toHaveLength(2)

    calls.length = 0
    failedModel = opus
    await expect(verify()).rejects.toThrow(`Model canary ${opus} (anthropic-messages) did not generate text (error; finishReason: none, `)
    expect(calls.filter(call => call.id === opus)).toHaveLength(1)

    failedModel = 'gpt-6.1-sol'
    await expect(verify()).rejects.toThrow('Model canary gpt-6.1-sol (openai-responses) did not generate text (error; finishReason: none, ')
    failedModel = undefined

    relayIgnoresDisabledThinking = true
    await expect(verify()).rejects.toThrow('Model canary deepseek-v4-pro (openai-completions) kept thinking with thinkingLevel off')
    relayIgnoresDisabledThinking = false
    rejectedEffort = 'max'
    await expect(verify()).rejects.toThrow('Model canary deepseek-v4-pro (openai-completions) did not generate text with thinkingLevel max (error; finishReason: none, ')
    rejectedEffort = undefined
    failedModel = 'gpt-6.1-sol'
    // The same broken model must not be contacted during release.
    calls.length = 0
    catalogVersions.length = 0
    await verify(false)
    expect(calls).toHaveLength(0)
    expect(catalogVersions).toEqual(['4', null, '2', '3'])
    extraV2Model = true
    await expect(verify(false)).rejects.toThrow('v2 desktop catalog changed unexpectedly')
    await expect(verify())
      .rejects.toThrow('v2 desktop catalog changed unexpectedly')
    staleLatestCatalog = true
    calls.length = 0
    await expect(verify())
      .rejects.toThrow('Retired model exposed: gemini-3.7-flash')
    expect(calls).toHaveLength(0)
  } finally { server.stop(true) }
}, 30_000)
