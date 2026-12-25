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
const MAX_GEMINI_TOOL_CALLS = 100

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
  let firstTextMs: number | null = null
  let textLength = 0
  let geminiThoughtParts = 0
  let geminiThoughtChars = 0
  let geminiToolCalls = 0
  let geminiInterception: GeminiInterceptionReason = 'none'
  const tokens: { input_tokens?: number; output_tokens?: number } = {}

  function elapsed() {
    return Math.max(0, Date.now() - headersAt)
  }

  function text(value: unknown) {
    if (typeof value !== 'string' || !value) return 0
    firstTextMs ??= elapsed()
    textLength += value.length
    return value.length
  }

  // Providers send cumulative snapshots, sometimes split across events.
  function usage(input: unknown, output: unknown) {
    if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0) tokens.input_tokens = input
    if (typeof output === 'number' && Number.isSafeInteger(output) && output >= 0) tokens.output_tokens = output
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
        if (type === 'message_start' || type === 'message_delta') {
          const counts = type === 'message_start' ? event.message?.usage : event.usage
          usage(counts?.input_tokens, counts?.output_tokens)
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
        if (event?.type === 'response.completed' || event?.type === 'response.incomplete'
          || event?.type === 'response.failed' || event?.type === 'response.cancelled') {
          terminal = true
          if (event.type === 'response.failed' || event.type === 'response.cancelled') failed = true
          stop(event.response?.incomplete_details?.reason ?? event.type.slice('response.'.length))
          const counts = event.response?.usage
          usage(counts?.input_tokens, counts?.output_tokens)
        }
        break
      }
      case 'openai-completions': {
        if (Array.isArray(event?.choices)) {
          for (const choice of event.choices) {
            text(choice?.delta?.content)
            if (choice?.finish_reason != null) stop(choice.finish_reason)
          }
        }
        if (event?.usage) usage(event.usage.prompt_tokens, event.usage.completion_tokens)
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
                  if (typeof part?.text === 'string') geminiThoughtChars = Math.min(MAX_GEMINI_THOUGHT_CHARS, geminiThoughtChars + part.text.length)
                } else text(part?.text)
                if (part?.functionCall && typeof part.functionCall === 'object') geminiToolCalls = Math.min(MAX_GEMINI_TOOL_CALLS, geminiToolCalls + 1)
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
        if (counts) usage(counts.promptTokenCount, counts.candidatesTokenCount)
        break
      }
    }
  }

  function finish(outcome: StreamOutcome, complete: boolean) {
    console.log({
      phase: 'stream_end', ...context,
      end_reason: outcome === 'eof' ? (complete && terminal && !failed ? 'completed' : 'upstream_interrupted') : outcome,
      duration_ms: elapsed(), first_text_ms: firstTextMs, text_length: textLength, stop_reason: stopReason,
      ...tokens,
      ...(api === 'google-generative-ai' && {
        gemini_thought_parts: geminiThoughtParts,
        gemini_thought_chars: geminiThoughtChars,
        gemini_tool_call_count: geminiToolCalls,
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
