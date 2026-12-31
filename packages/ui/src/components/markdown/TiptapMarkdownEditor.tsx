// input: Markdown content, editor configuration, and optional document actions
// output: TipTap editing surface, change notifications and nullable live Markdown snapshots
// pos: Shared Markdown editor used by app document and writing surfaces

import { locateDocumentSearch, type DocumentSearchTarget, type DocumentSearchLocation } from './document-search'
import { FOOTNOTE_DEFINITION, joinFrontmatter, splitFrontmatter } from './manuscript-source'
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { useEditor, EditorContent } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Placeholder from '@tiptap/extension-placeholder'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from './extensions/AnimatedTaskItem'
import { Mathematics } from '@tiptap/extension-mathematics'
import Image from '@tiptap/extension-image'
import FileHandler from '@tiptap/extension-file-handler'
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table'
import { Markdown as OfficialMarkdown } from '@tiptap/markdown'
import type { MarkdownToken, NodeViewRenderer } from '@tiptap/core'
import { Lexer } from 'marked'
import Paragraph from '@tiptap/extension-paragraph'
import type { Node as ProseMirrorNode, ResolvedPos } from '@tiptap/pm/model'
import { closeHistory } from '@tiptap/pm/history'
import type { Editor } from '@tiptap/react'
import { EditorState, NodeSelection, Selection, type Transaction } from '@tiptap/pm/state'
import {
  Bold,
  Code,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Pilcrow,
  Quote,
  Redo2,
  Strikethrough,
  Undo2,
} from 'lucide-react'
import { tiptapCodeBlock } from './TiptapCodeBlockView'
import {
  TiptapBubbleMenus,
  INLINE_MATH_EDIT_EVENT,
  SelectionAiRangeHighlight,
  type TiptapSelectionAiRequest,
  type TiptapSelectionChatRequest,
} from './TiptapBubbleMenus'
import { TiptapSlashMenu } from './TiptapSlashMenu'
import { MermaidBlock } from './extensions/MermaidBlock'
import { looksLikeMermaidSource } from './mermaid-source'
import { LatexBlock } from './extensions/LatexBlock'
import { RichBlockInteractions } from './extensions/RichBlockInteractions'
import { cn } from '../../lib/utils'
import 'katex/dist/katex.min.css'
import './tiptap-editor.css'
import './extensions/animated-task-item.css'

type TableAlignment = 'left' | 'center' | 'right' | null

type GfmTableToken = MarkdownToken & {
  align?: TableAlignment[]
  header?: Array<{ tokens: MarkdownToken[] }>
  rows?: Array<Array<{ tokens: MarkdownToken[] }>>
}

function normalizeTableAlignment(value: unknown): TableAlignment {
  return value === 'left' || value === 'center' || value === 'right' ? value : null
}

const tableAlignmentAttribute = {
  default: null,
  parseHTML: (element: HTMLElement) => normalizeTableAlignment(element.style.textAlign || element.getAttribute('align')),
  renderHTML: ({ align }: { align?: unknown }) => {
    const value = normalizeTableAlignment(align)
    return value ? { style: `text-align: ${value}` } : {}
  },
}

const GfmTableCell = TableCell.extend({
  addAttributes() {
    return { ...this.parent?.(), align: tableAlignmentAttribute }
  },
})

const GfmTableHeader = TableHeader.extend({
  addAttributes() {
    return { ...this.parent?.(), align: tableAlignmentAttribute }
  },
})

const GfmTable = Table.extend({
  parseMarkdown(token, h) {
    const table = token as GfmTableToken
    const createCell = (type: 'tableHeader' | 'tableCell', cell: { tokens: MarkdownToken[] }, column: number) => (
      h.createNode(type, { align: normalizeTableAlignment(table.align?.[column]) }, [
        h.createNode('paragraph', {}, h.parseInline(cell.tokens)),
      ])
    )
    const rows = []

    if (table.header) {
      rows.push(h.createNode('tableRow', {}, table.header.map((cell, column) => createCell('tableHeader', cell, column))))
    }
    for (const row of table.rows ?? []) {
      rows.push(h.createNode('tableRow', {}, row.map((cell, column) => createCell('tableCell', cell, column))))
    }

    return h.createNode('table', undefined, rows)
  },

  renderMarkdown(node, h, context) {
    const markdown = Table.config.renderMarkdown?.(node, h, context) ?? ''
    const alignments = node.content?.[0]?.content?.map((cell) => normalizeTableAlignment(cell.attrs?.align)) ?? []
    if (!alignments.some(Boolean)) return markdown

    const lines = markdown.split('\n')
    const separatorIndex = lines.findIndex((line) => /^\|\s*-{3,}(?:\s*\|\s*-{3,})+\s*\|$/.test(line))
    if (separatorIndex < 0) return markdown

    const separators = lines[separatorIndex]!.slice(1, -1).split('|').map((cell) => cell.trim())
    lines[separatorIndex] = `| ${separators.map((separator, column) => {
      const dashes = '-'.repeat(Math.max(3, separator.length))
      if (alignments[column] === 'left') return `:${dashes}`
      if (alignments[column] === 'center') return `:${dashes}:`
      if (alignments[column] === 'right') return `${dashes}:`
      return dashes
    }).join(' | ')} |`

    return lines.join('\n')
  },
})

