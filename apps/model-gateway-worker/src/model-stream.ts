// input: Successful NewAPI model streams and validated request identifiers
// output: Byte-preserving response and one bounded, allowlisted stream_end log
// pos: Observes the Gateway → Pi boundary without a second consumer
import type { CustomEndpointApi } from '@craft-agent/shared/config'
import { geminiJsonEvents, sseEvents } from './stream-events'

interface StreamContext {
  model_call_id?: string
  upstream_request_id?: string
  model: string
  api: CustomEndpointApi
}

const EVENTS = new Set(['message_start', 'content_block_start', 'content_block_delta',
  'content_block_stop', 'message_delta', 'message_stop', 'ping', 'error'])
const BLOCKS = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'server_tool_use',
  'text_delta', 'thinking_delta', 'signature_delta', 'input_json_delta', 'citations_delta'])
const STOPS = new Set([
  'end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal', 'model_context_window_exceeded',
  'completed', 'incomplete', 'failed', 'cancelled', 'max_output_tokens', 'content_filter',
  'stop', 'length', 'tool_calls', 'function_call',
  'STOP', 'MAX_TOKENS', 'SAFETY', 'RECITATION', 'LANGUAGE', 'OTHER', 'BLOCKLIST', 'PROHIBITED_CONTENT',
  'SPII', 'MALFORMED_FUNCTION_CALL', 'IMAGE_SAFETY', 'UNEXPECTED_TOOL_CALL', 'NO_IMAGE',
])
const MAX_EVENTS = 64
const MAX_GEMINI_THOUGHT_PARTS = 100
const MAX_GEMINI_THOUGHT_CHARS = 1_000_000
const MAX_TOOL_CALLS = 100

type GeminiInterceptionReason = 'none' | 'safety' | 'recitation' | 'malformed_function_call' | 'unexpected_tool_call' | 'other' | 'unknown'

function geminiInterceptionReason(value: unknown): GeminiInterceptionReason {
  if (typeof value !== 'string') return 'unknown'
  switch (value) {
    case 'STOP':
    case 'MAX_TOKENS':
    case 'CONTINUATION':
      return 'none'
    case 'SAFETY':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
    case 'JAILBREAK':
    case 'IMAGE_SAFETY':
    case 'IMAGE_PROHIBITED_CONTENT':
    case 'MODEL_ARMOR':
      return 'safety'
    case 'RECITATION':
    case 'IMAGE_RECITATION':
      return 'recitation'
    case 'MALFORMED_FUNCTION_CALL':
      return 'malformed_function_call'
    case 'UNEXPECTED_TOOL_CALL':
    case 'TOO_MANY_TOOL_CALLS':
      return 'unexpected_tool_call'
    case 'LANGUAGE':
    case 'MALFORMED_RESPONSE':
    case 'IMAGE_OTHER':
    case 'OTHER':
    case 'NO_IMAGE':
      return 'other'
    default:
      return 'unknown'
  }
}

type StreamOutcome = 'eof' | 'upstream_interrupted' | 'client_disconnected'

