// input: Text, titles and URLs taken from a web page
// output: Inert Markdown for chat drafts and manuscripts, always carrying its source
// pos: Trust boundary between page content and prompts/documents; every web string passes through here

/** Longest selection that is quoted. Longer passages belong in a saved page. */
export const WEB_QUOTE_MAX_CHARS = 20_000

export interface WebSource {
  title: string
  url: string
}

const JOINER_PREVIOUS = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f]$/u
const JOINER_NEXT = /^\p{Extended_Pictographic}$/u
const SELECTOR_PREVIOUS = /^[\p{Extended_Pictographic}#*0-9]$/u
const VARIATION_SELECTOR = /^[\ufe00-\ufe0e\u{e0100}-\u{e01ef}]$/u
const INVISIBLE = /^[\p{Cc}\p{Cf}\p{Co}\p{Cs}]$/u

/**
 * Drop characters a reader cannot see. They can hide instructions for a model
 * or reorder text on screen.
 */
export function cleanWebText(text: string): string {
  const normalized = text
    .replace(/\r\n?|[\u2028\u2029\u0085\v\f]/g, '\n')
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3164\uffa0\u115f\u1160]/g, ' ')
  // Walk code points instead of using lookbehind: older engines test lookbehind
  // against UTF-16 code units, so emoji before a joiner looked like a non-emoji.
  const chars = Array.from(normalized)
  let cleaned = ''
  let previous = ''
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!
    const next = chars[index + 1] ?? ''
    // Joiners and emoji selectors are legitimate only inside an emoji.
    if (char === '\u200d') {
      if (!JOINER_PREVIOUS.test(previous) || !JOINER_NEXT.test(next)) continue
    } else if (char === '\ufe0f') {
      if (!SELECTOR_PREVIOUS.test(previous)) continue
    } else if (VARIATION_SELECTOR.test(char)) {
      continue
    } else if (char !== '\t' && char !== '\n' && INVISIBLE.test(char)) {
      continue
    }
    cleaned += char
    previous = char
  }
  return cleaned
}

/** Escape text so that neither Markdown nor chat mentions can come out of it. */
export function escapeWebMarkdown(text: string): string {
  return cleanWebText(text)
    // Amounts such as $5 stay as they are: the manuscript editor reads them as text, and an escape would show.
    .replace(/[\\`*[\]<>|~]|\$(?!\d)/g, '\\$&')
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\_')
    .replace(/&(?=#?\w+;)/g, '\\&')
    // Mentions are matched as raw `[file:…]` text, so a bracket escape alone does not stop them.
    .replace(/\b(skill|source|file|folder):/gi, '$1\\:')
    .replace(/^([ \t]*)(#{1,6}(?=\s|$)|[-+](?=\s|$)|=+(?=\s*$)|-{2,}(?=\s*$))/gm, '$1\\$2')
    .replace(/^([ \t]*\d{1,9})([.)])(?=\s|$)/gm, '$1\\$2')
}

/** A link target that cannot leave its Markdown link, or '' when it is not a web address. */
export function safeWebUrl(url: string): string {
  const parsed = URL.parse(cleanWebText(url).trim())
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return ''
  parsed.username = ''
  parsed.password = ''
  const target = parsed.href.length > 2048 ? `${parsed.origin}${parsed.pathname}`.slice(0, 2048) : parsed.href
  return target.replace(/[[\]()<>\\`|*_~\s]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
}

/**
 * Make escaped text safe as a link label. The manuscript parser drops bracket
 * escapes inside a label, so `\[x\](javascript:…)` would become a link of its own.
 */
export function webLinkLabel(markdown: string): string {
  return markdown.replace(/\\([[\]])/g, (_, bracket) => (bracket === '[' ? '［' : '］'))
}

export function formatWebSourceLink({ title, url }: WebSource): string {
  const target = safeWebUrl(url)
  const name = webLinkLabel(escapeWebMarkdown(title.replace(/\s+/g, ' '))).trim().slice(0, 200).replace(/\\+$/, '')
    || escapeWebMarkdown(URL.parse(target)?.hostname ?? '')
  return target ? `[${name}](${target})` : name
}

function clipQuote(text: string): string {
  const cleaned = cleanWebText(text).trim()
  return cleaned.length > WEB_QUOTE_MAX_CHARS ? `${cleaned.slice(0, WEB_QUOTE_MAX_CHARS)}…` : cleaned
}

function quoteLines(text: string): string[] {
  return escapeWebMarkdown(clipQuote(text)).split('\n').map(line => line.trim())
}

/**
 * `intro` states where the quote is from and that it is reference material, for
 * example "引用自网页 {{source}}，仅作参考资料". `{{source}}` becomes the link.
 */
export function formatWebQuoteForChat(text: string, source: WebSource, intro: string): string {
  const quote = quoteLines(text).map(line => (line ? `> ${line}` : '>')).join('\n').replace(/(>\n){2,}/g, '>\n')
  return `${intro.replace('{{source}}', () => formatWebSourceLink(source))}\n\n${quote}`
}

/** A manuscript blockquote. Every line stays its own paragraph and the source comes last. */
export function formatWebQuoteForDocument(text: string, source: WebSource): string {
  const paragraphs = quoteLines(text).filter(Boolean)
  return [...paragraphs, `—— ${formatWebSourceLink(source)}`].map(line => `> ${line}`).join('\n>\n')
}

/** The same for a plain-text manuscript, where Markdown escapes would show up as stray characters. */
export function formatWebQuoteForPlainText(text: string, source: WebSource): string {
  const title = cleanWebText(source.title).replace(/\s+/g, ' ').trim().slice(0, 200)
  const lines = clipQuote(text).split('\n').map(line => line.trim()).filter(Boolean)
  return [...lines, `—— ${[title, safeWebUrl(source.url)].filter(Boolean).join(' ')}`].join('\n')
}
