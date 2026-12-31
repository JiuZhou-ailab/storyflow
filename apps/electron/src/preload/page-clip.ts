// input: The rendered DOM of the current page
// output: Markdown of what a reader can see, with images listed separately
// pos: Runs inside the guest page's isolated world; main and the file RPC re-check everything it returns

import TurndownService from 'turndown'
import { cleanWebText, escapeWebMarkdown, safeWebUrl, webLinkLabel } from '@craft-agent/shared/browser/web-quote'
import type { GuestClip } from '../shared/sidebar-guest'

const MAX_MARKDOWN = 2_000_000
const DROPPED = 'script, style, noscript, template, iframe, frame, object, embed, svg, canvas, audio, video, button, input, select, textarea, dialog, nav, [role="navigation"], [role="dialog"], [aria-modal="true"]'
const PAGE_CHROME = 'header, footer, aside, [role="banner"], [role="contentinfo"], [role="complementary"], [role="search"]'

const FORM_CONTROLS = 'input, textarea, select, button, [role="button"], [contenteditable="true"], [contenteditable=""]'
const FORM_CONTENT = 'h1, h2, h3, h4, h5, h6, article, main, table, blockquote, pre, figure, ul, ol, dl'

/**
 * A small form around its own controls, such as a comment box or a subscribe box.
 * A form that wraps the article (some sites do) holds most of the text and stays.
 */
function isControlForm(form: Element, content: Element): boolean {
  if (!form.querySelector(FORM_CONTROLS) || form.querySelector(FORM_CONTENT)) return false
  const text = visibleTextLength(form)
  return text <= 120 && text < visibleTextLength(content) * 0.5
}

/** A picture further down that has not loaded yet. It has no size so far, and is fetched when the page is saved. */
function isWaiting(element: Element): boolean {
  return element instanceof HTMLImageElement && element.loading === 'lazy' && !element.naturalWidth && Boolean(element.src)
}

/** Text a reader cannot see is a common carrier for hidden instructions. */
function isHidden(element: Element): boolean {
  const style = getComputedStyle(element)
  if (style.display === 'none') return true
  if (style.display === 'contents') return false
  if (style.visibility !== 'visible' || Number(style.opacity) === 0 || parseFloat(style.fontSize) === 0) return true
  const rect = element.getBoundingClientRect()
  const clipped = style.overflow !== 'visible' || style.position === 'absolute' || style.position === 'fixed'
  if (clipped && !isWaiting(element) && (rect.width <= 1 || rect.height <= 1)) return true
  // Moved out of the page to the left or above it, where no scrolling reaches.
  return rect.width > 0 && (rect.right + scrollX <= 0 || rect.bottom + scrollY <= 0)
}

function visibleTextLength(element: Element): number {
  return (element as HTMLElement).innerText?.trim().length ?? 0
}

/** The element holding the article, or the body when nothing stands out. */
function findContent(): Element {
  const whole = visibleTextLength(document.body)
  const candidates = Array.from(document.querySelectorAll('article, main, [role="main"], [itemprop="articleBody"], #js_article, #js_content, .article-content, .post-content, .entry-content'))
    .map(element => ({ element, length: visibleTextLength(element) }))
    .filter(({ length }) => length >= 200 && length >= whole * 0.3)
  // Prefer the smallest one that still holds the article: it has the least around it.
  candidates.sort((a, b) => a.length - b.length)
  return candidates[0]?.element ?? document.body
}

/** Copy what is visible. The live page is only read, never changed. */
function copyVisible(source: Element, wholePage: boolean, images: HTMLImageElement[]): Element {
  const copy = (node: Node): Node | null => {
    if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(node.textContent ?? '')
    if (!(node instanceof Element)) return null
    if (node.matches(DROPPED) || (wholePage && node.matches(PAGE_CHROME)) || isHidden(node)) return null
    if (node.localName === 'form' && isControlForm(node, source)) return null
    if (node instanceof HTMLImageElement) {
      // Tracking pixels and icons are not illustrations.
      if (!isWaiting(node) && (!node.complete || node.naturalWidth < 32 || node.naturalHeight < 32)) return null
      images.push(node)
      const slot = document.createElement('img')
      slot.setAttribute('data-clip-image', String(images.length - 1))
      return slot
    }
    // Rebuilding elements by name leaves event handlers and styles behind.
    const element = document.createElement(/^[a-z][a-z0-9]*$/.test(node.localName) ? node.localName : 'span')
    for (const name of ['href', 'colspan', 'start']) {
      const value = node.getAttribute(name)
      if (value) element.setAttribute(name, value)
    }
    const children = node.shadowRoot?.childNodes ?? node.childNodes
    children.forEach(child => {
      const copied = copy(child)
      if (copied) element.append(copied)
    })
    return element
  }
  return copy(source) as Element | null ?? document.createElement('div')
}

