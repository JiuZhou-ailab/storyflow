// input: Incrementally decoded SSE or Gemini JSON array chunks
// output: Individual bounded payloads for diagnostics
// pos: Frames model events without buffering the response or changing forwarded bytes

const MAX_EVENT_SIZE = 64 * 1024

export function sseEvents(
  dispatch: (data: string) => void,
  skipped: (reason: 'oversized' | 'incomplete') => void,
  limit = MAX_EVENT_SIZE,
) {
  let line = ''
  let afterCR = false
  let data = ''
  let oversized = false

  function feed(input: string) {
    if (!input) return
    if (afterCR && input[0] === '\n') input = input.slice(1)
    afterCR = input.endsWith('\r')
    if (input.includes('\r')) input = input.replace(/\r\n?/g, '\n')

    let start = 0
    for (let i = input.indexOf('\n'); i !== -1; i = input.indexOf('\n', start)) {
      // The common case is a complete, single data line followed by a blank line.
      if (!line && !data && !oversized && input[i + 1] === '\n' && input.startsWith('data: ', start)) {
        if (i - start > limit) skipped('oversized')
        else if (i > start + 6) dispatch(input.slice(start + 6, i))
        start = i + 2
        continue
      }
      line += input.slice(start, i)
      start = i + 1
      if (!line) {
        if (oversized) skipped('oversized')
        else if (data) dispatch(data)
        data = ''
        oversized = false
      } else if (!oversized && (line === 'data' || line.startsWith('data:'))) {
        if (data.length + line.length > limit) oversized = true
        else {
          const part = line.slice(line[5] === ' ' ? 6 : 5)
          data = data ? data + '\n' + part : part
        }
      }
      line = ''
    }
    line += input.slice(start)
    if (line.length > limit) {
      oversized = true
      line = ' ' // Keep the current line non-empty until the next delimiter.
    }
  }

  function finish() {
    if (line || data || oversized) skipped('incomplete')
  }
  return { feed, finish }
}

// Without alt=sse, streamGenerateContent can send a JSON array of objects.
// Track object boundaries even when a part contains escaped quotes or braces.
export function geminiJsonEvents(dispatch: (data: string) => void) {
  let depth = 0
  let quoted = false
  let escaped = false
  let data = ''
  let oversized = false

  function feed(input: string) {
    let start = 0
    for (let i = 0; i < input.length; i++) {
      const ch = input[i]
      if (quoted) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') quoted = false
      } else if (ch === '"') {
        quoted = true
      } else if (ch === '{') {
        if (depth++ === 0) start = i
      } else if (ch === '}' && depth && --depth === 0) {
        if (!oversized && data.length + i + 1 - start <= MAX_EVENT_SIZE) dispatch(data + input.slice(start, i + 1))
        data = ''
        oversized = false
      }
    }
    if (depth && !oversized) {
      if (data.length + input.length - start > MAX_EVENT_SIZE) oversized = true
      else data += input.slice(start)
    }
  }
  return { feed, finish() {} }
}
