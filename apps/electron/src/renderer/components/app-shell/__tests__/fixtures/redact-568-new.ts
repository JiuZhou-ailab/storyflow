// Frozen PR #568 reference for differential tests only. Never import in the renderer.
const credentialField = /(?:(?<![A-Za-z])(?:authorization|api[-_ ]?key(?: provided)?|(?:access|refresh|id|session|auth)[-_]?token|token|(?:client[-_]?)?secret(?:[-_](?:access[-_])?key)?|passw(?:or)?d|pwd|cookie)|[?&]key)\\?["']?\s*[:=]\s*/gi
const credentialValue = /\\"(?:[^"\\]|\\(?!"))*\\"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&"']+/y

function redactUrlCredentials(text: string): string {
  const scheme = /\b[a-z][\w+.-]{1,30}:\/\//gi
  let result = ''
  let end = 0
  for (const match of text.matchAll(scheme)) {
    const start = match.index + match[0].length
    let cursor = start
    while (cursor < text.length) {
      const char = text[cursor]
      if (char === '@') {
        result += text.slice(end, start) + '[redacted]@'
        end = cursor + 1
        break
      }
      if (char === '/' || char === '?' || char === '#' || /\s/.test(char)) break
      cursor++
    }
  }
  return result + text.slice(end)
}

/** Redact before truncating so a secret crossing the preview boundary stays hidden. */
export function redactErrorDetails(text: string): string {
  const safe = redactUrlCredentials(text)
    .replace(/(\bcookie\s*:\s*)[^\r\n]+/gi, '$1[redacted]')
    .replace(/(\b(?:bearer|basic)[ \t]+)(?!authentication\b|plan\b)[^\s"'\\,;]+/gi, '$1[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]')
    .replace(/\b(?:sk|sf)-[\w-]{8,}|\b(?:gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)[\w-]{8,}/g, '[redacted]')

  let result = ''
  let end = 0
  for (const match of safe.matchAll(credentialField)) {
    const start = match.index + match[0].length
    if (match.index < end) continue
    if (/^(token|secret)\s*:/i.test(match[0]) && /^(?:expected|expired|missing)\b/i.test(safe.slice(start))) continue
    const scheme = /^authorization/i.test(match[0]) ? /^(?:bearer|basic|token)\s+/i.exec(safe.slice(start)) : null
    credentialValue.lastIndex = start + (scheme?.[0].length ?? 0)
    if (!credentialValue.test(safe)) continue
    result += safe.slice(end, start) + '[redacted]'
    end = credentialValue.lastIndex
  }
  return result + safe.slice(end)
}