export function createTiptapTableKit() {
  return [
    GfmTable.configure({ renderWrapper: true }),
    GfmTableCell,
    GfmTableHeader,
    TableRow,
  ]
}

function useEditorToolbarRefresh(editor: Editor) {
  const [, setVersion] = React.useState(0)

  React.useEffect(() => {
    const refresh = () => setVersion((version) => (version + 1) % 10000)

    editor.on('selectionUpdate', refresh)
    editor.on('transaction', refresh)
    editor.on('update', refresh)

    return () => {
      editor.off('selectionUpdate', refresh)
      editor.off('transaction', refresh)
      editor.off('update', refresh)
    }
  }, [editor])
}

function ToolbarButton({
  title,
  active,
  disabled,
  onClick,
  children,
}: {
  title: string
  active?: boolean
  disabled?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      className={cn('tiptap-toolbar-btn', active && 'is-active')}
      onMouseDown={(event) => {
        event.preventDefault()
      }}
      onClick={() => {
        if (!disabled) onClick()
      }}
    >
      {children}
    </button>
  )
}

export type IncomingContentSyncAction = 'ignore' | 'record' | 'sync'

export interface TiptapMarkdownEditorHandle {
  /** Null means the live editor cannot provide a reliable snapshot. */
  getMarkdownSnapshot(): string | null
  /** Adds blocks after the one holding the caret. False when this file cannot be edited right now. */
  insertMarkdown(markdown: string): boolean
  revealCaret(): void
}

export function getIncomingContentSyncAction({
  previousContent,
  incomingContent,
  currentMarkdown,
  lastEmittedMarkdown,
}: {
  previousContent: string
  incomingContent: string
  currentMarkdown?: string
  lastEmittedMarkdown?: string | null
}): IncomingContentSyncAction {
  if (incomingContent === previousContent) return 'ignore'
  if (lastEmittedMarkdown === incomingContent) return 'record'
  if (currentMarkdown === incomingContent) return 'record'
  return 'sync'
}

function ToolbarDivider() {
  return <div className="tiptap-toolbar-divider" aria-hidden="true" />
}

function TiptapFixedToolbar({
  editor,
  editable,
  accessory,
}: {
  editor: Editor
  editable: boolean
  accessory?: React.ReactNode
}) {
  const { t } = useTranslation()
  useEditorToolbarRefresh(editor)

  const disabled = !editable

  return (
    <div className="tiptap-toolbar" role="toolbar" aria-label={t('editor.toolbar', 'Markdown formatting toolbar')}>
      <div className="tiptap-toolbar-scroll">
        <div className="tiptap-toolbar-group">
          <ToolbarButton title={t('menu.undo', 'Undo')} disabled={disabled} onClick={() => editor.chain().focus().undo().run()}>
            <Undo2 className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title={t('menu.redo', 'Redo')} disabled={disabled} onClick={() => editor.chain().focus().redo().run()}>
            <Redo2 className="h-3.5 w-3.5" />
          </ToolbarButton>
        </div>
        <ToolbarDivider />
        <div className="tiptap-toolbar-group">
          <ToolbarButton title={t('editor.paragraph', 'Paragraph')} disabled={disabled} active={editor.isActive('paragraph')} onClick={() => editor.chain().focus().setParagraph().run()}>
            <Pilcrow className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title={t('editor.heading-1', 'Heading 1')} disabled={disabled} active={editor.isActive('heading', { level: 1 })} onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}>
            <Heading1 className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title={t('editor.heading-2', 'Heading 2')} disabled={disabled} active={editor.isActive('heading', { level: 2 })} onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}>
            <Heading2 className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title={t('editor.heading-3', 'Heading 3')} disabled={disabled} active={editor.isActive('heading', { level: 3 })} onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}>
            <Heading3 className="h-3.5 w-3.5" />
          </ToolbarButton>
        </div>
        <ToolbarDivider />
        <div className="tiptap-toolbar-group">
          <ToolbarButton title={t('editor.bold', 'Bold')} disabled={disabled} active={editor.isActive('bold')} onClick={() => editor.chain().focus().toggleBold().run()}>
            <Bold className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title={t('editor.italic', 'Italic')} disabled={disabled} active={editor.isActive('italic')} onClick={() => editor.chain().focus().toggleItalic().run()}>
            <Italic className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title={t('editor.strikethrough', 'Strikethrough')} disabled={disabled} active={editor.isActive('strike')} onClick={() => editor.chain().focus().toggleStrike().run()}>
            <Strikethrough className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title={t('editor.inlineCode', 'Inline code')} disabled={disabled} active={editor.isActive('code')} onClick={() => editor.chain().focus().toggleCode().run()}>
            <Code className="h-3.5 w-3.5" />
          </ToolbarButton>
        </div>
        <ToolbarDivider />
        <div className="tiptap-toolbar-group">
          <ToolbarButton title={t('editor.bullet-list', 'Bullet list')} disabled={disabled} active={editor.isActive('bulletList')} onClick={() => editor.chain().focus().toggleBulletList().run()}>
            <List className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title={t('editor.ordered-list', 'Numbered list')} disabled={disabled} active={editor.isActive('orderedList')} onClick={() => editor.chain().focus().toggleOrderedList().run()}>
            <ListOrdered className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title={t('editor.task-list', 'Task list')} disabled={disabled} active={editor.isActive('taskList')} onClick={() => editor.chain().focus().toggleTaskList().run()}>
            <ListChecks className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title={t('editor.blockquote', 'Quote')} disabled={disabled} active={editor.isActive('blockquote')} onClick={() => editor.chain().focus().toggleBlockquote().run()}>
            <Quote className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title={t('editor.horizontal-rule', 'Divider')} disabled={disabled} onClick={() => editor.chain().focus().setHorizontalRule().run()}>
            <Minus className="h-3.5 w-3.5" />
          </ToolbarButton>
        </div>
      </div>
      {accessory ? (
        <div className="tiptap-toolbar-group tiptap-toolbar-accessory">
          <ToolbarDivider />
          {accessory}
        </div>
      ) : null}
    </div>
  )
}


