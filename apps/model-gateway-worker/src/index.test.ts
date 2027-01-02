// input: Cloudflare Worker requests, signed model access JWTs, and upstream fetch stubs
// output: Regression coverage for NewAPI proxy authorization and credential isolation
// pos: Guards the edge boundary that keeps the NewAPI service key off desktop clients

import { describe, expect, it, spyOn } from 'bun:test'
import { build } from 'esbuild'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { observeModelStream } from './model-stream'
import { handleRequest, handleScheduled, type Env, type ExecutionContextLike } from './index'
import type { BillingAuthority, WalletErrorCode } from '../../../packages/shared/src/billing'
import { MANAGED_MODEL_CATALOG, MANAGED_MODEL_CATALOG_VERSION } from '@craft-agent/shared/config/managed-model-catalog'

const CURRENT_MODEL_KEY_ID = 'model-access-2026-07'
const CURRENT_MODEL_SECRET = 'broker-signing-secret'
const PREVIOUS_MODEL_KEY_ID = 'model-access-2026-06'
const PREVIOUS_MODEL_SECRET = 'previous-broker-signing-secret'
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

async function signTestJwt(
  secret: string,
  payload: Record<string, unknown> = {},
  kid: string | null = CURRENT_MODEL_KEY_ID,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const header = { alg: 'HS256', typ: 'JWT', ...(kid ? { kid } : {}) }
  const body = {
    iss: 'storyflow-auth-broker',
    aud: 'storyflow-model-gateway',
    sub: 'neon:neon_user_123',
    scopes: ['model:chat'],
    model_tier: 'standard',
    exp: now + 60,
    iat: now,
    ...payload,
  }
  const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(body)}`
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(signingInput),
  )
  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signature))}`
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(value)))
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

const billingAuthority: BillingAuthority = {
  async ready() { return true },
  async admit() { return { id: 'billing-1' } },
  async recordUsage() {},
  async recordUnchargedUsage() {},
  async pendingUsage() { return [] },
  async settleUsage() { return true },
  async deferUsage() {},
}

function makeEnv() {
  return {
    STORYFLOW_ACCESS_ENFORCEMENT: 'legacy',
    STORYFLOW_GATEWAY_JWT_CURRENT_KEY_ID: CURRENT_MODEL_KEY_ID,
    STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: CURRENT_MODEL_SECRET,
    STORYFLOW_GATEWAY_JWT_PREVIOUS_KEY_ID: PREVIOUS_MODEL_KEY_ID,
    STORYFLOW_GATEWAY_JWT_PREVIOUS_SECRET: PREVIOUS_MODEL_SECRET,
    STORYFLOW_GATEWAY_JWT_AUDIENCE: 'storyflow-model-gateway',
    NEWAPI_API_KEY: 'server-only-newapi-key',
    NEWAPI_UPSTREAM_BASE_URL: 'https://jzapi.duanju.com',
    CATALOG_ORIGIN_URL: 'https://storyflow-catalog-origin.zjding.com',
    CATALOG_ORIGIN_TOKEN: 'server-only-catalog-token',
    BILLING_AUTHORITY: billingAuthority,
  }
}

function billingEnv(overrides: Partial<BillingAuthority> = {}): Env {
  return {
    ...makeEnv(),
    STORYFLOW_ACCESS_ENFORCEMENT: 'required',
    ACCESS_AUTHORITY: {
      async authorize(identity) {
        return identity.sid === 'readiness' ? { reason: 'session_revoked' }
          : { policy: { models: null, scopes: ['catalog:read', 'model:chat', 'model:video'] } }
      },
    },
    BILLING_AUTHORITY: { ...billingAuthority, ...overrides },
  }
}

function modelPost(token: string, model = 'gpt-5.6-sol', userAgent: string | null = null): Request {
  return new Request('https://model.storyflow.example.com/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, ...(userAgent === null ? {} : { 'user-agent': userAgent }) },
    body: JSON.stringify({ model, input: [] }),
  })
}

