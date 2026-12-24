// input: Markdown content, editor configuration, and optional document actions
// output: TipTap editing surface, change notifications and nullable live Markdown snapshots
// pos: Shared Markdown editor used by app document and writing surfaces

import { locateDocumentSearch, type DocumentSearchTarget, type DocumentSearchLocation } from './document-search'
import * as React from 'react'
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
import { Extension, type MarkdownToken } from '@tiptap/core'
import { Lexer } from 'marked'
import Paragraph from '@tiptap/extension-paragraph'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { closeHistory } from '@tiptap/pm/history'
import type { Editor } from '@tiptap/react'
import { EditorState } from '@tiptap/pm/state'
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
  useEditorToolbarRefresh(editor)

  const disabled = !editable

  return (
    <div className="tiptap-toolbar" role="toolbar" aria-label="Markdown formatting toolbar">
      <div className="tiptap-toolbar-scroll">
        <div className="tiptap-toolbar-group">
          <ToolbarButton title="Undo" disabled={disabled} onClick={() => editor.chain().focus().undo().run()}>
            <Undo2 className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Redo" disabled={disabled} onClick={() => editor.chain().focus().redo().run()}>
            <Redo2 className="h-3.5 w-3.5" />
          </ToolbarButton>
        </div>
        <ToolbarDivider />
        <div className="tiptap-toolbar-group">
          <ToolbarButton title="Paragraph" disabled={disabled} active={editor.isActive('paragraph')} onClick={() => editor.chain().focus().setParagraph().run()}>
            <Pilcrow className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Heading 1" disabled={disabled} active={editor.isActive('heading', { level: 1 })} onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}>
            <Heading1 className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Heading 2" disabled={disabled} active={editor.isActive('heading', { level: 2 })} onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}>
            <Heading2 className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Heading 3" disabled={disabled} active={editor.isActive('heading', { level: 3 })} onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}>
            <Heading3 className="h-3.5 w-3.5" />
          </ToolbarButton>
        </div>
        <ToolbarDivider />
        <div className="tiptap-toolbar-group">
          <ToolbarButton title="Bold" disabled={disabled} active={editor.isActive('bold')} onClick={() => editor.chain().focus().toggleBold().run()}>
            <Bold className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Italic" disabled={disabled} active={editor.isActive('italic')} onClick={() => editor.chain().focus().toggleItalic().run()}>
            <Italic className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Strikethrough" disabled={disabled} active={editor.isActive('strike')} onClick={() => editor.chain().focus().toggleStrike().run()}>
            <Strikethrough className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Inline code" disabled={disabled} active={editor.isActive('code')} onClick={() => editor.chain().focus().toggleCode().run()}>
            <Code className="h-3.5 w-3.5" />
          </ToolbarButton>
        </div>
        <ToolbarDivider />
        <div className="tiptap-toolbar-group">
          <ToolbarButton title="Bullet list" disabled={disabled} active={editor.isActive('bulletList')} onClick={() => editor.chain().focus().toggleBulletList().run()}>
            <List className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Numbered list" disabled={disabled} active={editor.isActive('orderedList')} onClick={() => editor.chain().focus().toggleOrderedList().run()}>
            <ListOrdered className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Task list" disabled={disabled} active={editor.isActive('taskList')} onClick={() => editor.chain().focus().toggleTaskList().run()}>
            <ListChecks className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Quote" disabled={disabled} active={editor.isActive('blockquote')} onClick={() => editor.chain().focus().toggleBlockquote().run()}>
            <Quote className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Divider" disabled={disabled} onClick={() => editor.chain().focus().setHorizontalRule().run()}>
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


export function getOfficialMarkdown(editor: Editor, original = ''): string | null {
  if (editor.isDestroyed) return null
  try {
    const markdown = editor.getMarkdown()
    if (typeof markdown !== 'string') return null
    // MarkdownManager collapses whitespace-only documents, including paragraph breaks.
    if (!markdown) {
      const { doc } = editor.state
      const text = doc.textBetween(0, doc.content.size, '\n')
      return /^\s*$/.test(text) ? text : null
    }
    const ending = original.match(/\r?\n$/)?.[0]
    return ending && !markdown.endsWith('\n') ? markdown + ending : markdown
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

// Consume the currency sign before inline math can pair it with the next price.
// Marked handles code spans, fences and link destinations outside this tokenizer.
export const Currency = Extension.create({
  name: 'currency',
  markdownTokenizer: {
    name: 'currency',
    level: 'inline',
    start: source => source.search(/\$\d/),
    tokenize: source => /^\$\d/.test(source) && !/^\$\d[^\s$]*\$(?!\d)/.test(source)
      ? { type: 'text', raw: '$', text: '$' }
      : undefined,
  },
})

export function preprocessMarkdownForOfficial(markdown: string): string {
  if (!markdown.includes('$$')) return markdown
  // Convert same-line formulas to inline math only outside code.
  return markdown.replace(
    /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*\r?$|`[^`\n]*`|\$\$([^\n]+?)\$\$/gm,
    (raw, _fence, latex?: string) => latex === undefined ? raw : `$${latex}$`,
  )
}

// Limit relaxed escaping to unmarked prose. Keep the standard serializer for
// literal escapes, links, emphasis, code, and anything resembling HTML.
export const ProseParagraph = Paragraph.extend({
  renderMarkdown(node, helpers, context) {
    const child = node.content?.length === 1 ? node.content[0] : undefined
    if (child?.type === 'text' && !child.marks?.length && child.text) {
      const text = child.text
      if (/[<>\[\]*_~]|&nbsp;/.test(text) && !/[\\`]|&(?!nbsp;)/.test(text) && text !== '&nbsp;') {
        const tokens = Lexer.lex(text)
        const first = tokens[0]
        const inline = first?.type === 'paragraph' ? first.tokens : undefined
        if (tokens.length === 1 && inline?.length === 1
          && inline[0]?.type === 'text' && inline[0].text === text) return text
      }
    }
    return Paragraph.config.renderMarkdown!(node, helpers, context)
  },
})

