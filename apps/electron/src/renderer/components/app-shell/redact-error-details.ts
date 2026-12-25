// Scan words even inside quoted or malformed messages. Only the contents of a
// confirmed credential may be consumed without checking them for more fields.
const MASK = '[REDACTED]'
const DIAGNOSTIC_WINDOW = 96
const PLATFORM = /\b(?:(?:sk|sf)-[\w-]{8,}|(?:gh[pousr]_|xox[baprs]-|AIza|AKIA)[\w-]{8,}|github_pat_[\w-]+)/
const JWT_HEADER = /\beyJ[\w-]+/
const JWT_TAIL = /\.[\w-]+\.[\w-]+/y

// Names accept namespace prefixes, flags and case variations. Plain "key"
// belongs to a credential only in a query or as part of a compound name.
const FIELD = /(?:api[-_]?key|(?:private|secret(?:[-_]?access)?)[-_]?key|token|secret|password|passwd|(?:^|[-_])pwd|cookie|authorization)$/i
const KEY_SUFFIX = /(?:api|private|secret(?:[-_]access)?)$/i
const KEY_WORD = /[ \t.]+(?:access[ \t.]+)?key\b/iy
const PROVIDED = /[ \t]+provided\b/iy
const SEPARATOR = /[\\'" \t]{0,32}(?::|=>?)\s*/y
const SCHEME = /(?:bearer|basic|token)[ \t]+/iy
const STANDALONE_SCHEME = /^(?:bearer|basic)$/i
const NEXT_WORD = /[\w-]{3,}/y
const QUOTE_PREFIX = /[\\'"]*/y
const SPACE = /[ \t]+/y
const COOKIE_VALUE = /[^\r\n]*/y
const PLAIN_VALUE = /[^\s,;&}\])"'\x60]+/y

function matchEnd(pattern: RegExp, text: string, start: number): number {
  pattern.lastIndex = start
  return pattern.test(text) ? pattern.lastIndex : start
}

function fieldValueStart(text: string, start: number, word: string): number {
  const end = start + word.length
  if (text.startsWith('://', end)) return end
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

// Leave scalar settings, tokenizer symbols and diagnostic prose readable.
// Match complete values, never just the first letters of an opaque credential.
const SCALAR = /^(?:null|true|false|<\/?[\w-]+>|missing|expired|required|expected)$/i
const EXPLANATION = /^(?:not\s+(?:found|set|provided)|authentication\s+(?:is\s+)?required|(?:the|an?)\s+[a-z]+\s+[a-z]+)(?=\s|[.,;]|$)/i

function isDiagnostic(text: string, start: number, word: string): boolean {
  const head = text.slice(start, start + DIAGNOSTIC_WINDOW)
  // This lookahead is bounded even for unclosed quotes.
  const atom = /^(?:\\*(["'])([^"'\\]*)\\*\1|([^\s,;&}\])"'\\]+))/.exec(head)
  if (!atom || atom[0].length === DIAGNOSTIC_WINDOW) return false
  const value = atom[2] ?? atom[3]
  if (/^-?\d+(?:\.\d+)?$/.test(value)) {
    return /token$/i.test(word) && value.replace(/\D/g, '').length <= 7
  }
  if (/cookie$/i.test(word) && head[atom[0].length] === ';') return false
  if (!value || SCALAR.test(value) || EXPLANATION.test(head)) return true
  if (STANDALONE_SCHEME.test(word) && /^(?:token|plan)$/i.test(value)) return true
  // Syntax errors can quote an offending identifier. The outer loop still
  // examines that identifier for independently recognizable credentials.
  return /^token$/i.test(word)
    && /\b(?:unexpected|invalid|unrecognized)\s+token\s*:\s*$/i.test(text.slice(Math.max(0, start - 48), start))
    && /^(?:in\s|["'][a-z]{1,16}["'])/i.test(head)
}

function quotedEnd(text: string, start: number, quoteAt: number): number {
  const quote = text[quoteAt]
  const escapes = quoteAt - start
  let slashes = 0
  for (let i = quoteAt + 1; i < text.length; i++) {
    const char = text[i]
    if (char === '\n' || char === '\r') return i
    if (char === quote && (escapes ? slashes === escapes : slashes % 2 === 0)) return i + 1
    slashes = char === '\\' ? slashes + 1 : 0
  }
  return text.length
}

function valueEnd(text: string, start: number, cookie: boolean): number {
  let quoteAt = start
  while (text[quoteAt] === '\\') quoteAt++
  if (text[quoteAt] === '"' || text[quoteAt] === "'") return quotedEnd(text, start, quoteAt)
  if (cookie) return matchEnd(COOKIE_VALUE, text, start)
  if (text[start] === '[' || text[start] === '{') {
    const close = text[start] === '[' ? ']' : '}'
    let depth = 1
    for (let i = start + 1; i < text.length; i++) {
      const quote = matchEnd(/\\+/y, text, i)
      if (text[quote] === '"' || text[quote] === "'") {
        i = quotedEnd(text, i, quote) - 1
        continue
      }
      i = quote
      if (text[i] === text[start]) depth++
      else if (text[i] === close && --depth === 0) return i + 1
    }
    return text.length
  }
  return matchEnd(PLAIN_VALUE, text, start)
}

function startsAnotherField(text: string, start: number): boolean {
  const name = matchEnd(QUOTE_PREFIX, text, start)
  NEXT_WORD.lastIndex = name
  const next = NEXT_WORD.exec(text)
  return !!next && fieldValueStart(text, name, next[0]) > name + next[0].length
}

/** The main cursor advances by a word or through a masked value. URL lookahead
 * stops at the next slash and JWT lookahead spans at most two more words. */
export function redactErrorDetails(text: string): string {
  // The shortest field names are three characters. Recognize the URL
  // separator independently so the scheme can have any length.
  const words = /[\w-]{3,}|:\/\//g
  const pieces: string[] = []
  let copied = 0
  function mask(start: number, end: number) {
    pieces.push(text.slice(copied, start), MASK)
    copied = end
    words.lastIndex = end
  }

  let match: RegExpExecArray | null
  while ((match = words.exec(text))) {
    const word = match[0]
    const end = words.lastIndex
    if (word === '://') {
      const authority = end
      let at = -1
      for (let j = authority; j < text.length && !/[\s/?#"'\x60]/.test(text[j]); j++) {
        if (text[j] === '@') at = j
      }
      if (at > authority) mask(authority, at)
      continue
    }

    const key = word.length >= 11 ? PLATFORM.exec(word) : null
    const jwt = word.length >= 4 ? JWT_HEADER.exec(word) : null
    const tail = jwt ? matchEnd(JWT_TAIL, text, end) : end
    if (jwt && tail > end) {
      mask(match.index + Math.min(key?.index ?? word.length, jwt.index), tail)
      continue
    }
    if (key) mask(match.index + key.index, end)

    let start = fieldValueStart(text, match.index, word)
    if (start === end || start >= text.length) continue
    const cookie = /cookie$/i.test(word)
    if (/authorization$/i.test(word)) start = matchEnd(SCHEME, text, start)
    if (!cookie && startsAnotherField(text, start)) continue
    if (isDiagnostic(text, start, word)) continue
    const finish = valueEnd(text, start, cookie)
    if (finish > start) mask(start, finish)
  }
  if (!copied) return text
  pieces.push(text.slice(copied))
  return pieces.join('')
}
