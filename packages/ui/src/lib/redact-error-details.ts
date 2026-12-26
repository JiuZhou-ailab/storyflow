// Scan words even inside quoted or malformed messages. Only the contents of a
// confirmed credential may be consumed without checking them for more fields.
const MASK = '[REDACTED]'
const DIAGNOSTIC_WINDOW = 96
const PLATFORM = /\b(?:(?:sk|sf|xai|csk|glpat)-[\w-]{8,}|(?:gh[pousr]_|xox[baprs]-|AIza|AKIA|ASIA|gsk_|hf_|sk_live_|sk_test_|xapp-)[\w-]{8,}|github_pat_[\w-]+)/
const JWT_HEADER = /\beyJ[\w-]+/
const JWT_TAIL = /\.[\w-]+\.[\w-]+/y

// Names accept namespace prefixes, flags and case variations. Plain "key"
// belongs to a credential only in a query or as part of a compound name.
const FIELD = /(?:api[-_]?key|access[-_]?key(?:[-_]?id)?|passphrase|(?:private|secret(?:[-_]?access)?)[-_]?key|token|secret|password|passwd|(?:^|[-_\d])pwd|cookie|authorization)$/i
const KEY_SUFFIX = /(?:api|private|secret(?:[-_]access)?)$/i
const KEY_WORD = /[ \t.]+(?:access[ \t.]+)?key\b/iy
const PROVIDED = /[ \t]+provided\b/iy
const SEPARATOR = /[\\'"\s]*(?::|=>?)\s*/y
const SCHEME = /(?:bearer|basic|token)\s+/iy
const STANDALONE_SCHEME = /(?:^|[-_])(?:bearer|basic)$/i
const SPACE = /[ \t]+/y
const LINE_REST = /[^\r\n]*/y
const PLAIN_VALUE = /[^\s,;&"']+/y
const AUTH_VALUE = /[^\s,;"']+/y

export function getErrorMessageParts(
  message: { content: string, errorTitle?: string },
): { title?: string, body: string } {
  const prefix = message.errorTitle ? `${message.errorTitle}: ` : ''
  if (prefix && message.content.startsWith(prefix)) {
    return { title: message.errorTitle, body: message.content.slice(prefix.length) }
  }
  return { body: message.content }
}

export function getErrorMessageBody(
  message: { content: string, errorTitle?: string },
): string {
  return getErrorMessageParts(message).body
}

/** Return a tool result for display without changing the stored activity. */
export function getToolOutputForDisplay(content: string | undefined, isError: boolean): string {
  const raw = content ?? ''
  return isError ? redactErrorDetails(raw) : raw
}

function matchEnd(pattern: RegExp, text: string, start: number): number {
  pattern.lastIndex = start
  return pattern.test(text) ? pattern.lastIndex : start
}

function fieldValueStart(text: string, start: number, word: string): number {
  const end = start + word.length
  let nameEnd = end
  if (KEY_SUFFIX.test(word)) nameEnd = matchEnd(KEY_WORD, text, end)
  const queryKey = (text[start - 1] === '?' || text[start - 1] === '&') && /^key$/i.test(word)
  const scheme = STANDALONE_SCHEME.test(word)
  if (nameEnd === end && !FIELD.test(word) && !queryKey && !scheme) return end

  if (nameEnd !== end || /api[-_]?key$/i.test(word)) nameEnd = matchEnd(PROVIDED, text, nameEnd)
  const value = matchEnd(SEPARATOR, text, nameEnd)
  if (value !== nameEnd) return value
  return scheme || word.startsWith('--') ? matchEnd(SPACE, text, end) : end
}

// Only skip a complete diagnostic phrase. A following value still goes
// through the normal quoted, compound or plain value reader.
const FIELD_STATUS = /(?:expected|expired|missing)[.!?。！？]?(?=$|[\s"'),;}\]])/iy
const SCHEME_DESCRIPTION = /(?:authentication|plan)[.!?。！？]?(?=$|[\s"'),;}\]])/iy
const REQUIRED_FLAG = /is[ \t]+required[.!?。！？]?(?=$|[\s"'),;}\]])/iy

function isSecretLikeDiagnosticValue(text: string, start: number): boolean {
  const value = text.slice(start).match(/^[\[\{"'(]*([^\s,;&"'}\])]+)/)?.[1] ?? ''
  const date = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T ][0-9]{1,2}:[0-9]{2}(?::[0-9]{2}(?:\.\d+)?)?(?:Z|[+-][0-9]{2}:?[0-9]{2})?)?[.!?。！？]?$/.test(value)
  if (!value || date) return false
  return (value.length >= 8 && /[A-Za-z]/.test(value) && /\d/.test(value))
    || (value.length >= 20 && /^[^\s,;&"']+$/.test(value))
}

function diagnosticPhraseEnd(pattern: RegExp, text: string, start: number): number {
  let end = matchEnd(pattern, text, start)
  if (end === start) return start
  while (/[)\]}]|[.!?。！？]/.test(text[end] ?? '')) end++
  const after = text[end]
  if (after !== undefined && !/[\s,;"')\]}]/.test(after)) return start
  return end
}

function diagnosticEnd(text: string, field: number, word: string, start: number): number {
  if (start - field > DIAGNOSTIC_WINDOW) return start
  const separator = text.slice(field + word.length, start)
  if (/^(?:token|secret)$/i.test(word) && /^\s*:\s*$/.test(separator)) {
    return diagnosticPhraseEnd(FIELD_STATUS, text, start)
  }
  if (/^[ \t]+$/.test(separator)) {
    if (STANDALONE_SCHEME.test(word)) return diagnosticPhraseEnd(SCHEME_DESCRIPTION, text, start)
    if (/^--token$/i.test(word)) return diagnosticPhraseEnd(REQUIRED_FLAG, text, start)
  }
  return start
}

const DIAGNOSTIC_LINES = new Set([
  'session cookie: missing', 'cookie: missing', 'api key: missing', 'secret: not found',
  'missing bearer token', 'invalid_token: the access token expired',
])
const PARSER_DELIMITER = /[({\[][ \t]*[.!?)]?(?=$|[\r\n]|["'](?:[,}]|$))/y
const SYNTAX_ERROR = /^unexpected token\s*:\s*(?:in json|(["'])[a-z]{1,16}\1|\})$/
const TOKEN_SETTING = /^(?:-?\d+(?:\.\d+)?|null|true|false|<\/?[a-z_-]{1,7}>)$/i

function isDiagnostic(text: string, field: number, word: string, start: number, end: number): boolean {
  if (end - field > DIAGNOSTIC_WINDOW) return false
  const name = word.toLowerCase()
  let value = text.slice(start, end)
  if (/^token[-_]basic$/.test(name) && /^\s*:\s*$/.test(text.slice(field + word.length, start))
    && /^\d{1,7}$/.test(value)) return true
  if (name.endsWith('token')) {
    if (value.length >= 2 && /["']/.test(value[0] ?? '') && value[0] === value[value.length - 1]) {
      value = value.slice(1, -1)
    }
    if (!value || (TOKEN_SETTING.test(value) && value.replace(/\D/g, '').length <= 7)) return true
  }
  // Bound both sides, even for malformed logs with no line breaks.
  let left = field
  while (left > 0 && text[left - 1] !== '\n' && text[left - 1] !== '\r') {
    if (field - left >= 16) return false
    left--
  }
  let right = field
  while (right < text.length && text[right] !== '\n' && text[right] !== '\r') {
    if (right - left >= DIAGNOSTIC_WINDOW) return false
    right++
  }
  const line = text.slice(left, right).toLowerCase()
  return DIAGNOSTIC_LINES.has(line) || SYNTAX_ERROR.test(line)
}

// A field can start inside an earlier match and extend beyond it. Cache
// each run's boundary so repeated fields in the same run cost O(1) each.
function runReader(text: string, pattern: RegExp, trim = false) {
  let end = 0
  let finish = 0
  return (start: number) => {
    if (start >= end) {
      finish = end = matchEnd(pattern, text, start)
      if (trim) {
        while (finish > start && /[}\])\x60]/.test(text[finish - 1] ?? '')) finish--
      }
    }
    return Math.max(start, finish)
  }
}

// Quoted values may span lines. Share one forward lookahead cursor across
// all escape depths, keeping skipped quotes for overlapping fields.
function quoteReader(text: string) {
  const positions = new Map<string, { offsets: number[], next: number }>()
  const lineEnd = runReader(text, LINE_REST)
  let cursor = 0
  function closers(quote: string, escapes: number) {
    const key = quote + escapes
    let list = positions.get(key)
    if (!list) {
      list = { offsets: [], next: 0 }
      positions.set(key, list)
    }
    return list
  }
  return (start: number, quoteAt: number) => {
    const quote = text[quoteAt]
    if (quote !== '"' && quote !== "'") return lineEnd(quoteAt)
    const list = closers(quote, quoteAt - start)
    while (list.next < list.offsets.length) {
      const offset = list.offsets[list.next]
      if (offset === undefined || offset > quoteAt) break
      list.next++
    }
    cursor = Math.max(cursor, quoteAt + 1)
    while (list.next === list.offsets.length && cursor < text.length) {
      const from = cursor
      while (text[cursor] === '\\') cursor++
      const escapes = cursor - from
      const quote = text[cursor++]
      if (quote !== '"' && quote !== "'") continue
      closers(quote, escapes).offsets.push(cursor - 1)
      // At escape depth d, a closing quote has 2^d - 1 slashes,
      // plus a multiple of 2^(d+1) for literal trailing backslashes.
      if (escapes) {
        // The lowest set bit of escapes + 1 gives 2^d in constant time.
        const width = (escapes + 1) & -(escapes + 1)
        if (width - 1 !== escapes) closers(quote, width - 1).offsets.push(cursor - 1)
      }
    }
    const closingOffset = list.offsets[list.next]
    return closingOffset === undefined ? lineEnd(quoteAt) : closingOffset + 1
  }
}

function compoundEnd(text: string, start: number, quotedEnd: ReturnType<typeof quoteReader>): number {
  const close = text[start] === '[' ? ']' : '}'
  let depth = 1
  for (let i = start + 1; i < text.length; i++) {
    const quote = matchEnd(/\\+/y, text, i)
    if (text[quote] === '"' || text[quote] === "'") {
      i = quotedEnd(i, quote) - 1
      continue
    }
    i = quote
    if (text[i] === text[start]) depth++
    else if (text[i] === close && --depth === 0) return i + 1
  }
  return text.length
}

function authorityEnd(text: string, start: number): number {
  let at = start
  for (let j = start; j < text.length && !/[\s/?#]/.test(text[j] ?? ''); j++) {
    if (text[j] === '@') at = j
  }
  return at
}

/** The main cursor advances by a word or through a masked value. URL lookahead
 * stops at the next slash and JWT lookahead spans at most two more words. */
function redactErrorDetailsBase(text: string): string {
  // The shortest field names are three characters. Recognize the URL
  // separator independently so the scheme can have any length.
  const words = /[\w-]{3,}|:\/\//g
  const quotedEnd = quoteReader(text)
  const plainEnd = runReader(text, PLAIN_VALUE, true)
  const authEnd = runReader(text, AUTH_VALUE, true)
  const lineEnd = runReader(text, LINE_REST)
  const pieces: string[] = []
  let copied = 0
  // Keep reading words inside a mask so nested fields can extend it.
  function mask(start: number, end: number) {
    if (end <= start || end <= copied) return
    if (start >= copied) pieces.push(text.slice(copied, start), MASK)
    copied = end
  }

  let match: RegExpExecArray | null
  while ((match = words.exec(text))) {
    const word = match[0]
    const end = words.lastIndex
    if (word === '://') {
      mask(end, authorityEnd(text, end))
      continue
    }

    const key = PLATFORM.exec(word)
    const jwt = JWT_HEADER.exec(word)
    const tail = jwt ? matchEnd(JWT_TAIL, text, end) : end
    if (jwt && tail > end) {
      mask(match.index + Math.min(key?.index ?? word.length, jwt.index), tail)
      continue
    }
    if (key) mask(match.index + key.index, end)

    let start = fieldValueStart(text, match.index, word)
    if (start === end) continue
    let mustMask = match.index < copied
    if (!mustMask) {
      // A lone delimiter in a parser error must not swallow the stack trace.
      if (/^token$/i.test(word) && /[({\[]/.test(text[start] ?? '')
        && /\bunexpected\s+$/i.test(text.slice(Math.max(0, match.index - 24), match.index))
        && matchEnd(PARSER_DELIMITER, text, start) > start) continue
      const phrase = diagnosticEnd(text, match.index, word, start)
      if (phrase > start) {
        const next = matchEnd(SPACE, text, phrase)
        if (next === phrase || !isSecretLikeDiagnosticValue(text, next)) continue
        mustMask = true
        start = next
      }
    }
    const authorization = /authorization$/i.test(word)
    if (authorization) start = matchEnd(SCHEME, text, start)
    const plain = authorization || STANDALONE_SCHEME.test(word) ? authEnd : plainEnd
    const quoteAt = matchEnd(/\\+/y, text, start)
    let finish: number
    if (text[quoteAt] === '"' || text[quoteAt] === "'") {
      finish = quotedEnd(start, quoteAt)
    } else if (text.startsWith(MASK, start)) {
      finish = start + MASK.length
    } else if (text[start] === '[' || text[start] === '{') {
      words.lastIndex = compoundEnd(text, start, quotedEnd)
      finish = plain(words.lastIndex)
    } else {
      finish = plain(start)
    }
    if (/cookie$/i.test(word)) finish = Math.max(finish, lineEnd(start))
    if (mustMask || !isDiagnostic(text, match.index, word, start, finish)) {
      mask(start, finish)
    }
  }
  if (!copied) return text
  pieces.push(text.slice(copied))
  return pieces.join('')
}

const JSON_LITERAL = /\\[\s\S]|"(?:[^"\\]|\\[\s\S])*(?:"|$)/g

function isWholeJsonContainer(text: string): boolean {
  try {
    const value = JSON.parse(text)
    if (Array.isArray(value) || (value !== null && typeof value === 'object')) return true
    if (typeof value !== 'string') return false
    try {
      JSON.parse(value)
      return true
    } catch {
      return false
    }
  } catch {
    return false
  }
}

type JsonContainer = { start: number, end: number, children: JsonContainer[] }
type OpenJsonContainer = JsonContainer & { open: '{' | '[' }

function findJsonContainers(text: string): JsonContainer[] {
  const stack: OpenJsonContainer[] = []
  const roots: JsonContainer[] = []
  let quote = false
  let escaped = false

  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quote) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quote = false
      continue
    }
    if (char === '"') {
      quote = true
      continue
    }
    if (char === '{' || char === '[') {
      stack.push({ open: char, start: i, end: 0, children: [] })
      continue
    }
    if (char !== '}' && char !== ']') continue
    const expected = char === '}' ? '{' : '['
    const current = stack[stack.length - 1]
    if (!current || current.open !== expected) {
      stack.length = 0
      continue
    }
    stack.pop()
    const container: JsonContainer = { start: current.start, end: i + 1, children: current.children }
    const parent = stack[stack.length - 1]
    if (parent) parent.children.push(container)
    else roots.push(container)
  }

  const valid: JsonContainer[] = []
  function usableArray(container: JsonContainer): boolean {
    const before = text.slice(0, container.start).trimEnd()
    const after = text.slice(container.end).trimStart()
    if (!before.endsWith(':') || (after && !/^[,.;)}\]]/.test(after))) return false
    let i = before.length - 2
    while (i >= 0 && /\s/.test(text[i] ?? '')) i--
    if (text[i] !== '"') return false
    i--
    while (i >= 0) {
      if (text[i] === '"' && (i === 0 || text[i - 1] !== '\\')) break
      i--
    }
    i--
    while (i >= 0 && /\s/.test(text[i] ?? '')) i--
    return i >= 0 && (text[i] === '{' || text[i] === ',')
  }
  function visit(container: JsonContainer) {
    try {
      const value = JSON.parse(text.slice(container.start, container.end))
      if ((Array.isArray(value) && usableArray(container))
        || (value !== null && typeof value === 'object' && !Array.isArray(value))) {
        valid.push(container)
      }
    } catch {
      // An inner balanced container may still be valid when its parent is not.
    }
    for (const child of container.children) visit(child)
  }
  for (const root of roots) visit(root)
  return valid
}

function isJsonValueString(text: string, start: number, containers: JsonContainer[]): boolean {
  if (!containers.some(({ start: open, end }) => start > open && start < end)) return false
  let i = start - 1
  while (i >= 0 && /\s/.test(text[i] ?? '')) i--
  if (i < 0 || text[i] !== ':') return true
  i--
  while (i >= 0 && /\s/.test(text[i] ?? '')) i--
  if (text[i] !== '"') return false
  i--
  while (i >= 0) {
    if (text[i] === '"' && (i === 0 || text[i - 1] !== '\\')) break
    i--
  }
  i--
  while (i >= 0 && /\s/.test(text[i] ?? '')) i--
  return i >= 0 && (text[i] === '{' || text[i] === ',')
}

function redactJsonStrings(text: string, depth: number): string {
  text = redactErrorDetailsBase(text)
  if (depth === 4 || !text.includes('\\')) return text
  const wholeJson = isWholeJsonContainer(text)
  const rootString = wholeJson && (() => {
    try { return typeof JSON.parse(text) === 'string' } catch { return false }
  })()
  const containers = findJsonContainers(text)
  return redactErrorDetailsBase(text.replace(JSON_LITERAL, (literal, offset) => {
    if (literal[0] !== '"' || !literal.includes('\\')) return literal
    let value: string
    try { value = JSON.parse(literal) } catch { return literal }
    if (!isJsonValueString(text, offset, containers) && !rootString) return literal
    const redacted = redactJsonStrings(value, depth + 1)
    return redacted === value ? literal : JSON.stringify(redacted)
  }))
}

export function redactErrorDetails(text: string): string {
  return redactJsonStrings(text, 0)
}