export function applyMarkdownReload(editor: Editor, markdown: string) {
  const { state, schema } = editor
  const parsed = editor.markdown!.parse(markdown)
  const next = parsed.content?.length ? schema.nodeFromJSON(parsed) : schema.topNodeType.createAndFill()!
  const tr = closeHistory(state.tr).setMeta('addToHistory', false).setMeta('preventUpdate', true)
  function patch(before: ProseMirrorNode, after: ProseMirrorNode, offset: number) {
    const start = before.content.findDiffStart(after.content)
    if (start === null) return
    const end = before.content.findDiffEnd(after.content)!
    // Repeated text can make the forward and backward scans overlap.
    const overlap = Math.max(0, start - Math.min(end.a, end.b))
    tr.replace(offset + start, offset + end.a + overlap, after.slice(start, end.b + overlap))
  }

  // Separate edits above and below the caret must not replace the paragraph
  // between them. Work backwards so the original offsets remain valid.
  if (state.doc.childCount === next.childCount) {
    let offset = state.doc.content.size
    for (let i = next.childCount - 1; i >= 0; i--) {
      const before = state.doc.child(i)
      const after = next.child(i)
      offset -= before.nodeSize
      if (before.sameMarkup(after)) patch(before, after, offset + 1)
      else tr.replaceWith(offset, offset + before.nodeSize, after)
    }
  } else {
    patch(state.doc, next, 0)
  }
  if (tr.docChanged) editor.view.dispatch(tr)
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

async function handleDroppedOrPastedFiles(
  editor: NonNullable<ReturnType<typeof useEditor>>,
  files: File[],
  pos?: number,
): Promise<void> {
  for (const file of files) {
    if (file.type.startsWith('image/')) {
      const src = await readFileAsDataUrl(file)
      const dimensions = await readImageDimensions(src)
      insertImageNode(editor, src, pos, dimensions)
      continue
    }

    if (!isMermaidFilename(file.name)) continue
    const text = await file.text()
    const source = extractMermaidSource(text) ?? text.trim()
    if (!source) continue
    insertMermaidBlock(editor, source, pos)
  }
}

export interface TiptapMarkdownEditorProps {
  searchTarget?: DocumentSearchTarget
  onSearchLocation?: (location: DocumentSearchLocation) => void
  /** Markdown string content */
  content: string
  /** Optional owning document identity for observable content synchronization. */
  contentIdentity?: string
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
}

export const TiptapMarkdownEditor = React.forwardRef<TiptapMarkdownEditorHandle, TiptapMarkdownEditorProps>(function TiptapMarkdownEditor({
  content,
  contentIdentity,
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
}, ref) {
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

  // Ref for the editor instance — used by the Mathematics onClick callback
  // which is created at extension-configure time (before useEditor returns).
  const editorRef = React.useRef<Editor | null>(null)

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
      Image.configure({
        inline: false,
        allowBase64: true,
      }),
      ...createTiptapTableKit(),
      FileHandler.configure({
        onPaste: async (editor, files) => {
          if (!editor.isEditable || files.length === 0) return
          await handleDroppedOrPastedFiles(editor as NonNullable<ReturnType<typeof useEditor>>, files)
        },
        onDrop: async (editor, files, pos) => {
          if (!editor.isEditable || files.length === 0) return
          await handleDroppedOrPastedFiles(editor as NonNullable<ReturnType<typeof useEditor>>, files, pos)
        },
      }),
      RichBlockInteractions,
      SelectionAiRangeHighlight,
      TiptapSlashMenu,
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
      Currency,
      OfficialMarkdown.configure({
        markedOptions: {
          gfm: true,
        },
      }),
    ]
  }, [placeholder])

  const initialContent = preprocessMarkdownForOfficial(content)

  const editor = useEditor({
    extensions,
    content: initialContent,
    immediatelyRender: false,
    contentType: 'markdown',
    editable,
    editorProps: {
      attributes: {
        class: 'tiptap-prose outline-none',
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
        const md = getOfficialMarkdown(editor, prevContentRef.current)
        if (md !== null) {
          lastEmittedMarkdownRef.current = md
          onUpdateRef.current(md)
        }
      }
      onDocumentChangedRef.current?.()
    },
  }, [extensions])

  // Keep editorRef in sync for the Mathematics onClick callback
  editorRef.current = editor

  // Sync editable prop
  React.useEffect(() => {
    if (editor && editor.isEditable !== editable) {
      editor.setEditable(editable, false)
    }
  }, [editor, editable])

  const prevIdentityRef = React.useRef(contentIdentity)
  const prevContentRef = React.useRef(content)
  const [syncedContent, setSyncedContent] = React.useState<{ identity: string; content: string } | null>(null)
  React.useImperativeHandle(ref, () => ({
    getMarkdownSnapshot() {
      if (!editor || syncedContent?.identity !== contentIdentity) return null
      return getOfficialMarkdown(editor, prevContentRef.current)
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

      const currentMd = switched ? null : getOfficialMarkdown(editor, prevContentRef.current)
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

      try {
        isApplyingExternalContentRef.current = true
        hasLocalEditsRef.current = false
        const normalized = preprocessMarkdownForOfficial(content)
        if (switched) {
          editor.commands.setContent(normalized, { contentType: 'markdown', emitUpdate: false })
          // Rebuild plugin state even for identical bodies to discard undo AND redo.
          const { state } = editor
          editor.view.updateState(EditorState.create({ doc: state.doc, plugins: state.plugins }))
        } else {
          applyMarkdownReload(editor, normalized)
        }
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

  React.useEffect(() => {
    if (!editor || !editable || !searchTarget || handledSearchRef.current === searchTarget.requestId) return
    const source = hasLocalEditsRef.current
      ? getOfficialMarkdown(editor, prevContentRef.current)
      : content
    if (source === null) return
    handledSearchRef.current = searchTarget.requestId
    const location = locateDocumentSearch(source, searchTarget, editor.state.doc, value =>
      editor.schema.nodeFromJSON(editor.markdown!.parse(preprocessMarkdownForOfficial(value))))
    if (location.from !== undefined && location.to !== undefined) {
      editor.chain().focus().setTextSelection({ from: location.from, to: location.to }).scrollIntoView().run()
    }
    onSearchLocation?.(location)
  }, [editor, editable, searchTarget, content, onSearchLocation])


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
