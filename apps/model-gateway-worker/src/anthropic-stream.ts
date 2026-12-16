// input: Successful Anthropic Messages SSE responses from NewAPI
// output: Byte-preserving response and bounded, allowlisted event metadata
// pos: Observes the Gateway → Pi boundary without a second consumer

const EVENTS = new Set(['message_start', 'content_block_start', 'content_block_delta',
  'content_block_stop', 'message_delta', 'message_stop', 'ping', 'error'])
const BLOCKS = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'server_tool_use',
  'text_delta', 'thinking_delta', 'signature_delta', 'input_json_delta', 'citations_delta'])
const STOPS = new Set(['end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn',
  'refusal', 'model_context_window_exceeded'])
const MAX_EVENT_SIZE = 64 * 1024
const MAX_EVENTS = 64

function streamSummary() {
  const decoder = new TextDecoder()
  const events: object[] = []
  let line = ''
  let afterCR = false
  let data = ''
  let oversized = false
  let stopReason: string | undefined
  let textLength = 0
  let omitted = 0

  function record(entry: object) {
    if (events.length < MAX_EVENTS) events.push(entry)
    else omitted++
  }

  function dispatch() {
    if (oversized) return record({ type: 'oversized' })
    if (!data) return
    try {
      const event = JSON.parse(data)
      const type = EVENTS.has(event?.type) ? event.type : 'unknown'
      const block = type === 'content_block_start' ? event.content_block
        : type === 'content_block_delta' ? event.delta : undefined
      const length = (block?.type === 'text' || block?.type === 'text_delta')
        && typeof block.text === 'string' ? block.text.length : 0
      textLength += length
      if (type === 'message_delta' && event.delta?.stop_reason != null) {
        const reason = event.delta.stop_reason
        stopReason = STOPS.has(reason) ? reason : 'unknown'
      }
      record({
        type,
        ...(Number.isSafeInteger(event?.index) && event.index >= 0 && { index: event.index }),
        ...(block && { block: BLOCKS.has(block.type) ? block.type : 'unknown' }),
        ...(length && { text_length: length }),
      })
    } catch {
      record({ type: 'invalid' })
    }
  }

  function feed(chunk: Uint8Array) {
    const input = decoder.decode(chunk, { stream: true })
    let start = 0
    for (let i = 0; i < input.length; i++) {
      const ch = input[i]
      if (afterCR && ch === '\n') {
        afterCR = false
        start = i + 1
        continue
      }
      afterCR = ch === '\r'
      if (!afterCR && ch !== '\n') continue
      line += input.slice(start, i)
      start = i + 1
      if (!line) {
        dispatch()
        data = ''
        oversized = false
      } else if (!oversized && (line === 'data' || line.startsWith('data:'))) {
        if (data.length + line.length > MAX_EVENT_SIZE) oversized = true
        else data += line.slice(line[5] === ' ' ? 6 : 5) + '\n'
      }
      line = ''
    }
    line += input.slice(start)
    if (line.length > MAX_EVENT_SIZE) {
      oversized = true
      line = ' ' // Keep the current line non-empty until the next delimiter.
    }
  }

  function finish() {
    if (line || data || oversized) record({ type: 'incomplete' })
    console.log({ phase: 'anthropic_stream', events, omitted, text_length: textLength, stop_reason: stopReason })
  }
  return { feed, finish }
}

export function observeAnthropicStream(response: Response): Response {
  if (!response.body || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream') {
    return response
  }
  const reader = response.body.getReader()
  const summary = streamSummary()
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result
      try {
        result = await reader.read()
      } catch (error) {
        if (!cancelled) summary.finish()
        throw error
      }
      if (cancelled) return
      const { done, value } = result
      if (done) {
        controller.close()
        summary.finish()
      } else {
        summary.feed(value)
        controller.enqueue(value)
      }
    },
    cancel(reason) {
      cancelled = true
      summary.finish()
      return reader.cancel(reason)
    },
  })
  return new Response(body, response)
}