function createConverter(placeholders: string[]): TurndownService {
  const converter = new TurndownService({
    headingStyle: 'atx', hr: '---', bulletListMarker: '-', codeBlockStyle: 'fenced', emDelimiter: '*',
  })
  converter.escape = escapeWebMarkdown
  converter.addRule('image', {
    filter: 'img',
    replacement: (_content, node) => placeholders[Number((node as Element).getAttribute('data-clip-image'))] ?? '',
  })
  converter.addRule('link', {
    filter: 'a',
    replacement: (content, node) => {
      const target = safeWebUrl(URL.parse((node as Element).getAttribute('href') ?? '', document.baseURI)?.href ?? '')
      const label = webLinkLabel(content.replace(/\s*\n\s*/g, ' ').trim())
      return target && label ? `[${label}](${target})` : content
    },
  })
  converter.addRule('code', {
    filter: node => node.nodeName === 'CODE' && node.parentNode?.nodeName !== 'PRE',
    replacement: (_content, node) => {
      const code = cleanWebText(node.textContent ?? '').replace(/\s+/g, ' ')
      if (!code.trim()) return ''
      const fence = '`'.repeat(Math.max(0, ...(code.match(/`+/g) ?? []).map(run => run.length)) + 1)
      return `${fence}${fence.length > 1 ? ` ${code} ` : code}${fence}`
    },
  })
  converter.addRule('codeBlock', {
    filter: 'pre',
    replacement: (_content, node) => {
      const code = cleanWebText(node.textContent ?? '').replace(/\n$/, '')
      const fence = '`'.repeat(Math.max(2, ...(code.match(/`+/g) ?? []).map(run => run.length)) + 1)
      return `\n\n${fence}\n${code}\n${fence}\n\n`
    },
  })
  converter.addRule('tableCell', {
    filter: ['td', 'th'],
    replacement: (content, node) => {
      const span = Math.min(20, Math.max(1, Number((node as Element).getAttribute('colspan')) || 1))
      return `${content.trim().replace(/\s*\n+\s*/g, ' ')} |${' |'.repeat(span - 1)} `
    },
  })
  converter.addRule('tableRow', {
    filter: 'tr',
    replacement: (content, node) => {
      const row = node as HTMLTableRowElement
      const line = `\n| ${content.trim()}`
      const table = row.closest('table')
      if (table?.querySelector('tr') !== row) return line
      return `${line}\n|${' --- |'.repeat(content.split(/(?<!\\)\|/).length - 1)}`
    },
  })
  converter.addRule('tableParts', { filter: ['thead', 'tbody', 'tfoot'], replacement: content => content })
  converter.addRule('table', { filter: 'table', replacement: content => `\n\n${content.trim()}\n\n` })
  return converter
}

export function clipPage(): GuestClip {
  const content = findContent()
  const found: HTMLImageElement[] = []
  const copy = copyVisible(content, content === document.body, found)

  // A random mark keeps page text from posing as an image slot.
  const mark = crypto.randomUUID().replaceAll('-', '')
  const placeholders = found.map((_image, index) => `CLIP${mark}N${index}E`)
  const markdown = createConverter(placeholders).turndown(copy as HTMLElement).slice(0, MAX_MARKDOWN)
  return {
    title: document.title,
    url: location.href,
    markdown: markdown.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim(),
    images: found.map((image, index) => ({
      placeholder: placeholders[index]!,
      url: image.currentSrc || image.src,
      alt: (image.alt || image.title || '').slice(0, 200),
    })),
  }
}
