// input: Raw Markdown of a document file
// output: Its frontmatter split from the prose, and whether rich editing would lose syntax
// pos: Decides which source text never enters the rich-text document

import { Lexer, walkTokens } from 'marked'

const FRONTMATTER_OPEN = /^\uFEFF?---[ \t]*\r?\n/
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)[ \t]*(?:\r?\n(?:[ \t]*\r?\n)*|(?![\s\S]))/m
const YAML_KEY = /^[^\s:#-][^:]*:(?:\s|$)/
const YAML_CONTINUATION = /^(?:[ \t]|-\s|[#\]}]|\{\{.*\}\}[ \t]*$|$)/

function looksLikeHeader(source: string): boolean {
  if (!source.trim()) return true
  const lines = source.replace(/\r?\n$/, '').split(/\r?\n/)
  if (!lines.every(line => YAML_KEY.test(line) || YAML_CONTINUATION.test(line))) return false
  // A single scene cue between dividers is ambiguous. Keep spaced Chinese cues
  // and cues separated by blank lines visible, but accept "date created: ...".
  const keys = lines.filter(line => YAML_KEY.test(line))
  if (keys.length !== 1) return keys.length > 0
  const key = keys[0]!.split(':')[0]!.trim()
  if (/^[\x21-\x7e][\x20-\x7e]*$/.test(key)) return true
  const surroundedByBlanks = !lines[0]?.trim() && !lines.at(-1)?.trim()
  return !/\s/.test(key) && !surroundedByBlanks
}

/** The header keeps its fences and the blank lines below them, so joining restores the file. */
export function splitFrontmatter(markdown: string): { header: string; body: string } {
  const open = markdown.match(FRONTMATTER_OPEN)?.[0].length
  if (open !== undefined) {
    const rest = markdown.slice(open)
    const close = rest.match(FRONTMATTER_CLOSE)
    if (close && looksLikeHeader(rest.slice(0, close.index))) {
      const end = open + close.index! + close[0].length
      return { header: markdown.slice(0, end), body: markdown.slice(end) }
    }
  }
  return { header: '', body: markdown }
}

export function joinFrontmatter(header: string, body: string): string {
  return header && body && !header.endsWith('\n') ? `${header}\n${body}` : header + body
}

export const FOOTNOTE_DEFINITION = /^ {0,3}\[\^[^\]\n]+\]:/m

/** Comments and footnotes do not survive the rich editor. Uses its tokenizer, so code is exempt. */
export function requiresSourceView(markdown: string): boolean {
  if (!markdown.includes('<!--') && !markdown.includes('[^')) return false
  let required = false
  walkTokens(Lexer.lex(splitFrontmatter(markdown).body), token => {
    if (token.type === 'html') required ||= token.raw.includes('<!--')
    if (token.type === 'def' || token.type === 'paragraph') required ||= FOOTNOTE_DEFINITION.test(token.raw)
  })
  return required
}