export function getOfficialMarkdown(editor: Editor, original = '', header = ''): string | null {
  if (editor.isDestroyed) return null
  try {
    let markdown = editor.getMarkdown()
    if (typeof markdown !== 'string') return null
    // MarkdownManager collapses whitespace-only documents, including paragraph breaks.
    if (!markdown) {
      const { doc } = editor.state
      const text = doc.textBetween(0, doc.content.size, '\n')
      if (!/^\s*$/.test(text)) return null
      const json = doc.toJSON()
      if (!doc.content.content.some(node => node.attrs.blankMarker)) return joinFrontmatter(header, text)
      markdown = editor.markdown!.renderNodes(json, json)
    }
    const ending = original.match(/\r?\n$/)?.[0]
    return joinFrontmatter(header, ending && !markdown.endsWith('\n') ? markdown + ending : markdown)
  } catch {
    return null
  }
}

function forceShikiDecorations(editor: any) {
  try {
    if (editor?.isDestroyed) return
    const tr = editor.view?.state.tr.setMeta('shikiPluginForceDecoration', true)
    if (tr) {
      editor.view?.dispatch(tr)
    }
  } catch {
    // Best-effort refresh only.
  }
}

function scheduleShikiRefresh(editor: any) {
  // Chapter switches already pay for markdown setContent on the critical path.
  // Force-decorating immediately + three timed passes competes with first paint
  // after project entry. Defer the first pass to idle/rAF; keep one short retry
  // for async highlighter readiness without stacking 3 timer storms.
  const run = () => {
    if (!editor?.isDestroyed) forceShikiDecorations(editor)
  }

  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(run, { timeout: 120 })
  } else {
    requestAnimationFrame(() => {
      setTimeout(run, 0)
    })
  }

  setTimeout(run, 220)
}

const INLINE_DOUBLE_DOLLAR_REGEX = /\$\$([^\n]+?)\$\$/g
const CURRENCY_RANGE_REGEX = /\$(\d[\dA-Za-z.,]*\s*[–-]\s*)\$(\d[\dA-Za-z.,]*)/g
const CURRENCY_AMOUNT_REGEX = /\$(\d[\dA-Za-z.,]*)/g

// Restore every string in the parsed tree, including mark and node attributes
// (URLs, image titles, LaTeX, etc.), before ProseMirror sees the document.
function restoreDollars(value: object, marker: string) {
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === 'string') Reflect.set(value, key, child.replaceAll(marker, '$'))
    else if (child && typeof child === 'object') restoreDollars(child, marker)
  }
}

function currencyMarker(markdown: string): string {
  // Marked uses the symbol class of '$' to decide where emphasis can close.
  for (let code = 0x20a0; code <= 0x20c0; code++) {
    const symbol = String.fromCharCode(code)
    if (!markdown.includes(symbol)) return symbol
  }

  // A distinct first symbol prevents a match from overlapping adjacent text.
  let suffix = '₡'
  while (markdown.includes('₠' + suffix)) suffix += suffix
  return '₠' + suffix
}

export function parseManuscript(editor: Editor, markdown: string) {
  const parser = editor.markdown!
  if (!markdown.includes('$')) return parser.parse(markdown)

  // Keep main's order: protect same-line formulas, mask amounts, then let
  // Mathematics parse the normalized Markdown. Never reserve a user's ¤.
  const marker = currencyMarker(markdown)

  const normalized = markdown.split(INLINE_DOUBLE_DOLLAR_REGEX).map((part, index) => {
    if (index % 2) return '$' + part + '$'
    return part
      .replace(CURRENCY_RANGE_REGEX, (_, left, right) => marker + left + marker + right)
      .replace(CURRENCY_AMOUNT_REGEX, (_, amount) => marker + amount)
  }).join('')
  const parsed = parser.parse(normalized)
  restoreDollars(parsed, marker)
  return parsed
}

// ProseMirror cannot mix block and inline children. Keep standalone and pasted
// images as blocks, but parse images inside text as inline atoms.
export const ManuscriptImages = [
  Image.extend({ markdownTokenName: 'blockImage' }).configure({ allowBase64: true }),
  Image.extend({
    name: 'inlineImage',
    markdownTokenName: 'image',
    parseMarkdown: token => ({
      type: 'inlineImage', attrs: { src: token.href, title: token.title, alt: token.text },
    }),
    addCommands: () => ({}),
    addInputRules: () => [],
  }).configure({ inline: true, allowBase64: true }),
]

/**
 * Shows an image from where the host can load it. Only the screen uses the
 * resolved address: copying and saving keep the one written in the file.
 */