describe('model stream diagnostics', () => {
  const modelCallId = crypto.randomUUID()
  const headers = { 'content-type': 'text/event-stream', 'x-oneapi-request-id': 'req-399' }
  const samples = [
    {
      api: 'anthropic-messages', path: '/v1/messages', model: 'claude-opus-5-5', stop: 'end_turn',
      start: [
        { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0,
          cache_read_input_tokens: 4, cache_creation_input_tokens: 3 } } },
        { type: 'content_block_start', content_block: { type: 'thinking', thinking: 'pri' } },
        { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'vate' } },
        { type: 'content_block_delta', delta: { type: 'signature_delta', signature: 'private' } },
        { type: 'content_block_start', content_block: { type: 'tool_use', id: 'private', name: 'private', input: {} } },
        { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: 'private' } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'private字' } },
      ],
      end: [{ type: 'message_delta', delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 2, output_tokens_details: { thinking_tokens: 1 } } }, { type: 'message_stop' }],
      cacheWrite: 3,
    },
    {
      api: 'openai-responses', path: '/v1/responses', model: 'gpt-5.5', stop: 'completed',
      start: [{ type: 'response.output_item.added', item: { type: 'reasoning' } },
        { type: 'response.reasoning_summary_text.delta', delta: 'pri' },
        { type: 'response.reasoning_text.delta', delta: 'vate' },
        { type: 'response.reasoning_summary_text.done', text: 'private' },
        { type: 'response.output_item.added', item: { type: 'function_call', name: 'private' } },
        { type: 'response.function_call_arguments.delta', delta: 'private' },
        { type: 'response.output_item.done', item: { type: 'function_call', name: 'private', arguments: 'private' } },
        { type: 'response.output_text.delta', delta: 'private字' }],
      end: [{ type: 'response.output_text.done', text: 'private字' },
        { type: 'response.completed', response: {
          output: [{ type: 'reasoning', summary: [{ text: 'private' }] }, { type: 'function_call', arguments: 'private' }],
          usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 4, cache_write_tokens: 3 },
            output_tokens: 2, output_tokens_details: { reasoning_tokens: 1 } },
        } }],
      cacheWrite: 3,
    },
    {
      api: 'openai-completions', path: '/v1/chat/completions', model: 'deepseek-v4-pro', stop: 'stop',
      start: [{ choices: [{ delta: { content: '', reasoning_content: 'private', reasoning: 'private' } }] },
        { choices: [{ delta: { tool_calls: ['private', { index: 0, id: 'private', function: { name: 'private', arguments: '' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'private' } }] } }] },
        { choices: [{ delta: { content: 'private字', reasoning_content: null } }] }],
      end: [{ choices: [{ delta: {}, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 3 },
          completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 1 } } }, '[DONE]'],
      cacheWrite: 3,
    },
    {
      api: 'google-generative-ai', path: '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
      model: 'gemini-3.8-flash', stop: 'STOP',
      start: [{ candidates: [{ content: { parts: [
        { text: 'private', thought: true }, { functionCall: { args: 'private' } }, { text: 'private字' },
      ] } }] }],
      end: [{ candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2,
        thoughtsTokenCount: 1, cachedContentTokenCount: 4 } }],
    },
  ]

  function sse(events: unknown[]) {
    return new TextEncoder().encode(events.map(event =>
      'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n').join(''))
  }

  for (const { api, path, model, start, end, stop, cacheWrite } of samples) {
    it.each(['completed', 'upstream_interrupted', 'client_disconnected', 'abort', 'truncated'])(
      api + ' emits one sanitized stream_end on %s', async outcome => {
        const token = await signTestJwt(CURRENT_MODEL_SECRET)
        const abort = new AbortController()
        const request = new Request('https://model.storyflow.example.com' + path, {
          signal: abort.signal,
          method: 'POST', headers: { authorization: 'Bearer ' + token, 'x-storyflow-model-call-id': modelCallId },
          body: JSON.stringify({ model, stream: true, prompt: 'private' }),
        })
        let source!: ReadableStreamDefaultController<Uint8Array>
        let cancelled = false
        const upstream = new Response(new ReadableStream<Uint8Array>({
          start(controller) { source = controller },
          cancel() { cancelled = true },
        }), { headers })
        const log = spyOn(console, 'log').mockImplementation(() => {})
        try {
          const response = await handleRequest(request, makeEnv(), async () => upstream)
          const reader = response.body!.getReader()
          const first = sse(start)
          source.enqueue(first)
          expect((await reader.read()).value).toEqual(first)
          const context = { api, model, model_call_id: modelCallId, upstream_request_id: 'req-399' }
          expect(log.mock.calls).toHaveLength(1)
          expect(log.mock.calls[0]?.[0]).toMatchObject({ ...context, phase: 'headers' })
          if (outcome === 'client_disconnected' || outcome === 'abort') {
            if (outcome === 'abort') {
              abort.abort('private')
              expect(log.mock.calls).toHaveLength(2)
            }
            await reader.cancel('private')
            expect(cancelled).toBe(true)
          } else if (outcome === 'upstream_interrupted') {
            source.error(new Error('private'))
            await expect(reader.read()).rejects.toThrow('private')
          } else {
            if (outcome === 'completed') {
              const last = sse(end)
              source.enqueue(last)
              expect((await reader.read()).value).toEqual(last)
            }
            source.close()
            expect((await reader.read()).done).toBe(true)
          }
          expect(log.mock.calls).toHaveLength(2)
          const summary = log.mock.calls[1]?.[0]
          expect(summary).toMatchObject({
            ...context, phase: 'stream_end', text_length: 8, reasoning_length: 7, tool_call_count: 1,
            end_reason: outcome === 'truncated' ? 'upstream_interrupted'
              : outcome === 'abort' ? 'client_disconnected' : outcome,
            stop_reason: outcome === 'completed' ? stop : null,
          })
          expect(summary.first_content_ms).toBeGreaterThanOrEqual(0)
          expect(summary.first_text_ms).toBeGreaterThanOrEqual(summary.first_content_ms)
          expect(summary.duration_ms).toBeGreaterThanOrEqual(summary.first_text_ms)
          const cache = { cache_read_tokens: 4, ...(cacheWrite && { cache_write_tokens: cacheWrite }) }
          expect(Object.fromEntries(Object.entries(summary).filter(([key]) => key.endsWith('_tokens')))).toEqual(
            outcome === 'completed' ? { input_tokens: 10, output_tokens: 2, reasoning_tokens: 1, ...cache }
              : api === 'anthropic-messages' ? { input_tokens: 10, output_tokens: 0, ...cache } : {})
          if (api !== 'anthropic-messages') expect(summary).not.toHaveProperty('events')
          const logs = JSON.stringify(log.mock.calls)
          for (const secret of ['private', token, makeEnv().NEWAPI_API_KEY]) expect(logs).not.toContain(secret)
        } finally {
          log.mockRestore()
        }
      })
  }

  async function summarize(api: Parameters<typeof observeModelStream>[1]['api'], events: unknown[]) {
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      await observeModelStream(new Response(sse(events), { headers }), { api, model: 'test' }, Date.now()).text()
      expect(log.mock.calls).toHaveLength(1)
      expect(JSON.stringify(log.mock.calls)).not.toContain('private')
      return log.mock.calls[0]?.[0]
    } finally {
      log.mockRestore()
    }
  }

  it.each([
    ['anthropic-messages', { type: 'message_start', message: {} },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'private' } }, 7],
    ['anthropic-messages', { type: 'content_block_start', content_block: { type: 'text', text: '' } },
      { type: 'content_block_start', content_block: { type: 'thinking', thinking: '' } }, 0],
    ['anthropic-messages', { type: 'ping' },
      { type: 'content_block_start', content_block: { type: 'redacted_thinking', data: 'private' } }, 0],
    ['openai-responses', { type: 'response.created' },
      { type: 'response.reasoning_summary_text.delta', delta: 'private' }, 7],
    ['openai-responses', { type: 'response.output_item.added', item: { type: 'message' } },
      { type: 'response.output_item.added', item: { type: 'reasoning', encrypted_content: 'private' } }, 0],
    ['openai-completions', { choices: [{ delta: { role: 'assistant', content: '', reasoning_content: '' } }] },
      { choices: [{ delta: { content: null, reasoning_content: 'private' } }] }, 7],
    ['google-generative-ai', { candidates: [{ content: { parts: [{ text: '' }] } }] },
      { candidates: [{ content: { parts: [{ text: 'private', thought: true }] } }] }, 7],
  ] as const)('separates a thinking-only %s stream from a stalled one (%#)', async (api, idle, thinking, length) => {
    const source = new TransformStream<Uint8Array, Uint8Array>()
    const writer = source.writable.getWriter()
    const log = spyOn(console, 'log').mockImplementation(() => {})
    const now = spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const reader = observeModelStream(new Response(source.readable, { headers }), { api, model: 'test' }, 1000)
        .body!.getReader()
      for (const [at, event] of [[1005, idle], [1020, thinking], [1030, thinking]] as const) {
        now.mockReturnValue(at)
        void writer.write(sse([event]))
        await reader.read()
      }
      await reader.cancel()
      expect(log.mock.calls[0]?.[0]).toMatchObject({
        end_reason: 'client_disconnected', first_content_ms: 20, first_text_ms: null,
        text_length: 0, reasoning_length: length * 2, tool_call_count: 0,
      })
      expect(JSON.stringify(log.mock.calls)).not.toContain('private')
    } finally {
      now.mockRestore()
      log.mockRestore()
    }
  })

  it('reports null first content when a stream carries only metadata', async () => {
    for (const [api, event] of [
      ['anthropic-messages', { type: 'content_block_start', content_block: { type: 'text', text: '' } }],
      ['openai-responses', { type: 'response.in_progress' }],
      ['openai-completions', { choices: [{ delta: { role: 'assistant', content: '' } }] }],
      ['google-generative-ai', { candidates: [{ content: { parts: [] } }] }],
    ] as const) {
      expect(await summarize(api, [event]), api).toMatchObject({
        first_content_ms: null, first_text_ms: null, reasoning_length: 0, tool_call_count: 0,
      })
    }
  })

  it('counts each tool call once and caps the count', async () => {
    const chat = (...tool_calls: unknown[]) => ({ choices: [{ delta: { tool_calls } }] })
    const call = { type: 'response.output_item.added', item: { type: 'custom_tool_call' } }
    const block = { type: 'content_block_start', content_block: { type: 'tool_use' } }
    const many = Array.from({ length: 101 }, (_, index) => index)
    for (const [api, events, expected] of [
      ['openai-completions', [chat({ index: 0, id: 'private-a' }, { index: 1, id: 'private-b' }),
        chat({ index: 0 }), chat({ index: 1, id: 'private-b' }), chat(null, {})], 2],
      ['openai-completions', [chat({ id: 'private-a' }), chat({ id: 'private-a' }), chat({ id: 'private-b' })], 2],
      ['openai-completions', many.map(index => chat({ index })), 100],
      ['openai-responses', [call, { ...call, type: 'response.output_item.done' }, call,
        { type: 'response.output_item.added', item: { type: 'web_search_call' } }], 2],
      ['openai-responses', many.map(() => call), 100],
      ['anthropic-messages', many.map(() => block), 100],
    ] as const) {
      expect(await summarize(api, [...events])).toMatchObject({ tool_call_count: expected, first_text_ms: null })
    }
  })

  it('reads alternative Chat usage fields and omits invalid counts', async () => {
    const usage = { prompt_tokens: 10, completion_tokens: 2 }
    for (const [counts, expected] of [
      [{ prompt_cache_hit_tokens: 4, reasoning_tokens: 1 }, { cache_read_tokens: 4, reasoning_tokens: 1 }],
      [{ cached_tokens: 0, completion_tokens_details: { reasoning_tokens: 0 } }, { cache_read_tokens: 0, reasoning_tokens: 0 }],
      [{ cached_tokens: 'private', reasoning_tokens: -1, prompt_tokens_details: { cache_write_tokens: 1.5 } }, {}],
      [{ prompt_tokens_details: null, completion_tokens_details: null }, {}],
    ] as const) {
      const summary = await summarize('openai-completions', [{ choices: [], usage: { ...usage, ...counts } }])
      expect(Object.fromEntries(Object.entries(summary).filter(([key]) => key.endsWith('_tokens'))))
        .toEqual({ input_tokens: 10, output_tokens: 2, ...expected })
    }
  })

  it('counts a Responses refusal as content without adding text', async () => {
    const summary = await summarize('openai-responses', [{ type: 'response.refusal.delta', delta: 'private' }])
    expect(summary).toMatchObject({ first_text_ms: null, text_length: 0, reasoning_length: 0 })
    expect(summary.first_content_ms).toBeGreaterThanOrEqual(0)
  })

  it('measures from headers through usage registration, ignores invalid IDs and sanitizes in-band failures', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1' })
    const request = modelPost(token)
    request.headers.set('x-storyflow-model-call-id', 'private')
    const log = spyOn(console, 'log').mockImplementation(() => {})
    const now = spyOn(Date, 'now').mockReturnValue(Date.now())
    let receipt: string | null | undefined
    try {
      const env = billingEnv({ async recordUsage(_, id) { receipt = id; now.mockReturnValue(1030) } })
      const response = await handleRequest(request, env, async () => {
        now.mockReturnValue(1000)
        return new Response(sse([
          { type: 'response.output_text.delta', delta: 'private' },
          { type: 'response.failed', response: { error: { message: 'private' },
            usage: { input_tokens: -1, output_tokens: 'private' } } },
        ]), { headers: { ...headers, 'x-oneapi-request-id': 'private/invalid' } })
      })
      await response.text()
      expect(receipt).toBeNull()
      expect(log.mock.calls).toHaveLength(2)
      const summary = log.mock.calls[1]?.[0]
      expect(summary).toMatchObject({
        phase: 'stream_end', end_reason: 'upstream_interrupted', stop_reason: 'failed',
        duration_ms: 30, first_content_ms: 30, first_text_ms: 30, text_length: 7,
      })
      expect(summary).not.toHaveProperty('input_tokens')
      expect(summary).not.toHaveProperty('output_tokens')
      expect(JSON.stringify(log.mock.calls)).not.toContain('private')
    } finally {
      now.mockRestore()
      log.mockRestore()
    }
  })

  it('reads usage after a long repeated Responses output without double-counting text', async () => {
    const delta = 'private'.repeat(6000)
    const data = sse([
      { type: 'response.output_text.delta', delta },
      { type: 'response.output_text.delta', delta },
      { type: 'response.incomplete', response: {
        output: [{ content: [{ type: 'output_text', text: delta + delta }] }],
        incomplete_details: { reason: 'max_output_tokens' }, usage: { output_tokens: 12000 },
      } },
    ])
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      const result = observeModelStream(new Response(data, { headers }),
        { api: 'openai-responses', model: 'gpt-5.5' }, Date.now())
      expect(new Uint8Array(await result.arrayBuffer())).toEqual(data)
      expect(log.mock.calls[0]?.[0]).toMatchObject({
        end_reason: 'completed', stop_reason: 'max_output_tokens', text_length: delta.length * 2, output_tokens: 12000,
      })
      expect(JSON.stringify(log.mock.calls)).not.toContain('private')
    } finally {
      log.mockRestore()
    }
  })

  const geminiStop = '{"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"hey"}]}}]}'
  const jsonHeaders = { 'content-type': 'application/json' }
  const gemini = { api: 'google-generative-ai', model: 'gemini-3.8-flash' } as const

  it('records bounded Gemini thought/tool counters and fixed interception reasons', async () => {
    const cases = [
      ['empty parts', { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }, { gemini_thought_parts: 0, gemini_thought_chars: 0, gemini_tool_call_count: 0, gemini_interception_reason: 'none' }],
      ['thinking and tool', { candidates: [{ content: { parts: [{ thought: true, text: 'private thought' }, { functionCall: { name: 'private-tool', args: { secret: 'private-arg' } } }] }, finishReason: 'STOP' }] }, { gemini_thought_parts: 1, gemini_thought_chars: 15, gemini_tool_call_count: 1, gemini_interception_reason: 'none' }],
      ['tool calls', { candidates: [{ content: { parts: Array.from({ length: 101 }, () => ({ functionCall: { name: 'private-tool', args: { secret: 'private-arg' } } })) }, finishReason: 'STOP' }] }, { gemini_tool_call_count: 100 }],
      ['safety', { candidates: [{ finishReason: 'SAFETY' }] }, { gemini_interception_reason: 'safety' }],
      ['prompt blocked', { promptFeedback: { blockReason: 'SAFETY' } }, { gemini_interception_reason: 'safety' }],
      ['unknown', { candidates: [{ finishReason: 'NEW_REASON' }] }, { gemini_interception_reason: 'unknown' }],
      ['max output', { candidates: [{ content: { parts: [{ thought: true, text: 'private thought' }] }, finishReason: 'MAX_TOKENS' }] }, { gemini_interception_reason: 'none' }],
      ['jailbreak', { promptFeedback: { blockReason: 'JAILBREAK' } }, { gemini_interception_reason: 'safety' }],
      ['malformed response', { candidates: [{ finishReason: 'MALFORMED_RESPONSE' }] }, { gemini_interception_reason: 'other' }],
      ['image other', { candidates: [{ finishReason: 'IMAGE_OTHER' }] }, { gemini_interception_reason: 'other' }],
    ] as const
    for (const [name, event, expected] of cases) {
      const log = spyOn(console, 'log').mockImplementation(() => {})
      try {
        const bytes = new TextEncoder().encode(JSON.stringify([event]))
        const result = observeModelStream(new Response(bytes, { headers: jsonHeaders }), gemini, Date.now())
        await result.arrayBuffer()
        const summary = log.mock.calls[0]?.[0]
        expect(summary, name).toMatchObject(expected)
        const serialized = JSON.stringify(summary)
        for (const secret of ['private thought', 'private-tool', 'private-arg']) expect(serialized).not.toContain(secret)
      } finally {
        log.mockRestore()
      }
    }
  })

  it('caps Gemini diagnostic counters and lengths', async () => {
    const event = Array.from({ length: 101 }, () => ({ candidates: [{ content: { parts: [{ thought: true, text: 'x'.repeat(10_000) }] }, finishReason: 'MAX_TOKENS' }] }))
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      const bytes = new TextEncoder().encode(JSON.stringify(event))
      const result = observeModelStream(new Response(bytes, { headers: jsonHeaders }), gemini, Date.now())
      await result.arrayBuffer()
      expect(log.mock.calls[0]?.[0]).toMatchObject({
        gemini_thought_parts: 100, gemini_thought_chars: 1_000_000, gemini_tool_call_count: 0, reasoning_length: 1_010_000,
      })
    } finally {
      log.mockRestore()
    }
  })

  it.each([
    ['missing closing bracket', '[' + geminiStop, 'upstream_interrupted'],
    ['partial next object', '[' + geminiStop + ',{"usageMetadata":{', 'upstream_interrupted'],
    ['malformed next object', '[' + geminiStop + ',{"usageMetadata":}]', 'upstream_interrupted'],
    ['closed array', '[' + geminiStop + ']', 'completed'],
    ['multiple complete objects', '[' + geminiStop + ',{},{}]', 'completed'],
    ['nested separator', '[' + geminiStop + ',{"nested":[{},{}]}]', 'completed'],
    ['separator inside text', '[' + geminiStop + ',{"value":"},{"}]', 'completed'],
    ['non-object member', '[' + geminiStop + ',null,{},{}]', 'upstream_interrupted'],
    ['blocked prompt', '[{"promptFeedback":{"blockReason":"SAFETY"}}]', 'completed'],
    ['missing opening bracket', geminiStop + ']', 'upstream_interrupted'],
    ['trailing comma', '[' + geminiStop + ',]', 'upstream_interrupted'],
    ['trailing data', '[' + geminiStop + ']{}', 'upstream_interrupted'],
    ['missing terminator', '[{"candidates":[]}]', 'upstream_interrupted'],
    ['oversized event before stop', '[{"padding":"' + 'x'.repeat(70000) + '","usageMetadata":{"promptTokenCount":1}},\n'
      + geminiStop + ']\r\n', 'completed'],
  ])('checks Gemini JSON framing at EOF with %s', async (_, input, expected) => {
    const bytes = new TextEncoder().encode(input)
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      const result = observeModelStream(new Response(bytes, { headers: jsonHeaders }), gemini, Date.now())
      expect(new Uint8Array(await result.arrayBuffer())).toEqual(bytes)
      expect(log.mock.calls).toHaveLength(1)
      const summary = log.mock.calls[0]?.[0]
      expect(summary).toMatchObject({ phase: 'stream_end', end_reason: expected })
      expect(summary).not.toHaveProperty('input_tokens')
      expect(JSON.stringify(summary)).not.toContain('hey')
    } finally {
      log.mockRestore()
    }
  })

  it('prioritizes client cancellation while waiting for the Gemini array to close', async () => {
    const first = new TextEncoder().encode('[' + geminiStop)
    const upstream = new Response(new ReadableStream({
      start(controller) { controller.enqueue(first) },
    }), { headers: jsonHeaders })
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      const reader = observeModelStream(upstream, gemini, Date.now()).body!.getReader()
      expect((await reader.read()).value).toEqual(first)
      expect(log.mock.calls).toHaveLength(0)
      await reader.cancel()
      expect(log.mock.calls).toHaveLength(1)
      expect(log.mock.calls[0]?.[0]).toMatchObject({
        phase: 'stream_end', end_reason: 'client_disconnected', stop_reason: 'STOP', text_length: 3,
      })
    } finally {
      log.mockRestore()
    }
  })

  it('handles fragmented Gemini JSON arrays only for streamGenerateContent', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    const text = 'private字}"\\{'
    const json = JSON.stringify([
      { candidates: [{ content: { parts: [{ text }] } }] },
      { candidates: [{ finishReason: 'private' }], usageMetadata: { promptTokenCount: 5 } },
    ])
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      for (const action of ['generateContent', 'streamGenerateContent']) {
        const upstream = new Response(new ReadableStream({
          start(controller) {
            for (const byte of new TextEncoder().encode(json)) controller.enqueue(Uint8Array.of(byte))
            controller.close()
          },
        }), { headers: { 'content-type': 'application/json; charset=utf-8' } })
        const response = await handleRequest(new Request(
          'https://model.storyflow.example.com/v1beta/models/gemini-3.8-flash:' + action, {
            method: 'POST', headers: { authorization: 'Bearer ' + token }, body: '{}',
          }), makeEnv(), async () => upstream)
        if (action === 'generateContent') expect(response).toBe(upstream)
        expect(await response.text()).toBe(json)
      }
      expect(log.mock.calls).toHaveLength(3)
      expect(log.mock.calls[2]?.[0]).toMatchObject({
        phase: 'stream_end', end_reason: 'completed', text_length: text.length, stop_reason: 'unknown', input_tokens: 5,
      })
      expect(JSON.stringify(log.mock.calls)).not.toContain('private')
    } finally {
      log.mockRestore()
    }
  })
})

