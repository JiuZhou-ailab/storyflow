// input: Parsed JSON records from session transcripts and local logs
// output: The same records with credentials masked, user directories replaced and binary data dropped
// pos: Privacy boundary for diagnostic bundles; recognizes credentials and paths, never business content

import { redactErrorDetails } from '@craft-agent/ui/redact-error-details'

const MASK = '[REDACTED]'
const USER_PATH = '[USER_PATH]'
const MAX_NESTED_JSON = 4

/** Share links grant access to the conversation; thumbnails are attachment content. */
const OMITTED_FIELDS = new Set(['sharedUrl', 'sharedId', 'thumbnailBase64', 'iconDataUrl'])
const CREDENTIAL_CONTAINER = /^_?(?:auth|cookies|credentials?)$/i

const DATA_URL = /data:[\w.+/-]{1,100}(?:;[\w=.-]{1,100})*;base64,[A-Za-z0-9+/=_-]+/g
const RAW_BASE64 = /^[A-Za-z0-9+/=_-]{1024,}$/
/** Starts only at the head of a backslash run; otherwise long runs take quadratic time. */
const ESCAPED_BREAK = /((?<!\\)\\+[nrt])/

const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,10}-----/g
/** Encrypted PEM keys (RFC 1421) and PGP armor (RFC 4880) put header lines between the marker and the key. */
const PRIVATE_KEY_HEADERS = /^(?:(?:\\+[nr]|\s)*(?:(?:Proc-Type|DEK-Info):[ \t]*[^\s\\]+|(?:Version|Comment|MessageID|Hash|Charset):[^\r\n\\]*))*/
const PRIVATE_KEY_BODY = /(?:(?:\\+[nr]|\s)*[A-Za-z0-9+/=]{16,})+/y
/** Longer than any real key, so one unclosed marker cannot reach far into the text. */
const PRIVATE_KEY_WINDOW = 16 * 1024

/** `C:\Users\name`, `/Users/name`, `/home/name` and the `/c/Users`, `/mnt/c/Users` spellings of Windows shells. */
const USER_DIRECTORY = /(?:[A-Za-z]:[\\/]+Users|(?<![\w.])(?:\/mnt)?(?:\/[a-z])?\/(?:Users|home))[\\/]+[^\\/\s"'`<>|:*?,;()[\]{}]+/gi

/** Ask the shared masker, so field names have a single definition. */
function isCredentialField(name: string): boolean {
  const probe = `${name}=placeholder`
  return CREDENTIAL_CONTAINER.test(name) || redactErrorDetails(probe) !== probe
}

function redactPrivateKeys(text: string): string {
  const pieces: string[] = []
  let copied = 0
  PRIVATE_KEY_BEGIN.lastIndex = 0
  for (let match = PRIVATE_KEY_BEGIN.exec(text); match; match = PRIVATE_KEY_BEGIN.exec(text)) {
    const start = PRIVATE_KEY_BEGIN.lastIndex
    const window = text.slice(start, start + PRIVATE_KEY_WINDOW)
    const closing = /-----(BEGIN|END) [A-Z0-9 ]{1,60}-----/.exec(window)
    let end = start
    if (closing?.[1] === 'END') {
      end = start + closing.index + closing[0].length
    } else {
      // Without its own END marker only key material goes; the rest of the log must survive.
      const headers = PRIVATE_KEY_HEADERS.exec(window.slice(0, closing?.index))![0]
      const bodyEnd = (offset: number) => {
        PRIVATE_KEY_BODY.lastIndex = start + offset
        return PRIVATE_KEY_BODY.test(text) ? PRIVATE_KEY_BODY.lastIndex : undefined
      }
      // On text flattened to one line, a free-form header value runs on into the key itself.
      end = bodyEnd(headers.length) ?? bodyEnd(Math.max(headers.search(/\s[A-Za-z0-9+/=]{16}/), 0)) ?? start
    }
    pieces.push(text.slice(copied, match.index), MASK)
    PRIVATE_KEY_BEGIN.lastIndex = copied = end
  }
  return copied ? pieces.join('') + text.slice(copied) : text
}

function homePattern(homeDir: string): RegExp | undefined {
  if (homeDir.length < 2) return undefined
  const spellings = new Set([homeDir, homeDir.replaceAll('\\', '\\\\'), homeDir.replaceAll('\\', '/'), encodeURIComponent(homeDir)])
  const escaped = [...spellings].map(path => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`(?:${escaped.join('|')})(?![\\w-])`, 'gi')
}

export function createDiagnosticRedactor(homeDir: string): (value: unknown) => unknown {
  const home = homePattern(homeDir)

  function redactPlain(text: string): string {
    let safe = redactErrorDetails(redactPrivateKeys(text).replace(DATA_URL, '[data omitted]'))
    // An escaped line break glues its letter to the next word (`\nsk-…`) and hides the
    // credential prefix, so check each escaped line on its own as well.
    if (ESCAPED_BREAK.test(safe)) {
      safe = safe.split(ESCAPED_BREAK).map((part, index) => index % 2 ? part : redactErrorDetails(part)).join('')
    }
    if (home) safe = safe.replace(home, USER_PATH)
    return safe.replace(USER_DIRECTORY, USER_PATH)
  }

  function redactText(text: string, depth: number): string {
    if (RAW_BASE64.test(text)) return `[base64 omitted: ${text.length} chars]`
    if (depth < MAX_NESTED_JSON && /^\s*[[{]/.test(text)) {
      let nested: unknown
      try { nested = JSON.parse(text) } catch { /* Not JSON: handled as plain text below. */ }
      if (nested) {
        const safe = JSON.stringify(redactValue(nested, depth + 1))
        // Keep the original formatting unless something had to be masked.
        if (safe !== JSON.stringify(nested)) return safe
      }
    }
    return redactPlain(text)
  }

  function redactValue(value: unknown, depth: number): unknown {
    if (typeof value === 'string') return redactText(value, depth)
    if (Array.isArray(value)) {
      // `['--api-key', '…']` arguments and flat header lists put the value right after its name.
      return value.map((item, index) => typeof item === 'string' && typeof value[index - 1] === 'string' && isCredentialField(value[index - 1])
        ? MASK : redactValue(item, depth))
    }
    if (!value || typeof value !== 'object') return value
    const record = value as Record<string, unknown>
    const name = record.name ?? record.key
    // Header lists and cookie jars store the credential under a generic `value` field.
    const namedCredential = 'httpOnly' in record || (typeof name === 'string' && isCredentialField(name))
    return Object.fromEntries(Object.entries(record).flatMap(([key, item]) => {
      if (OMITTED_FIELDS.has(key)) return []
      const credential = isCredentialField(key) || (key === 'value' && namedCredential)
      const empty = item === null || item === '' || typeof item === 'boolean'
      return [[redactText(key, depth), credential && !empty ? MASK : redactValue(item, depth)]]
    }))
  }

  return value => redactValue(value, 0)
}