function imageView(resolve: (src: string) => string): NodeViewRenderer {
  return ({ node }) => {
    const dom = document.createElement('img')
    const show = ({ attrs }: ProseMirrorNode) => {
      dom.dataset.source = attrs.src ?? ''
      dom.src = resolve(attrs.src ?? '')
      dom.alt = attrs.alt ?? ''
      dom.title = attrs.title ?? ''
    }
    show(node)
    return {
      dom,
      update(next) {
        if (next.type !== node.type) return false
        show(next)
        return true
      },
    }
  }
}

// The standard serializer writes these unescaped, so a paragraph that reads
// "1. 第一步" or "# 话题" would reopen as a list or a heading.
function escapeBlockMarkers(markdown: string): string {
  return markdown
    .replace(/^( {0,3})(#{1,6}(?=\s|$)|[-+](?=\s|$)|-{2,}(?=\s*$)|=+(?=\s*$))/gm, '$1\\$2')
    .replace(/^( {0,3}\d{1,9})([.)])(?=\s|$)/gm, '$1\\$2')
}

// Limit relaxed escaping to unmarked prose. Keep the standard serializer for
// literal escapes, links, emphasis, code, and anything resembling HTML.
export const ProseParagraph = Paragraph.extend({
  addAttributes() {
    // `&nbsp;` alone on a line loads as an empty paragraph. Remember the source text,
    // because the standard serializer writes the first empty paragraph as nothing.
    return { ...this.parent?.(), blankMarker: { default: null, rendered: false, keepOnSplit: false } }
  },
  parseMarkdown(token, helpers) {
    if (token.tokens?.length === 1 && token.tokens[0]?.type === 'image') {
      return helpers.parseChildren([{ ...token.tokens[0], type: 'blockImage' }])
    }
    const node = Paragraph.config.parseMarkdown!(token, helpers)
    if (!('type' in node) || node.type !== 'paragraph' || node.content?.length) return node
    // Empty HTML elements have separate opening and closing tokens.
    const blankMarker = token.tokens?.map(part => part.raw).join('')
    return blankMarker ? { ...node, attrs: { blankMarker } } : node
  },
  renderMarkdown(node, helpers, context) {
    const content = node.content ?? []
    if (!content.length && node.attrs?.blankMarker) return node.attrs.blankMarker
    if (content.every(child => child.type === 'hardBreak' || (child.type === 'text' && !child.marks?.length))) {
      const text = content.map(child => child.text ?? '\n').join('')
      if (/[<>\[\]*_~]|&nbsp;/.test(text) && !/[\\`]|&(?!nbsp;)/.test(text) && text !== '&nbsp;'
        && !FOOTNOTE_DEFINITION.test(text)
        // A list item would turn a leading `[ ]` into its checkbox.
        && !(context?.parentType === 'listItem' && /^\s*\[[ xX]\]/.test(text))) {
        const markdown = content.map(child => child.text ?? '  \n').join('')
        const tokens = Lexer.lex(markdown)
        const inline = tokens.length === 1 && tokens[0]?.type === 'paragraph' ? tokens[0].tokens ?? [] : []
        if (inline.every(token => token.type === 'text' || token.type === 'br')
          && inline.map(token => token.type === 'text' ? token.text : '\n').join('') === text) return markdown
      }
    }
    return escapeBlockMarkers(Paragraph.config.renderMarkdown!(node, helpers, context))
  },
})

/** Turns `before` into `after` without a replacement ever crossing a block boundary. */
function patchBlock(tr: Transaction, before: ProseMirrorNode, after: ProseMirrorNode, start: number) {
  if (before.isTextblock) {
    const from = before.content.findDiffStart(after.content)
    if (from === null) return
    const end = before.content.findDiffEnd(after.content)!
    // Repeated text can make the forward and backward scans overlap.
    const overlap = Math.max(0, from - Math.min(end.a, end.b))
    tr.replace(start + from, start + end.a + overlap, after.slice(from, end.b + overlap))
    return
  }

  let first = 0
  let last = before.childCount
  let lastAfter = after.childCount
  let from = start
  let to = start + before.content.size
  while (first < last && first < lastAfter && before.child(first).eq(after.child(first))) {
    from += before.child(first++).nodeSize
  }
  while (last > first && lastAfter > first && before.child(last - 1).eq(after.child(lastAfter - 1))) {
    to -= before.child(--last).nodeSize
    lastAfter--
  }
  if (last !== lastAfter) {
    tr.replaceWith(from, to, after.content.content.slice(first, lastAfter))
    return
  }
  // Separate edits above and below the caret must not replace the block between
  // them. Work backwards so the original offsets remain valid.
  while (last > first) {
    const old = before.child(--last)
    const node = after.child(last)
    to -= old.nodeSize
    if (old.type === node.type && !old.isLeaf
      && old.type.validContent(old.content) && node.type.validContent(node.content)) {
      for (const [name, value] of Object.entries(node.attrs)) {
        if (old.attrs[name] !== value) tr.setNodeAttribute(to, name, value)
      }
      patchBlock(tr, old, node, to + 1)
    } else {
      tr.replaceWith(to, to + old.nodeSize, node)
    }
  }
}

/** ProseMirror's default would select a nearby divider or image, and the next key would replace it. */
function caretNear(position: ResolvedPos): Selection {
  return Selection.findFrom(position, 1, true) ?? Selection.findFrom(position, -1, true) ?? Selection.near(position)
}

export function applyMarkdownReload(editor: Editor, markdown: string) {
  const { state, schema } = editor
  const parsed = parseManuscript(editor, markdown)
  let next = parsed.content?.length ? schema.nodeFromJSON(parsed) : schema.topNodeType.createAndFill()!
  // The editor keeps an empty paragraph after a final table or list. Expect it here
  // too, otherwise every such reload would look like a changed block count.
  const { lastChild } = state.doc
  if (lastChild?.type.name === 'paragraph' && !lastChild.childCount && next.lastChild!.type !== lastChild.type) {
    next = next.copy(next.content.addToEnd(lastChild.type.create()))
  }

  const reload = () => closeHistory(state.tr).setMeta('addToHistory', false).setMeta('preventUpdate', true)
  let tr = reload()
  let exact = false
  try {
    patchBlock(tr, state.doc, next, 0)
    exact = tr.doc.eq(next)
  } catch {
    // Markdown can parse into content the schema rejects, even when each individual node parses.
  }
  // Correct text outranks the caret and undo steps that a full replacement gives up.
  if (!exact) tr = reload().replaceWith(0, state.doc.content.size, next)
  const { selection } = tr
  if (selection instanceof NodeSelection
    && !(state.selection instanceof NodeSelection && state.selection.node.eq(selection.node))) {
    tr.setSelection(caretNear(selection.$from))
  }
  if (tr.docChanged) editor.view.dispatch(tr)
}

/**
 * Inserts Markdown as blocks of its own after the one holding the caret, as one undo step.
 * A caret still at the very start was never placed, so the text goes to the end.
 */
export function insertManuscriptBlocks(editor: Editor, markdown: string): boolean {
  const { doc, schema, selection, tr } = editor.state
  const parsed = parseManuscript(editor, markdown)
  if (!parsed.content?.length) return false
  const blocks = schema.nodeFromJSON(parsed).content
  const { $to } = selection
  const placed = !selection.empty || !selection.eq(caretNear(doc.resolve(0)))
  const end = !placed ? doc.content.size : $to.depth ? $to.after(1) : $to.pos
  const before = doc.resolve(end).nodeBefore
  const blank = before?.type.name === 'paragraph' && !before.childCount && !before.attrs.blankMarker
  const start = blank ? end - before.nodeSize : end
  closeHistory(tr).replaceWith(start, end, blocks)
  // Behind the inserted text, so that a second insertion follows the first.
  const caret = tr.doc.resolve(start + blocks.size)
  tr.setSelection(Selection.findFrom(caret, -1, true) ?? caretNear(caret))
  editor.view.dispatch(tr.scrollIntoView())
  return true
}

const MERMAID_FILE_EXTENSIONS = new Set(['mmd', 'mermaid'])

export function isMermaidFilename(fileName: string): boolean {
  const ext = fileName.toLowerCase().split('.').pop()
  return ext != null && MERMAID_FILE_EXTENSIONS.has(ext)
}

export function extractMermaidSource(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null

  const fenced = trimmed.match(/^```mermaid\s*\n([\s\S]*?)\n```$/i)
  if (fenced?.[1]) {
    const source = fenced[1].trim()
    return source.length > 0 ? source : null
  }

  return looksLikeMermaidSource(trimmed) ? trimmed : null
}

async function readFileAsDataUrl(file: File): Promise<string> {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (typeof result === 'string') resolve(result)
      else reject(new Error('Failed to read file as data URL'))
    }
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'))
    reader.readAsDataURL(file)
  })
}

async function readImageDimensions(src: string): Promise<{ width: number; height: number } | null> {
  return await new Promise((resolve) => {
    const image = new globalThis.Image()
    image.onload = () => {
      if (!image.naturalWidth || !image.naturalHeight) {
        resolve(null)
        return
      }
      resolve({ width: image.naturalWidth, height: image.naturalHeight })
    }
    image.onerror = () => resolve(null)
    image.src = src
  })
}

function insertMermaidBlock(editor: NonNullable<ReturnType<typeof useEditor>>, source: string, pos?: number) {
  const payload = {
    type: 'mermaidBlock',
    attrs: { code: source },
  }

  const chain = editor.chain().focus()
  if (typeof pos === 'number') chain.setTextSelection(pos)
  chain.insertContent(payload).run()
}

export function insertImageNode(
  editor: NonNullable<ReturnType<typeof useEditor>>,
  src: string,
  pos?: number,
  dimensions?: { width: number; height: number } | null,
) {
  const chain = editor.chain().focus()
  if (typeof pos === 'number') chain.setTextSelection(pos)
  chain.insertContent([{
    type: 'image',
    attrs: {
      src,
      ...(dimensions?.width && dimensions?.height
        ? { width: dimensions.width, height: dimensions.height }
        : {}),
    },
  }, { type: 'paragraph' }]).run()
}

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? React.useEffect : React.useLayoutEffect

async function handleDroppedOrPastedFiles(
  editor: NonNullable<ReturnType<typeof useEditor>>,
  files: File[],
  signal: AbortSignal,
  pos?: number,
): Promise<void> {
  for (const file of files) {
    if (file.type.startsWith('image/')) {
      const src = await readFileAsDataUrl(file)
      if (signal.aborted) return
      const dimensions = await readImageDimensions(src)
      if (signal.aborted || editor.isDestroyed || !editor.isEditable) return
      insertImageNode(editor, src, pos, dimensions)
      // In an empty document Chromium keeps typing above the new image, although the DOM
      // selection already reads as the paragraph below it. Setting it again clears that.
      editor.view.dom.ownerDocument.getSelection()?.removeAllRanges()
      editor.view.focus()
      continue
    }

    if (!isMermaidFilename(file.name)) continue
    const text = await file.text()
    const source = extractMermaidSource(text) ?? text.trim()
    if (signal.aborted || editor.isDestroyed || !editor.isEditable) return
    if (!source) continue
    insertMermaidBlock(editor, source, pos)
  }
}

export interface TiptapMarkdownEditorProps {
  searchTarget?: DocumentSearchTarget
  onSearchLocation?: (location: DocumentSearchLocation, source?: string) => void
  /** Markdown string content */
  content: string
  /** Optional owning document identity for observable content synchronization. */
  contentIdentity?: string
  ariaLabel?: string
  loading?: boolean
  positions?: Map<string, { head: number; scrollTop: number }>
  /** Called when content changes */
  onUpdate?: (markdown: string) => void
  /** Called when the document changes without forcing a Markdown snapshot. */
  onDocumentChanged?: () => void
  onSyncedText?: (text: string) => void
  /** Placeholder text when empty */
  placeholder?: string
  className?: string
  /** Whether the editor is editable */
  editable?: boolean
  /** Show a fixed formatting toolbar above the editable document. */
  showToolbar?: boolean
  /** Optional document action rendered at the end of the fixed toolbar. */
  toolbarAccessory?: React.ReactNode
  /** Visual surface tuned for the current document type. */
  surface?: 'default' | 'manuscript'
  /** Show a subtle line-number gutter for long-form editing surfaces. */
  showLineNumbers?: boolean
  /** Optional fixed status content in the lower-right corner of the editor. */
  bottomRightAccessory?: React.ReactNode
  /** Called when the user asks AI to work on the current text selection. */
  onAskAiForSelection?: (request: TiptapSelectionAiRequest) => Promise<string | void>
  /** Called when the user adds the current text selection to the chat draft. */
  onAddSelectionToChat?: (request: TiptapSelectionChatRequest) => void
  /** Where to load an image from, for example one stored next to the file. */
  resolveImageSrc?: (src: string) => string
}

export const TiptapMarkdownEditor = React.forwardRef<TiptapMarkdownEditorHandle, TiptapMarkdownEditorProps>(function TiptapMarkdownEditor({
  content,
  contentIdentity,
  ariaLabel,
  loading,
  positions,
  searchTarget,
  onSearchLocation,
  onUpdate,
  onDocumentChanged,
  onSyncedText,
  placeholder = 'Write something...',
  className,
  editable = true,
  showToolbar = false,
  toolbarAccessory,
  surface = 'default',
  showLineNumbers = false,
  bottomRightAccessory,
  onAskAiForSelection,
  onAddSelectionToChat,
  resolveImageSrc,
}, ref) {
  const { t } = useTranslation()
  const resolveImageSrcRef = React.useRef(resolveImageSrc)
  resolveImageSrcRef.current = resolveImageSrc
  const translate = React.useRef(t)
  translate.current = t
  const onUpdateRef = React.useRef(onUpdate)
  onUpdateRef.current = onUpdate
  const onDocumentChangedRef = React.useRef(onDocumentChanged)
  onDocumentChangedRef.current = onDocumentChanged
  const lastEmittedMarkdownRef = React.useRef<string | null>(null)
  const hasLocalEditsRef = React.useRef(false)
  const handledSearchRef = React.useRef<string | null>(null)
  const isApplyingExternalContentRef = React.useRef(false)
  const [bubbleMenuAppendTo, setBubbleMenuAppendTo] = React.useState<HTMLElement | null>(null)
  const [bubbleMenuScrollTarget, setBubbleMenuScrollTarget] = React.useState<HTMLElement | null>(null)

  // Ref for the editor instance — used by the InlineMath onClick callback
  // which is created at extension-configure time (before useEditor returns).
  const editorRef = React.useRef<Editor | null>(null)

  // A single editor is reused across files. Invalidate pending reads even on A → B → A.
  const fileReads = React.useRef<AbortController | null>(null)
  useIsomorphicLayoutEffect(() => {
    const controller = new AbortController()
    fileReads.current = controller
    return () => controller.abort()
  }, [contentIdentity])

  const extensions = React.useMemo(() => {
    const base = [
      StarterKit.configure({
        codeBlock: false,
        paragraph: false,
        heading: { levels: [1, 2, 3] },
      }),
      ProseParagraph,
      TaskList,
      TaskItem.configure({
        nested: true,
      }),
      tiptapCodeBlock.configure({
        themes: { light: 'github-light', dark: 'github-dark' },
      }),
      MermaidBlock,
      LatexBlock,
      Placeholder.configure({ placeholder }),
      ...ManuscriptImages.map(image => image.extend({
        addNodeView: () => imageView(src => resolveImageSrcRef.current?.(src) ?? src),
      })),
      ...createTiptapTableKit(),
      FileHandler.configure({
        onPaste: async (editor, files) => {
          if (!editor.isEditable || files.length === 0 || !fileReads.current) return
          await handleDroppedOrPastedFiles(editor as NonNullable<ReturnType<typeof useEditor>>, files, fileReads.current.signal)
        },
        onDrop: async (editor, files, pos) => {
          if (!editor.isEditable || files.length === 0 || !fileReads.current) return
          await handleDroppedOrPastedFiles(editor as NonNullable<ReturnType<typeof useEditor>>, files, fileReads.current.signal, pos)
        },
      }),
      RichBlockInteractions,
      SelectionAiRangeHighlight,
      TiptapSlashMenu.configure({ translate: (key, fallback) => translate.current(key, fallback) }),
    ]

    return [
      ...base,
      Mathematics.configure({
        inlineOptions: {
          onClick: (_node, pos) => {
            const e = editorRef.current
            if (!e) return
            e.chain().focus().setNodeSelection(pos).run()
            // Emit after selection so BubbleMenu mounts, then the event activates the input
            queueMicrotask(() => (e as any).emit(INLINE_MATH_EDIT_EVENT))
          },
        },
        katexOptions: {
          throwOnError: false,
          strict: false,
        },
      }),
      OfficialMarkdown.configure({
        markedOptions: {
          gfm: true,
        },
      }),
    ]
  }, [placeholder])

  const initial = React.useMemo(() => splitFrontmatter(content), [content])
  // Fixed at load: text typed below the header must never be absorbed into it.
  const headerRef = React.useRef(initial.header)

  const editor = useEditor({
    extensions,
    immediatelyRender: false,
    onBeforeCreate({ editor }) {
      const parsed = parseManuscript(editor, initial.body)
      // Let TipTap create its default paragraph for an empty document.
      if (parsed.content?.length) editor.options.content = parsed
    },
    editable,
    editorProps: {
      attributes: {
        class: 'tiptap-prose outline-none',
        role: 'textbox',
        'aria-multiline': 'true',
      },
      handlePaste: (_view, event) => {
        const activeEditor = editorRef.current
        if (!activeEditor?.isEditable) return false
        if (event.clipboardData?.files?.length) return false

        const text = event.clipboardData?.getData('text/plain') ?? ''
        const source = extractMermaidSource(text)
        if (!source) return false

        insertMermaidBlock(activeEditor, source)
        return true
      },
      handleDrop: (view, event) => {
        const activeEditor = editorRef.current
        if (!activeEditor?.isEditable) return false
        if (event.dataTransfer?.files?.length) return false

        const text = event.dataTransfer?.getData('text/plain') ?? ''
        const source = extractMermaidSource(text)
        if (!source) return false

        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos
        insertMermaidBlock(activeEditor, source, pos)
        return true
      },
    },
    onCreate: ({ editor }) => {
      queueMicrotask(() => {
        scheduleShikiRefresh(editor)
      })
    },
    onUpdate: ({ editor, transaction }) => {
      if (isApplyingExternalContentRef.current || !transaction.docChanged || !editor.isEditable) return
      hasLocalEditsRef.current = true
      if (onUpdateRef.current) {
        const md = getOfficialMarkdown(editor, prevContentRef.current, headerRef.current)
        if (md !== null) {
          lastEmittedMarkdownRef.current = md
          onUpdateRef.current(md)
        }
      }
      onDocumentChangedRef.current?.()
    },
  }, [extensions])

  // Keep editorRef in sync for the InlineMath onClick callback
  editorRef.current = editor

  // Sync editable prop
  React.useEffect(() => {
    if (editor && editor.isEditable !== editable) {
      editor.setEditable(editable, false)
    }
  }, [editor, editable])

  useIsomorphicLayoutEffect(() => {
    if (!editor) return
    if (ariaLabel) editor.view.dom.setAttribute('aria-label', ariaLabel)
    else editor.view.dom.removeAttribute('aria-label')
  }, [editor, ariaLabel])

  // Capture the selection and scroll position before this editor is detached.
  useIsomorphicLayoutEffect(() => {
    if (!editor || !positions || !contentIdentity || loading) return
    const scroller = editor.view.dom.closest<HTMLElement>('.tiptap-editor-content')
    if (!scroller) return
    return () => {
      positions.set(contentIdentity, {
        head: editor.state.selection.head,
        scrollTop: scroller.scrollTop,
      })
    }
  }, [editor, positions, contentIdentity, loading])

  const prevIdentityRef = React.useRef(contentIdentity)
  const prevContentRef = React.useRef(content)
  const [syncedContent, setSyncedContent] = React.useState<{ identity: string; content: string } | null>(null)
  React.useImperativeHandle(ref, () => ({
    getMarkdownSnapshot() {
      if (!editor || syncedContent?.identity !== contentIdentity) return null
      return getOfficialMarkdown(editor, prevContentRef.current, headerRef.current)
    },
    insertMarkdown(markdown) {
      if (!editor?.isEditable || syncedContent?.identity !== contentIdentity) return false
      return insertManuscriptBlocks(editor, markdown)
    },
    revealCaret() {
      editor?.chain().focus().scrollIntoView().run()
    },
  }), [editor, contentIdentity, syncedContent?.identity])

  React.useEffect(() => {
    const acknowledgeContent = () => {
      if (editor && onSyncedText) onSyncedText(editor.getText())
      if (contentIdentity !== undefined) setSyncedContent({ identity: contentIdentity, content })
    }
    if (editor) {
      const switched = prevIdentityRef.current !== contentIdentity
      const fastSyncAction = getIncomingContentSyncAction({
        previousContent: prevContentRef.current,
        incomingContent: content,
        lastEmittedMarkdown: lastEmittedMarkdownRef.current,
      })
      if (!switched && fastSyncAction !== 'sync') {
        if (fastSyncAction === 'record') {
          prevContentRef.current = content
        }
        acknowledgeContent()
        return
      }

      const currentMd = switched ? null : getOfficialMarkdown(editor, prevContentRef.current, headerRef.current)
      const syncAction = getIncomingContentSyncAction({
        previousContent: prevContentRef.current,
        incomingContent: content,
        currentMarkdown: currentMd ?? undefined,
      })

      if (!switched && syncAction === 'ignore') { acknowledgeContent(); return }

      if (!switched && syncAction === 'record') {
        prevContentRef.current = content
        acknowledgeContent()
        return
      }

      // A file opens empty and receives its text under the same identity.
      const opening = switched || (!prevContentRef.current && !hasLocalEditsRef.current)
      try {
        isApplyingExternalContentRef.current = true
        hasLocalEditsRef.current = false
        const { header, body } = splitFrontmatter(content)
        if (opening) {
          editor.commands.setContent(parseManuscript(editor, body), { emitUpdate: false })
          // Rebuild plugin state even for identical bodies to discard undo AND redo.
          const { doc, plugins } = editor.state
          editor.view.updateState(EditorState.create({ doc, plugins, selection: caretNear(doc.resolve(0)) }))
        } else {
          applyMarkdownReload(editor, body)
        }
        headerRef.current = header
        prevIdentityRef.current = contentIdentity
        lastEmittedMarkdownRef.current = null
      } finally {
        isApplyingExternalContentRef.current = false
      }

      prevContentRef.current = content
      acknowledgeContent()
      queueMicrotask(() => {
        if (!editor.isDestroyed) {
          scheduleShikiRefresh(editor)
        }
      })
    }
  }, [editor, content, contentIdentity, onSyncedText])

  // Two files can name different images alike. The editor keeps the view of an unchanged node.
  React.useEffect(() => {
    editor?.view.dom.querySelectorAll<HTMLImageElement>('img[data-source]').forEach(image => {
      const src = resolveImageSrcRef.current?.(image.dataset.source!) ?? image.dataset.source!
      if (image.getAttribute('src') !== src) image.src = src
    })
  }, [editor, contentIdentity, content])

  // Restore a remembered location after the document has been loaded. Search runs
  // in the following effect and intentionally takes precedence over this restore.
  React.useEffect(() => {
    if (!editor || !positions || !contentIdentity || loading) return
    const scroller = editor.view.dom.closest<HTMLElement>('.tiptap-editor-content')
    if (!scroller) return
    const saved = positions.get(contentIdentity)
    if (saved) {
      const position = editor.state.doc.resolve(Math.min(saved.head, editor.state.doc.content.size))
      editor.view.dispatch(editor.state.tr.setSelection(caretNear(position)).setMeta('addToHistory', false))
    }
    scroller.scrollTop = saved?.scrollTop ?? 0
  }, [editor, positions, contentIdentity, loading])

  React.useEffect(() => {
    if (!editor || !searchTarget || handledSearchRef.current === searchTarget.requestId) return
    const source = hasLocalEditsRef.current
      ? getOfficialMarkdown(editor, prevContentRef.current, headerRef.current)
      : content
    handledSearchRef.current = searchTarget.requestId
    if (source === null) {
      onSearchLocation?.({ status: 'not-visible' }, source ?? undefined)
      return
    }
    const location = locateDocumentSearch(source, searchTarget, editor.state.doc, value =>
      editor.schema.nodeFromJSON(parseManuscript(editor, splitFrontmatter(value).body)))
    if (location.from !== undefined && location.to !== undefined) {
      const { from, to } = location
      editor.chain().focus().setTextSelection({ from, to }).scrollIntoView().run()
      if (!editor.isEditable) {
        // ProseMirror only syncs a read-only DOM selection if one is already inside the view.
        const start = editor.view.domAtPos(from)
        const end = editor.view.domAtPos(to)
        editor.view.dom.ownerDocument.getSelection()?.setBaseAndExtent(start.node, start.offset, end.node, end.offset)
      }
    }
    onSearchLocation?.(location, source ?? undefined)
  }, [editor, searchTarget, content, onSearchLocation])


  return (
    <div
      ref={setBubbleMenuAppendTo}
      data-editor-synced-path={syncedContent?.identity === contentIdentity && syncedContent?.content === content ? contentIdentity : undefined}
      className={cn(
        'tiptap-editor',
        showToolbar && 'tiptap-editor--with-toolbar',
        surface === 'manuscript' && 'tiptap-editor--manuscript',
        showLineNumbers && 'tiptap-editor--line-numbers',
        className
      )}
    >
      {editor && showToolbar && (
        <TiptapFixedToolbar editor={editor} editable={editable} accessory={toolbarAccessory} />
      )}
      <div ref={setBubbleMenuScrollTarget} className="tiptap-editor-content">
        <EditorContent editor={editor} />
      </div>
      {editor && editable && (
        <TiptapBubbleMenus
          editor={editor}
          appendTo={bubbleMenuAppendTo}
          scrollTarget={bubbleMenuScrollTarget}
          onAskAiForSelection={onAskAiForSelection}
          onAddSelectionToChat={onAddSelectionToChat}
        />
      )}
      {bottomRightAccessory ? (
        <div className="tiptap-editor-status-badge">
          {bottomRightAccessory}
        </div>
      ) : null}
    </div>
  )
})