describe('Anthropic stream diagnostics', () => {
  function observeAnthropicStream(response: Response) {
    return observeModelStream(response, { api: 'anthropic-messages', model: 'claude-opus-5-5' }, Date.now())
  }

  const headers = { 'content-type': 'text/event-stream; charset=utf-8', 'x-oneapi-request-id': 'request-294' }

  it.each([false, true])('preserves fragmented SSE and records only safe metadata (canary=%s)', async canary => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, {
      scopes: canary ? ['model:chat', 'model:release-canary'] : ['model:chat'],
    })
    const raw = [
      ': private',
      'event: private\r\ndata: {"type":"content_block_start","index":0,\r\ndata: "content_block":{"type":"text","text":"字"}}',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"private"}}',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"private"}}',
      'data: {"type":"content_block_start","index":"private","content_block":{"type":"private"}}',
      'data: {"type":"private"}',
      'data: private',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
      'data: {"type":"message_stop"}',
      '',
    ].join('\r\n\r\n')
    const bytes = new TextEncoder().encode(raw)
    const upstream = new Response(new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    }), { headers })
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      const result = await handleRequest(new Request('https://model.storyflow.example.com/v1/messages', {
        method: 'POST', headers: { 'x-api-key': token },
        body: JSON.stringify({ model: 'claude-opus-5-5', messages: [], stream: true }),
      }), makeEnv(), async () => upstream)
      expect(result.status).toBe(200)
      expect(result.headers.get('x-oneapi-request-id')).toBe('request-294')
      expect(await result.text()).toBe(raw)
      expect(log.mock.calls.at(-1)?.[0]).toMatchObject({
        phase: 'stream_end', omitted: 0, text_length: 8, stop_reason: 'end_turn',
        events: [
          { type: 'content_block_start', index: 0, block: 'text', text_length: 1 },
          { type: 'content_block_delta', index: 1, block: 'text_delta', text_length: 7 },
          { type: 'content_block_delta', index: 0, block: 'thinking_delta' },
          { type: 'content_block_start', block: 'unknown' },
          { type: 'unknown' },
          { type: 'invalid' },
          { type: 'message_delta' },
          { type: 'message_stop' },
        ],
      })
      expect(JSON.stringify(log.mock.calls)).not.toContain('private')
    } finally {
      log.mockRestore()
    }
  })

  it('records a truncated UTF-8 character after message_stop without changing the bytes', async () => {
    const stop = new TextEncoder().encode('data: {"type":"message_stop"}\n\n')
    const bytes = Uint8Array.of(...stop, 0xe4, 0xb8)
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      const result = observeAnthropicStream(new Response(bytes, { headers }))
      expect(new Uint8Array(await result.arrayBuffer())).toEqual(bytes)
      expect(log.mock.calls).toHaveLength(1)
      expect(log.mock.calls[0]?.[0]).toMatchObject({
        phase: 'stream_end', end_reason: 'upstream_interrupted', omitted: 0,
        events: [{ type: 'message_stop' }, { type: 'incomplete' }],
      })
    } finally {
      log.mockRestore()
    }
  })

  it('distinguishes thinking-only output from text and records reported token counts', async () => {
    const raw = 'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}\n\n'
      + 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n'
      + 'data: {"type":"message_stop"}\n\n'
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await observeAnthropicStream(new Response(raw, { headers })).text()).toBe(raw)
      expect(log.mock.calls[0]?.[0]).toMatchObject({
        phase: 'stream_end', first_text_ms: null, output_tokens: 1, omitted: 0, text_length: 0, stop_reason: 'end_turn',
        events: [
          { type: 'content_block_start', index: 0, block: 'thinking' },
          { type: 'message_delta' },
          { type: 'message_stop' },
        ],
      })
    } finally {
      log.mockRestore()
    }
  })

  it('propagates stream errors without logging their contents', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      const source = new ReadableStream({ pull() { throw new Error('private') } })
      await expect(observeAnthropicStream(new Response(source, { headers })).text()).rejects.toThrow('private')
      expect(log.mock.calls).toHaveLength(1)
      expect(JSON.stringify(log.mock.calls)).not.toContain('private')
    } finally {
      log.mockRestore()
    }
  })

  it('bounds large events and long streams while retaining final text length and sanitized stop reason', async () => {
    const raw = 'data: ' + 'x'.repeat(70000) + '\n\n' + 'data: {"type":"ping"}\n\n'.repeat(70)
      + 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\n'
      + 'data: {"type":"message_delta","delta":{"stop_reason":"private"}}\n\n'
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await observeAnthropicStream(new Response(raw, { headers })).text()).toBe(raw)
      const summary = log.mock.calls[0]?.[0]
      expect(summary.events).toHaveLength(64)
      expect(summary.events[0]).toEqual({ type: 'oversized' })
      expect(summary).toMatchObject({ omitted: 9, text_length: 2, stop_reason: 'unknown' })
    } finally {
      log.mockRestore()
    }
  })

  it('forwards the first bytes before EOF and propagates downstream cancellation', async () => {
    let cancelled = false
    const source = new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.of(123)) },
      cancel() { cancelled = true },
    })
    const reader = observeAnthropicStream(new Response(source, { headers })).body!.getReader()
    expect((await reader.read()).value).toEqual(Uint8Array.of(123))
    await reader.cancel()
    expect(cancelled).toBe(true)
  })
})