function streamSummary(context: StreamContext, headersAt: number, jsonArray: boolean) {
  const { api } = context
  const events: object[] = []
  let omitted = 0
  let terminal = false
  let failed = false
  let stopReason: string | null = null
  let firstContentMs: number | null = null
  let firstTextMs: number | null = null
  let textLength = 0
  let reasoningLength = 0
  let toolCalls = 0
  let geminiThoughtParts = 0
  let geminiInterception: GeminiInterceptionReason = 'none'
  const chatToolCalls = new Set<unknown>()
  const tokens: {
    input_tokens?: number
    output_tokens?: number
    reasoning_tokens?: number
    cache_read_tokens?: number
    cache_write_tokens?: number
  } = {}

  function elapsed() {
    return Math.max(0, Date.now() - headersAt)
  }

  // Hidden reasoning streams no text, so the start of a reasoning block or item
  // also counts. Otherwise a thinking model looks the same as a stalled one.
  function content() {
    firstContentMs ??= elapsed()
  }

  function text(value: unknown) {
    if (typeof value !== 'string' || !value) return 0
    content()
    firstTextMs ??= elapsed()
    textLength += value.length
    return value.length
  }

  function reasoning(value: unknown) {
    if (typeof value !== 'string' || !value) return
    content()
    reasoningLength += value.length
  }

  function toolCall() {
    content()
    if (toolCalls < MAX_TOOL_CALLS) toolCalls++
  }

  // Providers send cumulative snapshots, sometimes split across events.
  function usage(name: keyof typeof tokens, value: unknown) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) tokens[name] = value
  }

  function stop(reason: unknown) {
    stopReason = typeof reason === 'string' && STOPS.has(reason) ? reason : 'unknown'
  }

  function skipped(type: 'invalid' | 'oversized' | 'incomplete') {
    if (api !== 'anthropic-messages') return
    if (events.length < MAX_EVENTS) events.push({ type })
    else omitted++
  }

  function dispatch(data: string | object) {
    if (api === 'openai-completions' && typeof data === 'string' && data.trim() === '[DONE]') {
      terminal = true
      return
    }
    let event
    try {
      event = typeof data === 'string' ? JSON.parse(data) : data
    } catch {
      // A malformed member invalidates the entire Gemini JSON response.
      if (jsonArray) failed = true
      skipped('invalid')
      return
    }
    if (event?.type === 'error' || event?.error) failed = true
    switch (api) {
      case 'anthropic-messages': {
        const type = EVENTS.has(event?.type) ? event.type : 'unknown'
        const block = type === 'content_block_start' ? event.content_block
          : type === 'content_block_delta' ? event.delta : undefined
        const length = block?.type === 'text' || block?.type === 'text_delta' ? text(block.text) : 0
        if (block?.type === 'thinking' || block?.type === 'redacted_thinking') content()
        if (block?.type === 'thinking' || block?.type === 'thinking_delta') reasoning(block.thinking)
        if (block?.type === 'tool_use') toolCall()
        if (type === 'message_start' || type === 'message_delta') {
          const counts = type === 'message_start' ? event.message?.usage : event.usage
          usage('input_tokens', counts?.input_tokens)
          usage('output_tokens', counts?.output_tokens)
          usage('reasoning_tokens', counts?.output_tokens_details?.thinking_tokens)
          usage('cache_read_tokens', counts?.cache_read_input_tokens)
          usage('cache_write_tokens', counts?.cache_creation_input_tokens)
          if (event.delta?.stop_reason != null) stop(event.delta.stop_reason)
        }
        if (type === 'message_stop') terminal = true
        if (events.length >= MAX_EVENTS) omitted++
        else events.push({
          type,
          ...(Number.isSafeInteger(event?.index) && event.index >= 0 && { index: event.index }),
          ...(block && { block: BLOCKS.has(block.type) ? block.type : 'unknown' }),
          ...(length && { text_length: length }),
        })
        break
      }
      case 'openai-responses': {
        if (event?.type === 'response.output_text.delta') text(event.delta)
        if (event?.type === 'response.refusal.delta') content()
        if (event?.type === 'response.reasoning_summary_text.delta'
          || event?.type === 'response.reasoning_text.delta') reasoning(event.delta)
        // Done and terminal events repeat items, so only count them when added.
        if (event?.type === 'response.output_item.added') {
          const item = event.item?.type
          if (item === 'reasoning') content()
          if (item === 'function_call' || item === 'custom_tool_call') toolCall()
        }
        if (event?.type === 'response.completed' || event?.type === 'response.incomplete'
          || event?.type === 'response.failed' || event?.type === 'response.cancelled') {
          terminal = true
          if (event.type === 'response.failed' || event.type === 'response.cancelled') failed = true
          stop(event.response?.incomplete_details?.reason ?? event.type.slice('response.'.length))
          const counts = event.response?.usage
          usage('input_tokens', counts?.input_tokens)
          usage('output_tokens', counts?.output_tokens)
          usage('reasoning_tokens', counts?.output_tokens_details?.reasoning_tokens)
          usage('cache_read_tokens', counts?.input_tokens_details?.cached_tokens)
          usage('cache_write_tokens', counts?.input_tokens_details?.cache_write_tokens)
        }
        break
      }
      case 'openai-completions': {
        if (Array.isArray(event?.choices)) {
          for (const choice of event.choices) {
            const delta = choice?.delta
            // Some proxies repeat the same reasoning under several names.
            reasoning(delta?.reasoning_content || delta?.reasoning || delta?.reasoning_text)
            text(delta?.content)
            if (Array.isArray(delta?.tool_calls)) {
              // One call spans many deltas that share an index.
              for (const call of delta.tool_calls) {
                const key = call?.index ?? call?.id
                if (key == null || chatToolCalls.size >= MAX_TOOL_CALLS || chatToolCalls.has(key)) continue
                chatToolCalls.add(key)
                toolCall()
              }
            }
            if (choice?.finish_reason != null) stop(choice.finish_reason)
          }
        }
        const counts = event?.usage
        if (counts) {
          usage('input_tokens', counts.prompt_tokens)
          usage('output_tokens', counts.completion_tokens)
          usage('reasoning_tokens', counts.completion_tokens_details?.reasoning_tokens ?? counts.reasoning_tokens)
          // OpenAI, DeepSeek and Kimi report cache hits in different places.
          usage('cache_read_tokens', counts.prompt_tokens_details?.cached_tokens
            ?? counts.prompt_cache_hit_tokens ?? counts.cached_tokens)
          usage('cache_write_tokens', counts.prompt_tokens_details?.cache_write_tokens)
        }
        break
      }
      case 'google-generative-ai': {
        if (Array.isArray(event?.candidates)) {
          for (const candidate of event.candidates) {
            const parts = candidate?.content?.parts
            if (Array.isArray(parts)) {
              for (const part of parts) {
                if (part?.thought === true) {
                  geminiThoughtParts = Math.min(MAX_GEMINI_THOUGHT_PARTS, geminiThoughtParts + 1)
                  reasoning(part.text)
                } else text(part?.text)
                if (part?.functionCall && typeof part.functionCall === 'object') toolCall()
              }
            }
            if (candidate?.finishReason != null) {
              terminal = true
              stop(candidate.finishReason)
              const reason = geminiInterceptionReason(candidate.finishReason)
              if (reason !== 'none') geminiInterception = reason
            }
          }
        }
        if (event?.promptFeedback?.blockReason != null) {
          terminal = true
          stop(event.promptFeedback.blockReason)
          const reason = geminiInterceptionReason(event.promptFeedback.blockReason)
          if (reason !== 'none') geminiInterception = reason
        }
        const counts = event?.usageMetadata
        if (counts) {
          usage('input_tokens', counts.promptTokenCount)
          usage('output_tokens', counts.candidatesTokenCount)
          usage('reasoning_tokens', counts.thoughtsTokenCount)
          usage('cache_read_tokens', counts.cachedContentTokenCount)
        }
        break
      }
    }
  }

  function finish(outcome: StreamOutcome, complete: boolean) {
    console.log({
      phase: 'stream_end', ...context,
      end_reason: outcome === 'eof' ? (complete && terminal && !failed ? 'completed' : 'upstream_interrupted') : outcome,
      duration_ms: elapsed(), first_content_ms: firstContentMs, first_text_ms: firstTextMs,
      text_length: textLength, reasoning_length: reasoningLength, tool_call_count: toolCalls, stop_reason: stopReason,
      ...tokens,
      ...(api === 'google-generative-ai' && {
        gemini_thought_parts: geminiThoughtParts,
        gemini_thought_chars: Math.min(MAX_GEMINI_THOUGHT_CHARS, reasoningLength),
        gemini_tool_call_count: toolCalls,
        gemini_interception_reason: geminiInterception,
      }),
      ...(api === 'anthropic-messages' && { events, omitted }),
    })
  }
  return { dispatch, skipped, finish }
}