describe('model gateway wallet', () => {
  it('gates a currently authorized, allowlisted model before forwarding', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1' })
    const order: string[] = []
    const upstream = new Response('data: done\n\n', {
      headers: { 'x-oneapi-request-id': 'newapi-1', 'content-type': 'text/event-stream' },
    })
    const env = {
      ...billingEnv({
        async admit(input) {
          expect(input).toEqual({
            subject: 'neon:neon_user_123',
            model: 'gpt-5.6-sol',
            id: expect.stringMatching(UUID_V4_RE),
          })
          order.push('admit')
          return { id: 'billing-1' }
        },
        async recordUsage(id, requestId) {
          expect([id, requestId]).toEqual(['billing-1', 'newapi-1'])
          expect(upstream.bodyUsed).toBe(false)
          order.push('record')
        },
      }),
      ACCESS_AUTHORITY: {
        async authorize() {
          order.push('authorize')
          return { policy: { models: null, scopes: ['model:chat'] } }
        },
      },
    }
    const response = await handleRequest(modelPost(token), env, async (request) => {
      expect(request.redirect).toBe('manual')
      expect(request.headers.get('user-agent')).toBeNull()
      order.push('forward')
      return upstream
    })
    expect(order).toEqual(['authorize', 'admit', 'forward', 'record'])
    expect(response.headers.get('x-oneapi-request-id')).toBe('newapi-1')
    expect(await response.text()).toBe('data: done\n\n')
  })

  it('records and settles the single upstream receipt on a pre-stream 524', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1' })
    const calls: string[] = []
    const pending: { id: string, requestId: string }[] = []
    const env = billingEnv({
      async recordUsage(id, requestId) {
        calls.push(`record:${id}:${requestId}`)
        if (requestId) pending.push({ id, requestId })
      },
      async pendingUsage() { return pending.splice(0) },
      async settleUsage(id, requestId) {
        calls.push(`settle:${id}:${requestId}`)
        return true
      },
    })
    const response = await handleRequest(modelPost(token), env, async () => {
      calls.push('forward')
      return new Response('private diagnostic', {
        status: 524,
        headers: { 'x-oneapi-request-id': 'timeout-1', 'x-should-retry': 'true', 'retry-after': '1' },
      })
    })
    expect(response.status).toBe(504)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(response.headers.has('retry-after')).toBe(false)
    const metadata = { code: 'upstream_response_timeout', retryable: false, upstream_status: 524 }
    const body = await response.json()
    expect(body).toMatchObject({ ...metadata, error: metadata })
    expect(JSON.stringify(body)).not.toContain('private diagnostic')
    await handleScheduled(env, async () => Response.json({ request_id: 'timeout-1', formatted_cost: '0.003271' }))
    expect(calls).toEqual(['forward', 'record:billing-1:timeout-1', 'settle:billing-1:timeout-1'])
  })

  it.each(['Bun/1.4.5', 'Storyflow/0.26.8', null])('bills a hosted request regardless of User-Agent (%s)', async (userAgent) => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1' })
    const calls: string[] = []
    const env = billingEnv({
      async admit() { calls.push('admit'); return { id: 'billing-1' } },
      async recordUsage() { calls.push('record') },
    })
    const response = await handleRequest(modelPost(token, undefined, userAgent), env, async () => {
      calls.push('forward')
      return Response.json({ ok: true })
    })
    expect(response.status).toBe(200)
    expect(calls).toEqual(['admit', 'forward', 'record'])
  })

  it('records free hosted usage without wallet admission', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1' })
    const journaled: unknown[] = []
    const env = {
      ...billingEnv({
        async recordUnchargedUsage(usage, requestId) { journaled.push({ ...usage, requestId }) },
      }),
    }
    const model = 'deepseek-v4-flash'
    const request = new Request('https://model.storyflow.example.com/v1/chat/completions', {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ model, messages: [] }),
    })
    const response = await handleRequest(request, env, async (upstream) => {
      expect((await upstream.json() as { model: string }).model).toBe(model)
      return Response.json({ text: 'unbilled reply' }, { headers: { 'x-oneapi-request-id': 'uncharged-receipt' } })
    })
    expect(await response.json()).toEqual({ text: 'unbilled reply' })
    expect(journaled).toEqual([{ subject: 'neon:neon_user_123', model, requestId: 'uncharged-receipt' }])
  })

  it('keeps Flash behind authentication and current model permissions', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1' })
    const env = {
      ...billingEnv(),
      ACCESS_AUTHORITY: { async authorize() { return { reason: 'model_denied' as const } } },
    }
    const flash = (credential: string) => new Request('https://model.storyflow.example.com/v1/chat/completions', {
      method: 'POST', headers: { authorization: `Bearer ${credential}` },
      body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [] }),
    })
    const upstream = async () => { throw new Error('Unauthorized Flash request reached NewAPI') }
    expect((await handleRequest(flash('invalid'), env, upstream)).status).toBe(401)
    expect((await handleRequest(flash(token), env, upstream)).status).toBe(403)
  })

  it('rejects a legacy Flash-to-Pro fallback but still bills an explicitly selected Pro', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1' })
    const admitted: string[] = []
    const env = billingEnv({
      async admit({ model }) { admitted.push(model); return { code: 'wallet_jumeng_unbound' } },
    })
    const pro = (preferred?: string) => new Request('https://model.storyflow.example.com/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, ...(preferred ? { 'x-storyflow-requested-model': preferred } : {}) },
      body: JSON.stringify({ model: 'deepseek-v4-pro', messages: [] }),
    })
    const upstream = async () => { throw new Error('Rejected Pro request reached NewAPI') }
    const fallback = await handleRequest(pro('deepseek-v4-flash'), env, upstream)
    expect(fallback.status).toBe(403)
    expect(fallback.headers.get('x-should-retry')).toBe('false')
    expect(await fallback.json()).toMatchObject({ error: { code: 'paid_model_fallback_not_allowed', retryable: false } })
    expect((await handleRequest(pro('deepseek-v4-pro'), env, upstream)).status).toBe(402)
    expect(admitted).toEqual(['deepseek-v4-pro'])
  })

  it.each([
    ['wallet_jumeng_unbound', 402],
    ['wallet_jumeng_insufficient_balance', 402],
    ['wallet_payment_due', 402],
    ['wallet_unavailable', 503],
  ] satisfies Array<[WalletErrorCode, number]>)('returns %s as a terminal wallet error', async (code, status) => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1', scopes: ['model:video'] })
    const response = await handleRequest(new Request(
      'https://model.storyflow.example.com/v1beta/models/gemini-3.1-flash-lite:streamGenerateContent',
      { method: 'POST', headers: { 'x-goog-api-key': token }, body: '{}' },
    ), billingEnv({ async admit() { return { code } } }), async () => {
      throw new Error('Wallet-denied Gemini request reached NewAPI')
    })
    expect(response.status).toBe(status)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(await response.json()).toMatchObject({ type: 'error', error: { type: code, code, retryable: false } })
  })

  it('preserves the Anthropic error envelope and marks the wallet rejection non-retryable', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1' })
    const response = await handleRequest(new Request('https://model.storyflow.example.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': token },
      body: JSON.stringify({ model: 'claude-sonnet-5', messages: [] }),
    }), billingEnv({ async admit() { return { code: 'wallet_unavailable' } } }), async () => {
      throw new Error('Wallet-denied Anthropic request reached NewAPI')
    })
    expect(response.status).toBe(503)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(await response.json()).toMatchObject({
      type: 'error',
      error: { type: 'wallet_unavailable', code: 'wallet_unavailable', retryable: false },
    })
  })

  it('never bills catalog reads or requests rejected by access and protocol checks', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1' })
    const catalogToken = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1', scopes: ['catalog:read'] })
    const calls: string[] = []
    const env = billingEnv({
      async admit() { calls.push('admit'); return { code: 'wallet_unavailable' } },
    })
    const upstream = async (request: Request) => {
      const pathname = new URL(request.url).pathname
      calls.push(pathname)
      if (pathname === '/api/status' || pathname === '/api/pricing') {
        return new Response('not found', { status: 404 })
      }
      return Response.json({ data: [{ id: 'gpt-5.6-sol' }] })
    }
    expect((await handleRequest(modelPost('invalid'), env, upstream)).status).toBe(401)
    const revoked = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'readiness' })
    expect((await handleRequest(modelPost(revoked), env, upstream)).status).toBe(401)
    expect((await handleRequest(modelPost(token, 'not-allowlisted'), env, upstream)).status).toBe(403)
    for (const path of ['/v1/models', '/v2/catalog/sources']) {
      expect((await handleRequest(new Request(`https://model.storyflow.example.com${path}`, {
        headers: { authorization: `Bearer ${catalogToken}` },
      }), env, upstream)).status).toBe(200)
    }
    expect(calls).toEqual(['/v1/models', '/api/status', '/api/pricing', '/v2/catalog/sources'])
  })

  it('degrades readiness without the usage journal, but does not fail a forwarded uncharged request', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1' })
    const broken = billingEnv({
      async admit() { throw new Error('RPC unavailable') },
      async ready() { throw new Error('RPC unavailable') },
      async recordUnchargedUsage() { throw new Error('RPC unavailable') },
    })
    const missing = { ...broken, BILLING_AUTHORITY: undefined }
    const calls: string[] = []
    const upstream = async (request: Request) => {
      calls.push(request.method)
      return Response.json({ data: [{ id: 'gpt-5.6-sol' }] })
    }
    const flashPost = () => new Request('https://model.storyflow.example.com/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [] }),
    })
    for (const env of [broken, missing]) {
      const denied = await handleRequest(modelPost(token), env, upstream)
      expect(denied.status).toBe(503)
      expect(denied.headers.get('x-should-retry')).toBe('false')
      expect(await denied.json()).toMatchObject({ error: { code: 'wallet_unavailable' } })
      const readiness = await handleRequest(new Request('https://model.storyflow.example.com/ready'), env, upstream)
      expect(readiness.status).toBe(503)
    }
    const readiness = await handleRequest(new Request('https://model.storyflow.example.com/ready'), billingEnv(), upstream)
    expect(readiness.status).toBe(200)
    for (const env of [broken, missing]) {
      expect((await handleRequest(flashPost(), env, upstream)).status).toBe(200)
    }
    expect(calls).toEqual(['GET', 'POST', 'POST'])
  })

  it('authenticates and records paid requests in legacy mode without a session binding', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    const calls: string[] = []
    const env = {
      ...billingEnv({
        async ready() { calls.push('ready'); return true },
        async admit({ subject }) { calls.push(`admit:${subject}`); return { id: 'billing-1' } },
        async recordUsage(id, requestId) { calls.push(`record:${id}:${requestId}`) },
      }),
      STORYFLOW_ACCESS_ENFORCEMENT: 'legacy',
      ACCESS_AUTHORITY: undefined,
    }
    const upstream = async (request: Request) => {
      calls.push(request.method)
      return Response.json({ data: [{ id: 'gpt-5.6-sol' }] }, { headers: { 'x-oneapi-request-id': 'legacy-receipt' } })
    }
    const readiness = await handleRequest(new Request('https://model.storyflow.example.com/ready'), env, upstream)
    expect(readiness.status).toBe(200)
    expect((await handleRequest(modelPost('invalid'), env, upstream)).status).toBe(401)
    expect((await handleRequest(modelPost(token), env, upstream)).status).toBe(200)
    expect(calls).toEqual(['ready', 'GET', 'admit:neon:neon_user_123', 'POST', 'record:billing-1:legacy-receipt'])
  })

  it('records unknown usage without masking the original response or retrying the POST', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1' })
    const recorded: Array<[string, string | null]> = []
    let forwards = 0
    const env = billingEnv({
      async recordUsage(id, requestId) {
        recorded.push([id, requestId])
        throw new Error('RPC unavailable')
      },
    })
    const upstream = new Response('keep original', { headers: { 'x-request-id': 'provider-id' } })
    const response = await handleRequest(modelPost(token), env, async () => {
      forwards++
      return upstream
    })
    const failed = await handleRequest(modelPost(token), env, async () => {
      forwards++
      throw new Error('Network unavailable')
    })
    expect(response).toBe(upstream)
    expect(failed.status).toBe(502)
    expect(forwards).toBe(2)
    expect(recorded).toEqual([['billing-1', null], ['billing-1', null]])
  })

  it.each([
    { tier: 'paid', model: 'gpt-5.6-sol', receipt: 'jz-paid', reason: 'sqlite_error', attempts: 2 },
    { tier: 'free', model: 'deepseek-v4-flash', receipt: 'jz-free', reason: 'TypeError', attempts: 1 },
    { tier: 'canary', model: 'gpt-5.6-sol', receipt: 'jz-canary', reason: 'TypeError', attempts: 1 },
    { tier: 'free', model: 'deepseek-v4-flash', receipt: 'invalid/receipt', reason: 'transient_rpc', attempts: 1 },
    { tier: 'free', model: 'deepseek-v4-flash', receipt: null, reason: 'rpc_error', attempts: 1 },
  ])('logs safe reconciliation fields on $tier registration failure ($receipt)', async ({ tier, model, receipt, reason, attempts }) => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, {
      sid: 'session-1',
      scopes: tier === 'canary' ? ['model:chat', 'model:release-canary'] : ['model:chat'],
    })
    const callId = '4f4666b0-d5b8-4d5b-9c87-9c58f829f9d4'
    const invalid = receipt === 'invalid/receipt'
    const request = new Request(`https://model.storyflow.example.com/v1/${tier === 'free' ? 'chat/completions' : 'responses'}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-storyflow-model-call-id': invalid ? 'invalid/call' : callId },
      body: JSON.stringify({ model, input: 'private-prompt' }),
    })
    const upstream = new Response('private-reply', { headers: receipt ? { 'x-oneapi-request-id': receipt } : {} })
    const calls: string[] = []
    const env = billingEnv({
      async recordUsage() {
        calls.push('paid')
        if (calls.length === 1) throw new Error('D1 DB is overloaded')
        throw new Error(`SQLITE_CONSTRAINT: private-prompt ${token}`)
      },
      async recordUnchargedUsage() {
        calls.push('uncharged')
        if (invalid) throw new Error('D1 DB is overloaded')
        if (!receipt) throw 'private-prompt'
        throw new TypeError(`private-reply ${makeEnv().NEWAPI_API_KEY}`)
      },
    })
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    const warnings = spyOn(console, 'warn').mockImplementation(() => {})
    const logs = spyOn(console, 'log').mockImplementation(() => {})
    try {
      const response = await handleRequest(request, env, async () => upstream)
      expect(response).toBe(upstream)
      expect(await response.text()).toBe('private-reply')
      expect(calls).toEqual(Array(attempts).fill(tier === 'paid' ? 'paid' : 'uncharged'))
      expect(errors.mock.calls).toEqual([[{
        error: 'wallet_usage_record_failed',
        usage_id: tier === 'paid' ? 'billing-1' : null,
        receipt_id: invalid ? null : receipt,
        user: 'neon:neon_user_123',
        model_call_id: invalid ? null : callId,
        model,
        billing_tier: tier,
        reason,
        retry_exhausted: attempts === 2,
      }]])
      const output = JSON.stringify([errors.mock.calls, warnings.mock.calls, logs.mock.calls])
      for (const secret of [token, makeEnv().NEWAPI_API_KEY, 'private-prompt', 'private-reply', 'invalid/receipt', 'invalid/call']) {
        expect(output).not.toContain(secret)
      }
    } finally {
      errors.mockRestore()
      warnings.mockRestore()
      logs.mockRestore()
    }
  })

  it.each([
    { tier: 'paid', header: 'ok-99', receipt: 'ok-99' },
    { tier: 'paid', header: 'invalid/receipt', receipt: null },
    { tier: 'canary', header: 'ok-canary', receipt: 'ok-canary' },
  ])('keeps the $tier redirect receipt ($header) for diagnostics only', async ({ tier, header, receipt }) => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, {
      sid: 'session-1',
      scopes: tier === 'canary' ? ['model:chat', 'model:release-canary'] : ['model:chat'],
    })
    const recorded: Array<[string, string | null]> = []
    const env = billingEnv({
      async recordUsage(id, requestId) {
        recorded.push([id, requestId])
        throw new TypeError('RPC unavailable')
      },
      async recordUnchargedUsage(usage, requestId) {
        recorded.push([usage.subject, requestId])
        throw new Error('D1 DB is overloaded')
      },
    })
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await handleRequest(modelPost(token), env, async () =>
        new Response(null, { status: 302, headers: { 'x-oneapi-request-id': header } }))
      expect(response.status).toBe(502)
      expect(response.headers.get('x-should-retry')).toBe('false')
      expect(await response.json()).toEqual({ error: 'NewAPI gateway returned a redirect' })
      expect(recorded).toEqual([[tier === 'paid' ? 'billing-1' : 'release-canary', null]])
      expect(errors).toHaveBeenCalledWith(expect.objectContaining({
        error: 'upstream_redirect', upstream_status: 302, upstream_request_id: receipt ?? undefined,
      }))
      expect(errors).toHaveBeenCalledWith(expect.objectContaining({
        error: 'wallet_usage_record_failed', receipt_id: receipt, billing_tier: tier, retry_exhausted: false,
      }))
      expect(JSON.stringify(errors.mock.calls)).not.toContain('invalid/receipt')
    } finally {
      errors.mockRestore()
    }
  })

  it('logs only validated pending IDs and a bounded reason when deferral fails', async () => {
    const env = billingEnv({
      async pendingUsage() { return [{ id: 'bill-1', requestId: 'jz-1' }, { id: 'bill-2', requestId: '../private' }] },
      async deferUsage() {
        throw Object.assign(new Error('private-receipt'), { name: makeEnv().NEWAPI_API_KEY })
      },
    })
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await handleScheduled(env, async () => new Response(null, { status: 404 }))
      expect(errors).toHaveBeenCalledTimes(2)
      for (const [id, receipt] of [['bill-1', 'jz-1'], ['bill-2', null]]) {
        expect(errors).toHaveBeenCalledWith({
          error: 'wallet_usage_defer_failed',
          usage_id: id,
          receipt_id: receipt,
          user: null,
          model_call_id: null,
          billing_tier: null,
          reason: 'rpc_error',
          retry_exhausted: false,
        })
      }
    } finally {
      errors.mockRestore()
    }
  })

  it('retries billing RPC once on transient D1 overload or runtime cancellation without retrying terminal wallet errors', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-1' })
    let admitAttempts = 0
    const admittedIds: Array<string | undefined> = []
    let recordAttempts = 0
    const env = billingEnv({
      async admit(input) {
        admitAttempts++
        admittedIds.push(input.id)
        if (admitAttempts === 1) throw new Error("The Workers runtime canceled this request because it detected that your Worker's code had hung")
        return { id: input.id ?? 'billing-retry-1' }
      },
      async recordUsage(id, requestId) {
        recordAttempts++
        expect([id, requestId]).toEqual([admittedIds[0]!, 'receipt-retry-1'])
        if (recordAttempts === 1) throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window')
      },
    })
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const ok = await handleRequest(modelPost(token), env, async () =>
        Response.json({ ok: true }, { headers: { 'x-oneapi-request-id': 'receipt-retry-1' } }))
      expect(ok.status).toBe(200)
      expect(admitAttempts).toBe(2)
      expect(admittedIds[0]).toMatch(UUID_V4_RE)
      expect(admittedIds[1]).toBe(admittedIds[0])
      expect(recordAttempts).toBe(2)
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }

    // Distinct HTTP requests get distinct server-generated admission IDs even when sharing x-storyflow-model-call-id.
    const sharedClientCallId = crypto.randomUUID()
    const perRequestAdmits: string[][] = []
    for (const attempt of ['0', '1']) {
      const seenForRequest: string[] = []
      perRequestAdmits.push(seenForRequest)
      const res = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/responses', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'x-storyflow-model-call-id': sharedClientCallId,
            'x-storyflow-attempt': attempt,
          },
          body: JSON.stringify({ model: 'gpt-5.6-sol', input: [] }),
        }),
        billingEnv({
          async admit(input) {
            expect(input.id).toMatch(UUID_V4_RE)
            expect(input.id).not.toBe(sharedClientCallId)
            seenForRequest.push(input.id!)
            if (seenForRequest.length === 1) throw new Error('Network connection lost.')
            return { id: input.id! }
          },
        }),
        async () => Response.json({ ok: true }),
      )
      expect(res.status).toBe(200)
      expect(seenForRequest).toHaveLength(2)
      expect(seenForRequest[1]).toBe(seenForRequest[0])
    }
    expect(perRequestAdmits[0]![0]).not.toBe(perRequestAdmits[1]![0])

    // Returned wallet_unavailable must not be retried at the gateway layer.
    let terminalAdmits = 0
    const denied = await handleRequest(modelPost(token), billingEnv({
      async admit() {
        terminalAdmits++
        return { code: 'wallet_unavailable' }
      },
    }), async () => { throw new Error('Should not forward') })
    expect(denied.status).toBe(503)
    expect(terminalAdmits).toBe(1)

    // Uncharged usage retries only when a receiptId guarantees idempotency.
    let unchargedWithReceipt = 0
    let unchargedWithoutReceipt = 0
    const unchargedEnv: Env = {
      ...billingEnv({
        async recordUnchargedUsage(_usage, requestId) {
          if (requestId) {
            unchargedWithReceipt++
            if (unchargedWithReceipt === 1) throw new Error('D1 DB is overloaded')
            return
          }
          unchargedWithoutReceipt++
          throw new Error('D1 DB is overloaded')
        },
      }),
    }
    const flashPost = () => new Request('https://model.storyflow.example.com/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [] }),
    })
    const r1 = await handleRequest(flashPost(), unchargedEnv, async () =>
      Response.json({ ok: true }, { headers: { 'x-oneapi-request-id': 'uncharged-ok' } }))
    const r2 = await handleRequest(flashPost(), unchargedEnv, async () => Response.json({ ok: true }))
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(unchargedWithReceipt).toBe(2)
    expect(unchargedWithoutReceipt).toBe(1)
  })

  it('collects costs and defers missing, mismatched, or failed receipts', async () => {
    const requestIds = ['settled', 'missing', 'mismatched', 'network-error', 'invalid-json', 'last', '..']
    const settled: Array<[string, string, unknown]> = []
    const deferred: string[] = []
    const lookedUp: string[] = []
    const receiptFor = (requestId: string) => ({
      request_id: requestId === 'mismatched' ? 'other-request' : requestId,
      formatted_cost: '0.003271',
    })
    const pending = new Map(requestIds.map(requestId => [`bill-${requestId}`, { id: `bill-${requestId}`, requestId }]))
    let scans = 0
    const env = billingEnv({
      async pendingUsage() {
        scans++
        return [...pending.values()]
      },
      async settleUsage(id, requestId, body) {
        settled.push([id, requestId, body])
        if (!body || typeof body !== 'object' || !('request_id' in body) || body.request_id !== requestId) return false
        pending.delete(id)
        return true
      },
      async deferUsage(id) {
        deferred.push(id)
        if (id === 'bill-network-error') throw new Error('RPC unavailable')
        pending.delete(id)
      },
    })
    await handleScheduled({ ...env, STORYFLOW_ACCESS_ENFORCEMENT: 'legacy', ACCESS_AUTHORITY: undefined }, async (request) => {
      const url = new URL(request.url)
      const id = url.pathname.split('/').at(-1) ?? ''
      expect(url.href).toBe(`https://jzapi.duanju.com/v1/chat/completions/usage/${id}`)
      expect(request.method).toBe('GET')
      expect(request.headers.get('authorization')).toBe('Bearer server-only-newapi-key')
      lookedUp.push(id)
      if (id === 'missing') return new Response(null, { status: 404 })
      if (id === 'network-error') throw new Error('Network unavailable')
      if (id === 'invalid-json') return new Response('invalid receipt')
      return Response.json(receiptFor(id))
    })
    expect(scans).toBe(2)
    expect([...pending.keys()]).toEqual(['bill-network-error'])
    expect(lookedUp.sort()).toEqual(requestIds.filter(id => id !== '..').sort())
    expect(settled.sort()).toEqual(['last', 'mismatched', 'settled'].map(id => [`bill-${id}`, id, receiptFor(id)]))
    expect(deferred.sort()).toEqual(['bill-..', 'bill-invalid-json', 'bill-mismatched', 'bill-missing', 'bill-network-error'])
  })

  it.each([
    { rows: 82, processed: 82, pages: [80, 2, 0] },
    { rows: 321, processed: 320, pages: [80, 80, 80, 80] },
  ])('drains live 80-row pages with bounded concurrency ($rows due)', async ({ rows, processed, pages }) => {
    const pending = new Map(Array.from({ length: rows }, (_, index) => {
      const id = `usage-${index}`
      return [id, { id, requestId: id }] as const
    }))
    const pageSizes: number[] = []
    let activeConnections = 0
    let peakConnections = 0
    const openConnection = () => {
      activeConnections++
      peakConnections = Math.max(peakConnections, activeConnections)
    }
    const env = billingEnv({
      async pendingUsage() {
        expect(activeConnections).toBe(0)
        const page = [...pending.values()].slice(0, 80)
        pageSizes.push(page.length)
        return page
      },
      async settleUsage(id, requestId, receipt) {
        openConnection()
        await Promise.resolve()
        activeConnections--
        expect(receipt).toEqual({ request_id: requestId })
        return pending.delete(id)
      },
      async deferUsage() { throw new Error('Unexpected deferral') },
    })
    await handleScheduled(env, async (request) => {
      openConnection()
      const requestId = request.url.split('/').at(-1)
      return new Response(new ReadableStream({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ request_id: requestId })))
          controller.close()
          activeConnections--
        },
      }))
    })
    expect(pageSizes).toEqual(pages)
    expect([...pending.keys()]).toEqual(Array.from({ length: rows - processed }, (_, index) => `usage-${processed + index}`))
    expect(peakConnections).toBe(4)
    expect(activeConnections).toBe(0)
  })

  it('leaves unqueried receipts untouched when the lookup budget expires mid-page', async () => {
    const now = spyOn(Date, 'now').mockReturnValue(1_000)
    const pending = Array.from({ length: 80 }, (_, index) => {
      const id = `usage-${index}`
      return { id, requestId: id }
    })
    const settled: string[] = []
    const deferred: string[] = []
    const lookedUp: string[] = []
    let scans = 0
    try {
      await handleScheduled(billingEnv({
        async pendingUsage() { scans++; return pending },
        async settleUsage(id) {
          settled.push(id)
          now.mockReturnValue(50_000)
          return true
        },
        async deferUsage(id) { deferred.push(id) },
      }), async (request) => {
        const id = new URL(request.url).pathname.split('/').at(-1)!
        lookedUp.push(id)
        return id === pending[0]!.id ? new Response(null, { status: 404 }) : Response.json({ request_id: id })
      })
      expect(scans).toBe(1)
      expect(lookedUp).toEqual(pending.slice(0, 4).map(({ id }) => id))
      expect(settled.sort()).toEqual(pending.slice(1, 4).map(({ id }) => id))
      expect(deferred).toEqual([pending[0]!.id])
    } finally {
      now.mockRestore()
    }
  })
})