export function observeModelStream(
  response: Response,
  context: StreamContext,
  headersAt: number,
  signal?: AbortSignal,
): Response {
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  const json = context.api === 'google-generative-ai' && contentType === 'application/json'
  if (!response.body || (!json && contentType !== 'text/event-stream')) return response

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const summary = streamSummary(context, headersAt, json)
  // Responses repeats the entire output alongside usage in the terminal event.
  const limit = context.api === 'openai-responses' ? 1024 * 1024 : undefined
  const events = json ? geminiJsonEvents(summary.dispatch) : sseEvents(summary.dispatch, summary.skipped, limit)
  let finished = false
  let disconnect: () => void

  // A Worker can receive request abort without a stream cancel, or both.
  function finish(outcome: StreamOutcome) {
    if (finished) return
    finished = true
    signal?.removeEventListener('abort', disconnect)
    if (outcome === 'eof') events.feed(decoder.decode())
    summary.finish(outcome, events.finish())
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      disconnect = () => {
        finish('client_disconnected')
        controller.close()
        void reader.cancel().catch(() => {})
      }
      if (signal?.aborted) disconnect()
      else signal?.addEventListener('abort', disconnect, { once: true })
    },
    async pull(controller) {
      let result
      try {
        result = await reader.read()
      } catch (error) {
        finish('upstream_interrupted')
        throw error
      }
      if (finished) return
      if (result.done) {
        controller.close()
        finish('eof')
      } else {
        events.feed(decoder.decode(result.value, { stream: true }))
        controller.enqueue(result.value)
      }
    },
    cancel(reason) {
      finish('client_disconnected')
      return reader.cancel(reason)
    },
  })
  return new Response(body, response)
}