describe('model gateway worker', () => {
  it('reports readiness only after NewAPI answers its real probe', async () => {
    const readinessRequests: Request[] = []
    const fetchStub = async (request: Request) => {
      readinessRequests.push(request)
      return Response.json({ data: [{ id: 'gpt-5.6-sol' }] })
    }
    const ready = await handleRequest(
      new Request('https://model.storyflow.example.com/ready'),
      makeEnv(),
      fetchStub,
    )
    const legacyOnly = await handleRequest(
      new Request('https://model.storyflow.example.com/ready'),
      {
        ...makeEnv(),
        STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: undefined,
        STORYFLOW_GATEWAY_JWT_SECRET: CURRENT_MODEL_SECRET,
      },
      fetchStub,
    )

    expect(ready.status).toBe(200)
    expect(await ready.json()).toEqual({ status: 'ready' })
    expect(readinessRequests.map(request => request.url)).toEqual(['https://jzapi.duanju.com/v1/models'])
    expect(readinessRequests[0]?.headers.get('authorization')).toBe('Bearer server-only-newapi-key')
    expect(legacyOnly.status).toBe(503)
    expect(await legacyOnly.json()).toEqual({
      status: 'not_ready',
      code: 'configuration_invalid',
    })
  })

  it('fails readiness when NewAPI is unavailable', async () => {
    const dependencyUnavailable = await handleRequest(
      new Request('https://model.storyflow.example.com/ready'),
      makeEnv(),
      async () => Response.json({ status: 'not_ready' }, { status: 503 }),
    )

    expect(dependencyUnavailable.status).toBe(503)
    expect(await dependencyUnavailable.json()).toEqual({
      status: 'not_ready',
      code: 'dependency_unavailable',
    })
  })

  it('negotiates SDK access errors while retaining the legacy HTTP shape', async () => {
    for (const format of [undefined, 'sdk-v1']) {
      const response = await handleRequest(new Request('https://model.storyflow.example.com/v1/responses', {
        method: 'POST', headers: format ? { 'x-storyflow-error-format': format } : {},
      }), { ...makeEnv(), STORYFLOW_ACCESS_ENFORCEMENT: 'required' }, async () => { throw new Error('Must not contact upstream') })
      expect(response.status).toBe(401)
      const body = await response.json() as Record<string, unknown>
      expect(body.reason).toBe('token_missing')
      if (format) expect(body.error).toMatchObject({ message: 'Authentication required', reason: 'token_missing', stage: 'model', correlation_id: body.correlation_id })
      else expect(body.error).toBe('Authentication required')
    }
  })

  it('exposes the authenticated managed model catalog with total context windows', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    const health = await handleRequest(
      new Request('https://model.storyflow.example.com/health'),
      makeEnv(),
    )
    const catalog = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/models', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(),
      async (request) => {
        const pathname = new URL(request.url).pathname
        if (pathname === '/api/status') {
          expect(request.headers.get('authorization')).toBeNull()
          return Response.json({
            success: true,
            data: {
              quota_display_type: 'CUSTOM',
              custom_currency_exchange_rate: 125,
              quota_per_unit: 500_000,
            },
          })
        }
        if (pathname === '/api/pricing') {
          expect(request.headers.get('authorization')).toBeNull()
          return Response.json({
            success: true,
            group_ratio: { default: 0.5, genai: 0.5 },
            data: [
              {
                model_name: 'gpt-5.6-sol',
                quota_type: 0,
                model_ratio: 37.5,
                completion_ratio: 8,
                enable_groups: ['default', 'genai'],
                billing_mode: 'tiered_expr',
                billing_expr: 'len <= 272000 ? tier("第1档", p * 4 + c * 20) : tier("第2档", p * 8 + c * 30)',
              },
              {
                model_name: 'claude-sonnet-5',
                quota_type: 0,
                model_ratio: 1.5,
                completion_ratio: 5,
                enable_groups: ['default', 'genai'],
              },
              {
                model_name: 'deepseek-v4-flash',
                quota_type: 0,
                model_ratio: 0.32,
                completion_ratio: 2,
                enable_groups: ['default'],
              },
            ],
          })
        }
        expect(request.url).toBe('https://jzapi.duanju.com/v1/models')
        expect(request.headers.get('authorization')).toBe('Bearer server-only-newapi-key')
        return Response.json({
          object: 'list',
          data: [
            { id: 'gemini-3.6-flash' },
            { id: 'gemini-3.6-pro-preview' },
            { id: 'unmanaged-model' },
          ],
        })
      },
    )
    const wrongChatMethod = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/responses'),
      makeEnv(),
    )
    const wrongCatalogMethod = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/models', {
        method: 'POST',
      }),
      makeEnv(),
    )

    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: 'ok' })
    expect(catalog.status).toBe(200)
    const catalogBody = await catalog.json() as { object: string; data: Array<Record<string, unknown>> }
    expect(catalogBody.object).toBe('list')
    expect(catalogBody.data.find(model => model.id === 'gpt-5.6-sol')?.fallback_capabilities)
      .toEqual({ maxOutputTokens: 115_200, tools: true, structuredOutput: 'prompt' })
    expect(catalogBody.data.find(model => model.id === 'claude-sonnet-5')?.fallback_capabilities)
      .toEqual({ maxOutputTokens: 115_200, tools: true, structuredOutput: 'prompt' })
    expect(catalogBody.data.find(model => model.id === 'gemini-3.8-flash')?.fallback_capabilities)
      .toEqual({ maxOutputTokens: 58_982, tools: true, structuredOutput: 'prompt' })
    expect(catalogBody.data.find(model => model.id === 'deepseek-v4-flash')?.fallback_capabilities)
      .toEqual({ maxOutputTokens: 345_600, tools: true, structuredOutput: 'prompt' })
    expect(catalogBody.data.map(model => model.id)).toEqual([
      'gpt-5.6-sol', 'claude-sonnet-5', 'gemini-3.8-flash',
      'deepseek-v4-pro', 'deepseek-v4-flash', 'gemini-3.6-pro-preview',
    ])
    expect(catalogBody.data.find(model => model.id === 'gpt-5.6-sol')).toMatchObject({
      short_name: 'GPT', context_window: 262_144, api: 'openai-responses',
      pricing: { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 125, outputPerMillion: 625, tiered: true },
    })
    expect(catalogBody.data.find(model => model.id === 'claude-sonnet-5')?.pricing).toEqual({
      currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 93.75, outputPerMillion: 468.75,
    })
    expect(catalogBody.data.find(model => model.id === 'deepseek-v4-flash')?.pricing).toBeUndefined()
    expect(catalogBody.data.find(model => model.id === 'deepseek-v4-flash')?.name).toBe('DeepSeek V4.1 Flash')
    expect(catalogBody.data.find(model => model.id === 'gemini-3.8-flash')).toMatchObject({
      name: 'Gemini 3.8 Flash', supports_thinking: true,
      thinking_level_map: { off: null, medium: 'medium', xhigh: null },
    })
    expect(wrongChatMethod.status).toBe(405)
    expect(wrongChatMethod.headers.get('allow')).toBe('POST')
    expect(wrongCatalogMethod.status).toBe(405)
    expect(wrongCatalogMethod.headers.get('allow')).toBe('GET')
  })

  it('falls back to the built-in catalog when the upstream catalog times out after five seconds', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    await Promise.all([undefined, '3'].map(async (version) => {
      let upstreamSignal: AbortSignal | undefined
      const startedAt = performance.now()
      const response = await handleRequest(new Request('https://model.storyflow.example.com/v1/models', {
        headers: { Authorization: `Bearer ${token}`, ...(version ? { 'x-storyflow-model-catalog-version': version } : {}) },
      }), makeEnv(), async (request) => {
        if (new URL(request.url).pathname === '/v1/models') upstreamSignal = request.signal
        return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
        })
      })
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(4_900)
      expect(upstreamSignal?.aborted).toBe(true)
      expect(upstreamSignal?.reason.name).toBe('TimeoutError')
      expect(response.status).toBe(200)
      const body = await response.json() as { object: string; data: Array<{ id: string }> }
      expect(body.object).toBe('list')
      expect(body.data.map(model => model.id)).toEqual(
        MANAGED_MODEL_CATALOG.filter(model => !model.minimumCatalogVersion || version === '3').map(model => model.id),
      )
    }))
  }, 10_000)

  it('does not hold the catalog for the full upstream timeout when only pricing stalls', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    const pricingSignals: AbortSignal[] = []
    const startedAt = performance.now()
    const response = await handleRequest(new Request('https://model.storyflow.example.com/v1/models', {
      headers: { Authorization: `Bearer ${token}`, 'x-storyflow-model-catalog-version': '3' },
    }), makeEnv(), async (request) => {
      const pathname = new URL(request.url).pathname
      if (pathname === '/v1/models') return Response.json({ data: [{ id: 'claude-sonnet-5' }] })
      pricingSignals.push(request.signal)
      return new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
      })
    })
    const elapsedMs = performance.now() - startedAt

    expect(elapsedMs).toBeGreaterThanOrEqual(1_400)
    expect(elapsedMs).toBeLessThan(3_000)
    expect(pricingSignals).toHaveLength(2)
    for (const signal of pricingSignals) expect(signal.reason?.name).toBe('TimeoutError')
    expect(response.status).toBe(200)
    const body = await response.json() as { data: Array<{ id: string; pricing?: unknown }> }
    expect(body.data.map(model => model.id)).toEqual(
      MANAGED_MODEL_CATALOG.filter(model => !model.minimumCatalogVersion || model.minimumCatalogVersion <= 3).map(model => model.id),
    )
    expect(body.data.every(model => model.pricing === undefined)).toBe(true)
  }, 10_000)

  it('omits pricing for a model whose upstream ratio overflows instead of serializing null', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    const response = await handleRequest(new Request('https://model.storyflow.example.com/v1/models', {
      headers: { Authorization: `Bearer ${token}`, 'x-storyflow-model-catalog-version': '3' },
    }), makeEnv(), async (request) => {
      const pathname = new URL(request.url).pathname
      if (pathname === '/api/status') {
        return Response.json({ data: { quota_display_type: 'CUSTOM', custom_currency_exchange_rate: 125, quota_per_unit: 500_000 } })
      }
      if (pathname === '/api/pricing') {
        return Response.json({
          group_ratio: { default: 0.5 },
          data: [
            { model_name: 'claude-sonnet-5', quota_type: 0, model_ratio: 1.5, completion_ratio: 5, enable_groups: ['default'] },
            { model_name: 'claude-opus-5-5', quota_type: 0, model_ratio: 1e308, completion_ratio: 5, enable_groups: ['default'] },
            {
              model_name: 'gpt-6.1-sol',
              quota_type: 0,
              model_ratio: 37.5,
              completion_ratio: 2,
              enable_groups: ['default'],
              billing_mode: 'tiered_expr',
              billing_expr: 'tier("base", p * 1e308 + c * 10)',
            },
          ],
        })
      }
      return Response.json({ data: [{ id: 'claude-sonnet-5' }, { id: 'claude-opus-5-5' }, { id: 'gpt-6.1-sol' }] })
    })

    expect(response.status).toBe(200)
    const body = await response.json() as { data: Array<Record<string, unknown>> }
    for (const model of body.data) {
      if ('pricing' in model) expect(JSON.stringify(model.pricing)).not.toContain('null')
    }
    const byId = new Map(body.data.map(model => [model.id, model]))
    expect(byId.get('claude-sonnet-5')?.pricing).toEqual({
      currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 93.75, outputPerMillion: 468.75,
    })
    expect(byId.has('claude-opus-5-5')).toBe(true)
    expect(byId.has('gpt-6.1-sol')).toBe(true)
    expect('pricing' in byId.get('claude-opus-5-5')!).toBe(false)
    expect('pricing' in byId.get('gpt-6.1-sol')!).toBe(false)
  })

  it('advertises Astra and Hydrogen in v3 and preserves the legacy and v2 catalogs', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    const get = async (version?: string) => {
      const response = await handleRequest(new Request('https://model.storyflow.example.com/v1/models', {
        headers: { Authorization: `Bearer ${token}`, ...(version ? { 'x-storyflow-model-catalog-version': version } : {}) },
      }), makeEnv(), async () => Response.json({ data: [{ id: 'gemini-4-hydrogen' }] }))
      expect(response.status).toBe(200)
      return (await response.json() as { data: Array<{ id: string }> }).data.map(model => model.id)
    }
    const legacy = ['gpt-5.6-sol', 'claude-sonnet-5', 'gemini-3.8-flash', 'deepseek-v4-pro', 'deepseek-v4-flash']
    expect(await get()).toEqual(legacy)
    expect(await get('1')).toEqual(legacy)
    expect(await get('99')).toEqual(legacy)
    const v2 = [
      'gpt-6.1-sol', 'gpt-5.6-sol', 'claude-sonnet-5', 'claude-opus-5-5',
      'gemini-3.8-flash', 'gemini-4-argon', 'deepseek-v4-pro', 'deepseek-v4-flash',
    ]
    expect(await get('2')).toEqual(v2)
    expect(await get('3')).toEqual([
      ...v2.slice(0, 1), 'gpt-6.3-astra', ...v2.slice(1, 6), 'gemini-4-hydrogen', ...v2.slice(6),
    ])
  })

  it('declares the DeepSeek thinking dialect to v4 clients only, keeping older records unchanged', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    const get = async (version?: string) => {
      const response = await handleRequest(new Request('https://model.storyflow.example.com/v1/models', {
        headers: { Authorization: `Bearer ${token}`, ...(version ? { 'x-storyflow-model-catalog-version': version } : {}) },
      }), makeEnv(), async () => Response.json({ data: [{ id: 'gemini-4-hydrogen' }] }))
      expect(response.status).toBe(200)
      return (await response.json() as { data: Array<Record<string, unknown> & { id: string; name: string }> }).data
    }
    const deepseek = MANAGED_MODEL_CATALOG.filter(model => model.shortName === 'DeepSeek')
    expect(deepseek).toHaveLength(2)
    for (const version of [undefined, '1', '2', '3']) {
      const entries = (await get(version)).filter(model => model.name.startsWith('DeepSeek'))
      expect(entries.map(model => model.id)).toEqual(deepseek.map(model => model.id))
      for (const entry of entries) {
        expect(entry.supports_thinking).toBe(false)
        expect(entry).not.toHaveProperty('thinking_level_map')
        expect(entry).not.toHaveProperty('thinking_format')
      }
    }
    expect(MANAGED_MODEL_CATALOG_VERSION).toBe('4')
    const v4 = await get(MANAGED_MODEL_CATALOG_VERSION)
    expect(v4.map(model => model.id)).toEqual((await get('3')).map(model => model.id))
    for (const model of deepseek) {
      expect(v4.find(entry => entry.id === model.id)).toMatchObject({
        supports_thinking: true, thinking_format: 'deepseek', thinking_level_map: model.thinkingLevelMap,
      })
    }
    expect(v4.filter(entry => 'thinking_format' in entry).map(entry => entry.id)).toEqual(deepseek.map(model => model.id))
  })

  it('rejects missing or invalid model access tokens before calling NewAPI', async () => {
    let upstreamCalls = 0
    const fetchStub = async () => {
      upstreamCalls += 1
      return new Response('unexpected')
    }

    const missing = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/responses', {
        method: 'POST',
      }),
      makeEnv(),
      fetchStub,
    )
    const cloudflareHeaderOnly = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/responses', {
        method: 'POST',
        headers: { 'cf-aig-authorization': 'Bearer legacy-token' },
      }),
      makeEnv(),
      fetchStub,
    )
    const invalid = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/responses', {
        method: 'POST',
        headers: { Authorization: 'Bearer invalid-token' },
      }),
      makeEnv(),
      fetchStub,
    )

    expect(missing.status).toBe(401)
    expect(cloudflareHeaderOnly.status).toBe(401)
    expect(invalid.status).toBe(401)
    expect(await missing.json()).toEqual({
      error: 'Invalid model access token',
      code: 'model_access_token_invalid',
    })
    expect(await cloudflareHeaderOnly.json()).toEqual({
      error: 'Invalid model access token',
      code: 'model_access_token_invalid',
    })
    expect(await invalid.json()).toEqual({
      error: 'Invalid model access token',
      code: 'model_access_token_invalid',
    })
    expect(upstreamCalls).toBe(0)
  })

  it('keeps v0.13 Catalog reads working during the desktop migration', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, {
      scopes: ['catalog:read'],
    })
    const response = await handleRequest(
      new Request('https://model.storyflow.example.com/v2/catalog/sources', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(),
      async request => {
        expect(request.url).toBe('https://storyflow-catalog-origin.zjding.com/v2/catalog/sources')
        expect(request.headers.get('x-storyflow-origin-token')).toBe('server-only-catalog-token')
        expect(request.headers.get('authorization')).toBeNull()
        return Response.json({ version: 2, sources: [{ id: 'hongguo' }] })
      },
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ version: 2, sources: [{ id: 'hongguo' }] })
  })

  it('rejects expired, unscoped, and unknown-tier tokens', async () => {
    const now = Math.floor(Date.now() / 1000)
    const expiredToken = await signTestJwt('broker-signing-secret', { exp: now - 1 })
    const unscopedToken = await signTestJwt('broker-signing-secret', { scopes: ['profile:read'] })
    const unknownTierToken = await signTestJwt('broker-signing-secret', { model_tier: 'admin' })

    const requestWith = (token: string) => new Request(
      'https://model.storyflow.example.com/v1/responses',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: [] }),
      },
    )

    const expired = await handleRequest(requestWith(expiredToken), makeEnv())
    const unscoped = await handleRequest(requestWith(unscopedToken), makeEnv())
    const unknownTier = await handleRequest(requestWith(unknownTierToken), makeEnv())

    expect(expired.status).toBe(401)
    expect(await expired.json()).toEqual({
      error: 'Invalid model access token',
      code: 'model_access_token_invalid',
    })
    expect(unscoped.status).toBe(403)
    expect(unknownTier.status).toBe(403)
  })

  it('accepts current and previous keyed tokens but rejects missing or unknown key IDs', async () => {
    const requestWith = (token: string) => new Request(
      'https://model.storyflow.example.com/v1/responses',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: [] }),
      },
    )
    const fetchStub = async () => Response.json({ ok: true })

    const current = await handleRequest(
      requestWith(await signTestJwt(CURRENT_MODEL_SECRET)),
      makeEnv(),
      fetchStub,
    )
    const previous = await handleRequest(
      requestWith(await signTestJwt(PREVIOUS_MODEL_SECRET, {}, PREVIOUS_MODEL_KEY_ID)),
      makeEnv(),
      fetchStub,
    )
    const noKid = await handleRequest(
      requestWith(await signTestJwt(CURRENT_MODEL_SECRET, {}, null)),
      makeEnv(),
      fetchStub,
    )
    const unknown = await handleRequest(
      requestWith(await signTestJwt(CURRENT_MODEL_SECRET, {}, 'unknown-key')),
      makeEnv(),
      fetchStub,
    )

    expect(current.status).toBe(200)
    expect(previous.status).toBe(200)
    expect(noKid.status).toBe(401)
    expect(unknown.status).toBe(401)
    expect(await unknown.json()).toEqual({
      error: 'Invalid model access token',
      code: 'model_access_token_invalid',
    })
  })

  it('maps standard and pro tokens to the same server-side NewAPI credential', async () => {
    for (const tier of ['standard', 'pro'] as const) {
      const token = await signTestJwt('broker-signing-secret', { model_tier: tier })
      let upstreamRequest: Request | null = null

      const response = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/responses?debug=1', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'text/event-stream',
            'Content-Type': 'application/json',
            Cookie: 'must-not-forward=1',
            'X-Untrusted-Header': 'must-not-forward',
          },
          body: JSON.stringify({ model: 'gpt-5.6-sol', input: [], stream: true }),
        }),
        makeEnv(),
        async (request) => {
          upstreamRequest = request
          return new Response('data: {"ok":true}\n\n', {
            headers: { 'Content-Type': 'text/event-stream' },
          })
        },
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('text/event-stream')
      expect(await response.text()).toBe('data: {"ok":true}\n\n')
      expect(upstreamRequest?.url).toBe('https://jzapi.duanju.com/v1/responses?debug=1')
      expect(upstreamRequest?.headers.get('authorization')).toBe('Bearer server-only-newapi-key')
      expect(upstreamRequest?.headers.get('accept')).toBe('text/event-stream')
      expect(upstreamRequest?.headers.get('content-type')).toBe('application/json')
      expect(upstreamRequest?.headers.get('cookie')).toBeNull()
      expect(upstreamRequest?.headers.get('x-untrusted-header')).toBeNull()
    }
  })

  it('routes DeepSeek through native Chat Completions', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    let upstreamUrl = ''

    const response = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [] }),
      }),
      makeEnv(),
      async (request) => {
        upstreamUrl = request.url
        return Response.json({ ok: true })
      },
    )

    expect(response.status).toBe(200)
    expect(upstreamUrl).toBe('https://jzapi.duanju.com/v1/chat/completions')
  })

  it('rejects a managed model sent through the wrong protocol', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    let upstreamCalls = 0

    const response = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/responses', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'deepseek-v4-flash', input: [] }),
      }),
      makeEnv(),
      async () => {
        upstreamCalls += 1
        return Response.json({ unexpected: true })
      },
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'model_not_allowed' })
    expect(upstreamCalls).toBe(0)
  })

  it('proxies native Anthropic Messages and streaming Gemini chat routes', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    const upstreamRequests: Request[] = []
    const fetchStub = async (request: Request) => {
      upstreamRequests.push(request)
      return Response.json({ ok: true })
    }

    const anthropic = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': token,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'tools-2024-04-04',
        },
        body: JSON.stringify({ model: 'claude-sonnet-5', messages: [] }),
      }),
      makeEnv(),
      fetchStub,
    )
    const gemini = await handleRequest(
      new Request(
        'https://model.storyflow.example.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({ contents: [] }),
        },
      ),
      makeEnv(),
      fetchStub,
    )

    expect(anthropic.status).toBe(200)
    expect(upstreamRequests[0]?.url).toBe('https://jzapi.duanju.com/v1/messages')
    expect(upstreamRequests[0]?.headers.get('x-api-key')).toBe('server-only-newapi-key')
    expect(upstreamRequests[0]?.headers.get('anthropic-version')).toBe('2023-06-01')
    expect(upstreamRequests[0]?.headers.get('anthropic-beta')).toBe('tools-2024-04-04')
    expect(gemini.status).toBe(200)
    expect(upstreamRequests[1]?.url).toBe(
      'https://jzapi.duanju.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
    )
    expect(upstreamRequests[1]?.headers.get('x-goog-api-key')).toBe('server-only-newapi-key')
  })

  it.each(['gemini-4-argon', 'gemini-4-hydrogen'])('routes %s with the exact model ID and existing GenAI credentials', async modelId => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    for (const action of ['generateContent', 'streamGenerateContent?alt=sse']) {
      let forwarded: Request | undefined
      const response = await handleRequest(
        new Request(`https://model.storyflow.example.com/v1beta/models/${modelId}:${action}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
        }),
        makeEnv(),
        async request => { forwarded = request; return Response.json({ ok: true }) },
      )
      expect(response.status).toBe(200)
      expect(forwarded?.url).toBe(`https://jzapi.duanju.com/v1beta/models/${modelId}:${action}`)
      expect(forwarded?.headers.get('x-goog-api-key')).toBe('server-only-newapi-key')
      expect(await forwarded?.json()).toEqual({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] })
    }
  })

  it('proxies only the approved native Gemini video route with isolated credentials', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, {
      scopes: ['model:chat', 'model:video'],
    })
    let upstreamRequest: Request | null = null
    const response = await handleRequest(
      new Request(
        'https://model.storyflow.example.com/v1beta/models/gemini-3.1-flash-lite:generateContent',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-client': 'google-genai-sdk/1.52.0',
            'x-goog-api-key': token,
            Authorization: 'Bearer must-not-forward',
          },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }] }),
        },
      ),
      makeEnv(),
      async (request) => {
        upstreamRequest = request
        return Response.json({ candidates: [] })
      },
    )

    expect(response.status).toBe(200)
    expect(upstreamRequest?.url).toBe(
      'https://jzapi.duanju.com/v1beta/models/gemini-3.1-flash-lite:generateContent',
    )
    expect(upstreamRequest?.headers.get('x-goog-api-key')).toBe('server-only-newapi-key')
    expect(upstreamRequest?.headers.get('x-goog-api-client')).toBe('google-genai-sdk/1.52.0')
    expect(upstreamRequest?.headers.get('authorization')).toBeNull()
    expect([...upstreamRequest!.headers.values()].join(' ')).not.toContain(token)
  })

  it('rejects unscoped, unapproved, and Files API Gemini requests', async () => {
    let upstreamCalls = 0
    const chatOnlyToken = await signTestJwt(CURRENT_MODEL_SECRET)
    const videoToken = await signTestJwt(CURRENT_MODEL_SECRET, {
      scopes: ['model:chat', 'model:video'],
    })
    const request = (path: string, token: string) => new Request(
      `https://model.storyflow.example.com${path}`,
      {
        method: 'POST',
        headers: { 'x-goog-api-key': token },
        body: '{}',
      },
    )
    const fetchStub = async () => {
      upstreamCalls += 1
      return Response.json({ unexpected: true })
    }

    const unscoped = await handleRequest(
      request('/v1beta/models/gemini-3.1-flash-lite:generateContent', chatOnlyToken),
      makeEnv(),
      fetchStub,
    )
    const unapproved = await handleRequest(
      request('/v1beta/models/gemini-unapproved:generateContent', videoToken),
      makeEnv(),
      fetchStub,
    )
    const files = await handleRequest(
      request('/v1beta/files', videoToken),
      makeEnv(),
      fetchStub,
    )
    const catalog = await handleRequest(
      new Request('https://model.storyflow.example.com/v2/rankings', {
        headers: { Authorization: `Bearer ${videoToken}` },
      }),
      makeEnv(),
      fetchStub,
    )

    expect(unscoped.status).toBe(403)
    expect(unapproved.status).toBe(403)
    expect(await unapproved.json()).toMatchObject({ code: 'model_not_allowed' })
    expect(files.status).toBe(404)
    expect(catalog.status).toBe(403)
    expect(upstreamCalls).toBe(0)
  })

  it('fails closed when NewAPI configuration or the upstream is unavailable', async () => {
    const token = await signTestJwt('broker-signing-secret')
    const requestWithToken = () => new Request(
      'https://model.storyflow.example.com/v1/responses',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: [] }),
      },
    )

    const missingConfig = await handleRequest(
      requestWithToken(),
      { ...makeEnv(), NEWAPI_API_KEY: undefined },
    )
    const unavailable = await handleRequest(
      requestWithToken(),
      makeEnv(),
      async () => {
        throw new Error('network down')
      },
    )

    expect(missingConfig.status).toBe(503)
    expect(unavailable.status).toBe(502)
  })

  it('does not misclassify upstream service authentication failures as client token failures', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET)
    const response = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/responses', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: [] }),
      }),
      makeEnv(),
      async () => Response.json(
        { error: 'server credential rejected' },
        { status: 401 },
      ),
    )

    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({
      retryable: false,
      scope: 'upstream_access',
      upstream_status: 401,
      error: 'Model provider authentication failed',
      code: 'upstream_auth_failed',
    })
  })

  it('normalizes an empty upstream 400 into a structured gateway failure', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})

    try {
      const token = await signTestJwt(CURRENT_MODEL_SECRET)
      const response = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/responses', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'x-storyflow-model-call-id': 'not-a-uuid',
            'x-storyflow-attempt': '999',
          },
          body: JSON.stringify({ model: 'gpt-5.6-sol', input: [] }),
        }),
        makeEnv(),
        async () => new Response(null, {
          status: 400,
          headers: { 'cf-ray': 'empty-400-ray' },
        }),
      )

      expect(response.status).toBe(502)
      expect(await response.json()).toMatchObject({
        error: {
          message: 'Model provider rejected the request without an error body',
          type: 'upstream_error',
          code: 'upstream_empty_response',
        },
      })
      expect(errorSpy.mock.calls[0]?.[0]).toMatchObject({
        stage: 'upstream',
        upstream_status: 400,
        upstream_ray: 'empty-400-ray',
      })
      expect(errorSpy.mock.calls[0]?.[0]).not.toHaveProperty('model_call_id')
      expect(errorSpy.mock.calls[0]?.[0]).not.toHaveProperty('attempt')
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('normalizes an upstream HTML error without reading successful response streams', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})

    try {
      const token = await signTestJwt(CURRENT_MODEL_SECRET)
      const response = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [] }),
        }),
        makeEnv(),
        async () => new Response(
          '<html><head><title>400 Bad Request</title></head><body><center>alb</center></body></html>',
          {
            status: 400,
            headers: {
              'content-type': 'text/html',
              'cf-ray': 'upstream-alb-ray',
            },
          },
        ),
      )

      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: {
          message: 'Upstream gateway returned an unexpected HTML response',
          type: 'upstream_error',
          code: 'upstream_html_response',
        },
      })
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy.mock.calls[0]?.[0]).toMatchObject({
        stage: 'upstream',
        upstream_status: 400,
        upstream_ray: 'upstream-alb-ray',
      })
    } finally {
      errorSpy.mockRestore()
    }
  })

  it.each([520, 525])('logs upstream %i with correlation fields but without request content or credentials', async (upstreamStatus) => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})

    try {
      const token = await signTestJwt(CURRENT_MODEL_SECRET, {
        sub: 'feishu:ou_debug',
        user_name: '飞书用户',
      })
      const response = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/responses', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'cf-ray': 'incoming-request-ray',
            'x-storyflow-model-call-id': '4f4666b0-d5b8-4d5b-9c87-9c58f829f9d4',
            'x-storyflow-attempt': '1',
          },
          body: JSON.stringify({
            model: 'gpt-5.6-sol',
            input: [{ role: 'user', content: 'private prompt content' }],
          }),
        }),
        makeEnv(),
        async () => new Response(`error code: ${upstreamStatus}`, {
          status: upstreamStatus,
          headers: { 'cf-ray': 'upstream-request-ray', 'x-oneapi-request-id': 'req-error' },
        }),
      )

      expect(response.status).toBe(502)
      expect(await response.json()).toMatchObject({
        code: 'upstream_origin_error',
        upstream_status: upstreamStatus,
        error: { code: 'upstream_origin_error', upstream_status: upstreamStatus, retryable: true },
      })
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy.mock.calls[0]?.[0]).toMatchObject({
        stage: 'upstream',
        upstream_status: upstreamStatus,
        upstream_code: 'upstream_origin_error',
        upstream_ray: 'upstream-request-ray',
        upstream_request_id: 'req-error',
        user: 'feishu:ou_debug',
        user_name: '飞书用户',
        model_call_id: '4f4666b0-d5b8-4d5b-9c87-9c58f829f9d4',
        attempt: 1,
        model: 'gpt-5.6-sol',
        api: 'openai-responses',
        duration_ms: expect.any(Number),
      })
      expect(Object.keys(errorSpy.mock.calls[0]?.[0] as object).sort()).toEqual([
        'admit_ms',
        'api',
        'attempt',
        'auth_ms',
        'billing_tier',
        'body_parse_ms',
        'duration_ms',
        'gateway_overhead_ms',
        'jwt_ms',
        'model',
        'model_call_id',
        'phase',
        'record_usage_ms',
        'retryable',
        'stage',
        'status',
        'upstream_code',
        'upstream_headers_ms',
        'upstream_ray',
        'upstream_request_id',
        'upstream_status',
        'user',
        'user_name',
      ])

      const logged = JSON.stringify(errorSpy.mock.calls[0]?.[0])
      expect(logged).not.toContain('private prompt content')
      expect(logged).not.toContain(CURRENT_MODEL_SECRET)
      expect(logged).not.toContain('server-only-newapi-key')
      expect(logged).not.toContain('error code:')
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('logs invalid encrypted reasoning as a permanent upstream code without the error body', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})

    try {
      const token = await signTestJwt(CURRENT_MODEL_SECRET, {
        sub: 'feishu:ou_debug',
        user_name: '飞书用户',
      })
      const response = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/responses', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'gpt-5.6-sol',
            input: [{ role: 'user', content: 'private prompt content' }],
          }),
        }),
        makeEnv(),
        async () => Response.json(
          { error: { message: 'ENCRYPTED CONTEXT DETAIL', code: 'invalid_encrypted_content' } },
          { status: 400 },
        ),
      )

      expect(response.status).toBe(400)
      expect(response.headers.get('x-should-retry')).toBe('false')
      expect(await response.json()).toMatchObject({
        upstream_code: 'invalid_encrypted_content',
        scope: 'upstream_request',
        retryable: false,
      })
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy.mock.calls[0]?.[0]).toMatchObject({
        stage: 'upstream',
        upstream_status: 400,
        upstream_code: 'invalid_encrypted_content',
        retryable: false,
      })
      const logged = JSON.stringify(errorSpy.mock.calls[0]?.[0])
      expect(logged).not.toContain('ENCRYPTED CONTEXT DETAIL')
      expect(logged).not.toContain('private prompt content')
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('handles 10 concurrent 10 MB requests without OOM and blocks duplicate-model smuggling', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'session-10mb' })
    const TEN_MB = 10 * 1024 * 1024
    const padding = 'x'.repeat(TEN_MB)
    const validBodyModelFirst = `{"model":"gpt-5.6-sol","input":[{"role":"user","content":"${padding}"}]}`
    const validBodyModelLast = `{"input":[{"role":"user","content":"${padding}"}],"model":"gpt-5.6-sol"}`
    const smuggledBody = `{"model":"deepseek-v4-flash","messages":[{"role":"user","content":"${padding}"}],"\\u006dodel":"gpt-6.1-sol"}`

    const forwardedSizes: number[] = []
    const fetchStub = async (upstream: Request) => {
      let bytes = 0
      const reader = upstream.body?.getReader()
      if (reader) {
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            bytes += value.byteLength
          }
        } finally {
          reader.releaseLock()
        }
      }
      forwardedSizes.push(bytes)
      return Response.json({ ok: true })
    }

    const validResponses = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        handleRequest(
          new Request('https://model.storyflow.example.com/v1/responses', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: index % 2 === 0 ? validBodyModelFirst : validBodyModelLast,
          }),
          makeEnv(),
          fetchStub,
        ),
      ),
    )

    expect(validResponses.map(r => r.status)).toEqual(Array(10).fill(200))
    expect(forwardedSizes.length).toBe(10)
    for (const size of forwardedSizes) {
      expect(size).toBeGreaterThan(TEN_MB)
    }

    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    let smuggledUpstreamCalls = 0
    try {
      const smuggled = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: smuggledBody,
        }),
        makeEnv(),
        async () => {
          smuggledUpstreamCalls += 1
          return Response.json({ ok: true })
        },
      )
      expect(smuggled.status).toBe(403)
      expect(await smuggled.json()).toMatchObject({ code: 'model_not_allowed' })
      expect(smuggledUpstreamCalls).toBe(0)
      expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({
        event: 'model_request_rejected',
        reason: 'duplicate_model_key',
        user: 'neon:neon_user_123',
      }))
    } finally {
      warnSpy.mockRestore()
    }
  }, 30_000)

  it('observes per-user rate limits in log-only mode without blocking requests or failing closed', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sub: 'feishu:ou_burst', user_name: 'Burst User' })
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    const keys: string[] = []
    let upstreamCalls = 0

    try {
      const envWouldLimit: Env = {
        ...makeEnv(),
        MODEL_RATE_LIMITER: {
          async limit(input) {
            keys.push(input.key)
            return { success: false }
          },
        },
      }
      const res1 = await handleRequest(modelPost(token), envWouldLimit, async () => {
        upstreamCalls += 1
        return Response.json({ ok: true })
      })
      expect(res1.status).toBe(200)
      expect(upstreamCalls).toBe(1)
      expect(keys).toEqual(['feishu:ou_burst:model'])
      expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({
        event: 'model_rate_limit_observed',
        mode: 'observe',
        action: 'would_limit',
        user: 'feishu:ou_burst',
        user_name: 'Burst User',
        model: 'gpt-5.6-sol',
        api: 'openai-responses',
      }))

      // Limiter failures must fail open in observe-only mode.
      const envBrokenLimiter: Env = {
        ...makeEnv(),
        MODEL_RATE_LIMITER: {
          async limit() {
            throw new Error('rate limiter unavailable')
          },
        },
      }
      const res2 = await handleRequest(modelPost(token), envBrokenLimiter, async () => {
        upstreamCalls += 1
        return Response.json({ ok: true })
      })
      expect(res2.status).toBe(200)
      expect(upstreamCalls).toBe(2)
      expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({
        event: 'model_rate_limit_error',
        mode: 'observe',
        user: 'feishu:ou_burst',
        model: 'gpt-5.6-sol',
      }))
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('binds MODEL_RATE_LIMITER in local workerd and keeps forwarding past the observation threshold', async () => {
    const config = Bun.TOML.parse(await Bun.file(join(import.meta.dir, '../wrangler.toml')).text()) as {
      ratelimits: Array<{ name: string; namespace_id: string; simple: { limit: number; period: number } }>
    }
    const limiter = config.ratelimits.find(entry => entry.name === 'MODEL_RATE_LIMITER')
    expect(limiter).toBeDefined()
    expect(limiter?.namespace_id).toBe('19004')

    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sub: 'feishu:ou_workerd' })
    const bundle = await build({
      entryPoints: [join(import.meta.dir, 'index.ts')],
      bundle: true,
      platform: 'neutral',
      format: 'esm',
      write: false,
    })
    const script = `
      import { Miniflare } from ${JSON.stringify(pathToFileURL(require.resolve('miniflare')).href)};
      let upstreamCalls = 0;
      const mf = new Miniflare({
        workers: [
          {
            name: 'model',
            modules: true,
            script: ${JSON.stringify(bundle.outputFiles[0]!.text)},
            compatibilityDate: '2026-05-28',
            bindings: {
              STORYFLOW_ACCESS_ENFORCEMENT: 'legacy',
              STORYFLOW_GATEWAY_JWT_CURRENT_KEY_ID: ${JSON.stringify(CURRENT_MODEL_KEY_ID)},
              STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: ${JSON.stringify(CURRENT_MODEL_SECRET)},
              STORYFLOW_GATEWAY_JWT_AUDIENCE: 'storyflow-model-gateway',
              NEWAPI_API_KEY: 'server-only-newapi-key',
              NEWAPI_UPSTREAM_BASE_URL: 'https://upstream.test',
            },
            serviceBindings: {
              BILLING_AUTHORITY: { name: 'billing', entrypoint: 'BillingAuthority' },
            },
            ratelimits: {
              MODEL_RATE_LIMITER: { namespace_id: ${JSON.stringify(limiter!.namespace_id)}, simple: { limit: 2, period: 60 } },
            },
            outboundService: () => {
              upstreamCalls += 1;
              return Response.json({ ok: true });
            },
          },
          {
            name: 'billing',
            modules: true,
            compatibilityDate: '2026-05-28',
            script: \`import { WorkerEntrypoint } from 'cloudflare:workers';
              export class BillingAuthority extends WorkerEntrypoint {
                ready() { return true }
                admit() { return { id: 'rate-limit-test' } }
                recordUsage() {}
                recordUnchargedUsage() {}
                pendingUsage() { return [] }
                settleUsage() { return false }
                deferUsage() {}
              }
              export default { fetch() { return new Response() } }\`,
          },
        ],
      });
      try {
        const statuses = [];
        for (let i = 0; i < 4; i++) {
          const res = await mf.dispatchFetch('https://model.test/v1/responses', {
            method: 'POST',
            headers: { Authorization: ${JSON.stringify(`Bearer ${token}`)}, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-5.6-sol', input: [] }),
          });
          statuses.push(res.status);
        }
        console.log('RESULT:' + JSON.stringify({ statuses, upstreamCalls }));
      } finally {
        await mf.dispose();
      }
    `
    // The bundled Worker can exceed Linux's per-argument limit for --eval.
    const child = Bun.spawn(['node', '--input-type=module', '-'], {
      stdin: Buffer.from(script), stdout: 'pipe', stderr: 'pipe',
    })
    const timer = setTimeout(() => child.kill(), 20_000)
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    clearTimeout(timer)
    expect(exit, stderr).toBe(0)
    const result = JSON.parse(stdout.split('RESULT:')[1]!.trim()) as { statuses: number[]; upstreamCalls: number }
    expect(result.statuses).toEqual([200, 200, 200, 200])
    expect(result.upstreamCalls).toBe(4)
  }, 30_000)

  it('keeps fresh pricing when the cold model list fetch fails', async () => {
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'pricing-cold-failure', scopes: ['catalog:read'] })
    const env = billingEnv()
    const fetchStub = async (request: Request) => {
      const path = new URL(request.url).pathname
      if (path === '/v1/models') return new Response('models down', { status: 503 })
      if (path === '/api/status') return Response.json({ success: true, data: { quota_display_type: 'CUSTOM', custom_currency_exchange_rate: 125, quota_per_unit: 500_000 } })
      return Response.json({ success: true, group_ratio: { default: 0.5 }, data: [{ model_name: 'claude-sonnet-5', quota_type: 0, model_ratio: 1.5, completion_ratio: 5, enable_groups: ['default'] }] })
    }
    const response = await handleRequest(new Request('https://model.storyflow.example.com/v1/models', { headers: { authorization: `Bearer ${token}` } }), env, fetchStub)
    const model = ((await response.json()) as { data: Array<{ id: string, pricing?: { inputPerMillion?: number } }> }).data.find(item => item.id === 'claude-sonnet-5')
    expect(response.status).toBe(200)
    expect(model?.pricing?.inputPerMillion).toBe(93.75)
  })

  it('backs off repeated pricing failures and keeps catalog requests non-blocking', async () => {
    let nowMs = Date.now()
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => nowMs)
    const token = await signTestJwt(CURRENT_MODEL_SECRET, { sid: 'pricing-backoff', scopes: ['catalog:read'] })
    const pendingTasks: Promise<unknown>[] = []
    const ctx: ExecutionContextLike = { waitUntil(promise) { pendingTasks.push(promise) } }
    let modelCalls = 0
    let pricingCalls = 0
    let pricingDelayMs = 0
    const fetchStub = async (request: Request) => {
      const path = new URL(request.url).pathname
      if (path === '/v1/models') { modelCalls += 1; return Response.json({ data: [{ id: 'claude-sonnet-5' }] }) }
      if (path === '/api/status') return Response.json({ success: true, data: { quota_display_type: 'CUSTOM', custom_currency_exchange_rate: 125, quota_per_unit: 500_000 } })
      pricingCalls += 1
      if (pricingDelayMs) await new Promise(resolve => setTimeout(resolve, pricingDelayMs))
      return new Response('pricing down', { status: 503 })
    }
    try {
      const env = billingEnv()
      await handleRequest(new Request('https://model.storyflow.example.com/v1/models', { headers: { authorization: `Bearer ${token}` } }), env, fetchStub, ctx)
      await Promise.all(pendingTasks.splice(0))
      nowMs += 45_000
      pricingDelayMs = 250
      const startedAt = performance.now()
      const nonBlocking = await handleRequest(new Request('https://model.storyflow.example.com/v1/models', { headers: { authorization: `Bearer ${token}` } }), env, fetchStub, ctx)
      expect(nonBlocking.status).toBe(200)
      expect(performance.now() - startedAt).toBeLessThan(100)
      for (let i = 0; i < 5; i++) {
        const response = await handleRequest(new Request('https://model.storyflow.example.com/v1/models', { headers: { authorization: `Bearer ${token}` } }), env, fetchStub, ctx)
        expect(response.status).toBe(200)
      }
      await Promise.all(pendingTasks.splice(0))
      expect(modelCalls).toBe(2)
      expect(pricingCalls).toBe(2)
    } finally { nowSpy.mockRestore() }
  })

  it('caches /v1/models across isolate & edge cache with stale-while-revalidate while preserving per-user filtering', async () => {
    let nowMs = Date.now()
    const token = await signTestJwt(CURRENT_MODEL_SECRET, {
      sid: 'session-cache',
      scopes: ['catalog:read'],
      exp: Math.floor(nowMs / 1000) + 3600,
    })
    const edgeStore = new Map<string, Response>()
    const edgeCache = {
      async match(req: RequestInfo | URL) {
        const key = req instanceof Request ? req.url : String(req)
        return edgeStore.get(key)?.clone()
      },
      async put(req: RequestInfo | URL, res: Response) {
        const key = req instanceof Request ? req.url : String(req)
        edgeStore.set(key, res.clone())
      },
    }

    const nowSpy = spyOn(Date, 'now').mockImplementation(() => nowMs)
    let upstreamCalls = 0
    let upstreamPricingCalls = 0
    let upstreamModels = [{ id: 'gemini-3.6-pro-preview' }]
    let claudeModelRatio = 1.5
    let pricingFailures = 0
    const fetchStub = async (request: Request) => {
      const pathname = new URL(request.url).pathname
      if (pathname === '/api/status') {
        return Response.json({
          success: true,
          data: { quota_display_type: 'CUSTOM', custom_currency_exchange_rate: 125, quota_per_unit: 500_000 },
        })
      }
      if (pathname === '/api/pricing') {
        upstreamPricingCalls += 1
        if (pricingFailures > 0) {
          pricingFailures -= 1
          return new Response('pricing unavailable', { status: 503 })
        }
        return Response.json({
          success: true,
          group_ratio: { default: 0.5 },
          data: [
            { model_name: 'claude-sonnet-5', quota_type: 0, model_ratio: claudeModelRatio, completion_ratio: 5, enable_groups: ['default'] },
          ],
        })
      }
      upstreamCalls += 1
      return Response.json({ object: 'list', data: upstreamModels })
    }
    const pendingTasks: Promise<unknown>[] = []
    const ctx: ExecutionContextLike = {
      waitUntil(promise) {
        pendingTasks.push(promise)
      },
    }

    try {
      const restrictedEnv: Env = {
        ...makeEnv(),
        STORYFLOW_ACCESS_ENFORCEMENT: 'required',
        ACCESS_AUTHORITY: {
          async authorize() {
            return { policy: { scopes: ['catalog:read'], models: ['gpt-5.6-sol'] } }
          },
        },
      }
      const unrestrictedEnv: Env = {
        ...makeEnv(),
        STORYFLOW_ACCESS_ENFORCEMENT: 'required',
        ACCESS_AUTHORITY: {
          async authorize() {
            return { policy: { scopes: ['catalog:read'], models: null } }
          },
        },
      }

      // First request populates isolate + edge cache.
      const res1 = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/models', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        unrestrictedEnv,
        fetchStub,
        ctx,
        edgeCache,
      )
      await Promise.all(pendingTasks.splice(0))
      expect(res1.status).toBe(200)
      expect(upstreamCalls).toBe(1)
      expect(upstreamPricingCalls).toBe(1)
      const res1Data = ((await res1.json()) as { data: Array<{ id: string; pricing?: unknown }> }).data
      expect(res1Data.map(m => m.id)).toContain('gemini-3.6-pro-preview')
      expect(res1Data.find(m => m.id === 'claude-sonnet-5')?.pricing).toEqual({
        currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 93.75, outputPerMillion: 468.75,
      })
      // Edge cache URL must never contain credentials.
      expect([...edgeStore.keys()].every(key => !key.includes('server-only-newapi-key'))).toBe(true)

      // Second request within 45s TTL hits isolate cache and still applies per-user policy filtering.
      nowMs += 20_000
      const res2 = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/models', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        restrictedEnv,
        fetchStub,
        ctx,
        edgeCache,
      )
      expect(res2.status).toBe(200)
      expect(upstreamCalls).toBe(1)
      expect(upstreamPricingCalls).toBe(1)
      expect(((await res2.json()) as { data: Array<{ id: string }> }).data.map(m => m.id)).toEqual(['gpt-5.6-sol'])

      // Cold isolate (fresh fetchImpl) reads from edge cache without calling upstream.
      let coldUpstreamCalls = 0
      const coldRes = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/models', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        unrestrictedEnv,
        async () => {
          coldUpstreamCalls += 1
          return Response.json({ object: 'list', data: [] })
        },
        ctx,
        edgeCache,
      )
      expect(coldRes.status).toBe(200)
      expect(coldUpstreamCalls).toBe(0)
      const coldData = ((await coldRes.json()) as { data: Array<{ id: string; pricing?: unknown }> }).data
      expect(coldData.map(m => m.id)).toContain('gemini-3.6-pro-preview')
      expect(coldData.find(m => m.id === 'claude-sonnet-5')?.pricing).toEqual({
        currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 93.75, outputPerMillion: 468.75,
      })

      // Stale-while-revalidate after 45s TTL serves cached value immediately and refreshes in background.
      nowMs += 30_000 // total age 50s > 45s TTL
      pricingFailures = 2
      upstreamModels = [{ id: 'gemini-3.6-pro-preview' }, { id: 'gemini-3.6-ultra-preview' }]
      claudeModelRatio = 2
      const staleRes = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/models', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        unrestrictedEnv,
        fetchStub,
        ctx,
        edgeCache,
      )
      expect(staleRes.status).toBe(200)
      const staleData = ((await staleRes.json()) as { data: Array<{ id: string; pricing?: unknown }> }).data
      expect(staleData.map(m => m.id)).not.toContain('gemini-3.6-ultra-preview')
      expect(staleData.find(m => m.id === 'claude-sonnet-5')?.pricing).toEqual({
        currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 93.75, outputPerMillion: 468.75,
      })
      await Promise.all(pendingTasks.splice(0))
      expect(upstreamCalls).toBe(2)
      expect(upstreamPricingCalls).toBe(2)

      // The failed flight stays quiet during the bounded backoff.
      const quietRes = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/models', { headers: { Authorization: `Bearer ${token}` } }),
        unrestrictedEnv, fetchStub, ctx, edgeCache,
      )
      expect(quietRes.status).toBe(200)
      expect(upstreamPricingCalls).toBe(2)

      // A pricing failure keeps the old price and its old timestamp. Retry after the bounded backoff.
      nowMs += 15_000
      const failedRetry = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/models', { headers: { Authorization: `Bearer ${token}` } }),
        unrestrictedEnv, fetchStub, undefined, edgeCache,
      )
      expect(await failedRetry.json()).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({
          id: 'claude-sonnet-5',
          pricing: expect.objectContaining({ inputPerMillion: 93.75 }),
        })]),
      })
      expect(upstreamCalls).toBe(2)
      expect(upstreamPricingCalls).toBe(3)
      // A pricing-only failure advances only the retry clock.
      const [stored] = edgeStore.values()
      expect(await stored?.clone().json()).toMatchObject({
        fetchedAt: nowMs - 15_000,
        pricingFetchedAt: nowMs - 65_000,
        pricingAttemptedAt: nowMs,
      })

      nowMs += 15_000
      const retryRes = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/models', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        unrestrictedEnv,
        fetchStub,
        ctx,
        edgeCache,
      )
      expect(retryRes.status).toBe(200)
      await Promise.all(pendingTasks.splice(0))
      expect(upstreamPricingCalls).toBe(4)

      // Next request immediately sees the background-refreshed catalog and pricing without another upstream call.
      const refreshedRes = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/models', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        unrestrictedEnv,
        fetchStub,
        ctx,
        edgeCache,
      )
      expect(refreshedRes.status).toBe(200)
      expect(upstreamCalls).toBe(2)
      expect(upstreamPricingCalls).toBe(4)
      const refreshedData = ((await refreshedRes.json()) as { data: Array<{ id: string; pricing?: unknown }> }).data
      expect(refreshedData.map(m => m.id)).toContain('gemini-3.6-ultra-preview')
      expect(refreshedData.find(m => m.id === 'claude-sonnet-5')?.pricing).toEqual({
        currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 125, outputPerMillion: 625,
      })

      // After full expiry (fresh + stale window), upstream error falls back to stale cache without poisoning TTL.
      nowMs += 200_000
      let failedUpstreamModelCalls = 0
      const failingFetch = async (request: Request) => {
        if (new URL(request.url).pathname === '/v1/models') failedUpstreamModelCalls += 1
        return new Response('upstream down', { status: 503 })
      }
      const fallbackRes = await handleRequest(
        new Request('https://model.storyflow.example.com/v1/models', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        unrestrictedEnv,
        failingFetch,
        ctx,
        edgeCache,
      )
      expect(fallbackRes.status).toBe(200)
      expect(failedUpstreamModelCalls).toBe(1)
      const fallbackData = ((await fallbackRes.json()) as { data: Array<{ id: string; pricing?: unknown }> }).data
      expect(fallbackData.map(m => m.id)).toContain('gemini-3.6-ultra-preview')
      expect(fallbackData.find(m => m.id === 'claude-sonnet-5')?.pricing).toEqual({
        currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 125, outputPerMillion: 625,
      })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('caches imported HMAC CryptoKeys across verified gateway JWT requests', async () => {
    const secret = `cached-gateway-secret-${crypto.randomUUID()}`
    const token = await signTestJwt(secret)
    const importSpy = spyOn(crypto.subtle, 'importKey')
    try {
      const env = { ...makeEnv(), STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: secret }
      for (let i = 0; i < 3; i++) {
        const res = await handleRequest(modelPost(token), env, async () => Response.json({ ok: true }))
        expect(res.status).toBe(200)
      }
      expect(importSpy).toHaveBeenCalledTimes(1)
    } finally {
      importSpy.mockRestore()
    }
  })

  it('emits segmented latency and Analytics Engine metrics for paid, free, catalog, and denied calls without altering responses', async () => {
    const points: Array<{ blobs?: unknown[]; doubles?: number[]; indexes?: unknown[] }> = []
    const metrics = {
      writeDataPoint(point?: { blobs?: unknown[]; doubles?: number[]; indexes?: unknown[] }) {
        if (point) points.push(point)
      },
    }
    const token = await signTestJwt(CURRENT_MODEL_SECRET, {
      sub: 'feishu:ou_metrics_user',
      user_name: '指标用户',
    })
    let admitCount = 0
    const billing = {
      ready: async () => true,
      admit: async () => {
        admitCount++
        if (admitCount === 2) return { code: 'wallet_payment_due' as const }
        return { id: `usage-${admitCount}` }
      },
      recordUsage: async () => {},
      recordUnchargedUsage: async () => {},
      pendingUsage: async () => [],
      settleUsage: async () => true,
      deferUsage: async () => {},
    }
    const env: Env = {
      ...makeEnv(),
      BILLING_AUTHORITY: billing,
      METRICS: metrics,
    }

    // 1. Paid model call
    const paidRes = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/responses', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'hello' }),
      }),
      env,
      async () => Response.json({ output: [] }, { headers: { 'x-oneapi-request-id': 'req-paid-1', 'cf-ray': 'abc123-NRT' } }),
    )
    expect(paidRes.status).toBe(200)

    // 2. Free model call
    const freeRes = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [] }),
      }),
      env,
      async () => Response.json({ choices: [] }, { headers: { 'x-oneapi-request-id': 'req-free-1', 'cf-ray': 'def456-HKG' } }),
    )
    expect(freeRes.status).toBe(200)

    // 3. Paid call denied with wallet_payment_due
    const deniedRes = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/responses', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'hello again' }),
      }),
      env,
      async () => Response.json({ output: [] }),
    )
    expect(deniedRes.status).toBe(402)

    // 4. Model catalog read emits model_catalog (not model_call)
    const catalogRes = await handleRequest(
      new Request('https://model.storyflow.example.com/v1/models', {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      }),
      env,
      async () => Response.json({ data: [{ id: 'gpt-5.6-sol' }] }),
    )
    expect(catalogRes.status).toBe(200)

    expect(points).toHaveLength(4)
    expect(points[0]?.blobs?.slice(0, 6)).toEqual(['model_call', 'model-gateway', 'ok', 'feishu:ou_metrics_user', 'gpt-5.6-sol', 'paid'])
    expect(points[0]?.blobs?.[9]).toBe('NRT')
    expect(points[0]?.doubles?.[11]).toBe(1) // paid flag
    expect(points[1]?.blobs?.slice(0, 6)).toEqual(['model_call', 'model-gateway', 'ok', 'feishu:ou_metrics_user', 'deepseek-v4-flash', 'free'])
    expect(points[1]?.doubles?.[11]).toBe(0) // free flag
    expect(points[2]?.blobs?.slice(0, 8)).toEqual(['model_call', 'model-gateway', 'payment_due', 'feishu:ou_metrics_user', 'gpt-5.6-sol', 'paid', 'openai-responses', 'wallet_payment_due'])
    expect(points[2]?.doubles?.[1]).toBe(402)
    expect(points[3]?.blobs?.[0]).toBe('model_catalog')
  })
})
