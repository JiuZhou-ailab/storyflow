// input: Selections, page clips and region notes from the sidebar, plus the shell's draft, document and catalog access
// output: What each page action does to the chat draft, the open manuscript or the project folder
// pos: Behaviour behind the sidebar browser's page actions; the shell only supplies access

import { useCallback, useMemo, useRef, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { formatWebQuoteForChat, formatWebQuoteForDocument, formatWebQuoteForPlainText, type WebSource } from '@craft-agent/shared/browser/web-quote'
import type { PageClip } from '../../../shared/sidebar-browser'
import { flushDocument, updateDocument, type DocumentModel } from '../files/text-document-state'
import { formatRegionNote, type RegionNote } from '../annotation/region'
import type { NovelDocumentEditorPanelHandle } from '../writing/NovelDocumentEditorPanel'
import { canWriteInRichText, type WritingDocumentView } from '../writing/useWritingDocument'
import { savePageClip } from './save-page-clip'

export interface WebSelection {
  text: string
  source: WebSource
}

export interface WebPageActions {
  quoteToChat: (selection: WebSelection) => void
  quoteToDocument: (selection: WebSelection) => void
  distill: (selection: WebSelection) => void
  /** Missing when the conversation has no project to save into. */
  savePage?: (clip: PageClip) => Promise<void>
  annotate: (note: RegionNote) => void
}

export interface WebPageActionAccess {
  /** Append to the chat draft, with images as attachments. */
  addToDraft: (message: string, files?: File[]) => void
  sendToChat: (message: string) => Promise<void> | void
  /** The manuscript open in the files tab, whether or not that tab is showing. */
  document: DocumentModel | null
  documentView: WritingDocumentView
  editorRef: RefObject<NovelDocumentEditorPanelHandle | null>
  openFile: (path: string) => Promise<void> | void
  projectRoot: string | null
  /** Refresh the project tree and unfold these folders in it. */
  showSaved: (root: string, directories: string[]) => Promise<void>
}

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path

/** Add a quote where the author is writing. False when the manuscript cannot take it now. */
export function insertQuote(
  { document, documentView, editorRef }: Pick<WebPageActionAccess, 'document' | 'documentView' | 'editorRef'>,
  { text, source }: WebSelection,
): boolean {
  if (!document || document.state.loading || document.state.readOnly || document.state.conflict || document.state.page) return false
  const path = document.target.path
  const markdown = canWriteInRichText(path)
  if (markdown && documentView === 'writing') {
    return editorRef.current?.insertMarkdown(formatWebQuoteForDocument(text, source)) ?? false
  }
  // The source view edits the same draft. Code and data files take no prose.
  if ((!markdown && !/\.txt$/i.test(path)) || !flushDocument(document)) return false
  const quote = markdown ? formatWebQuoteForDocument(text, source) : formatWebQuoteForPlainText(text, source)
  const before = document.state.content.replace(/\s+$/, '')
  updateDocument(document, { content: `${before}${before ? '\n\n' : ''}${quote}\n` })
  return true
}

export function useWebPageActions(access: WebPageActionAccess): WebPageActions {
  const { t } = useTranslation()
  const latest = useRef(access)
  latest.current = access
  const { projectRoot } = access

  const quoteToChat = useCallback(({ text, source }: WebSelection) => {
    latest.current.addToDraft(formatWebQuoteForChat(text, source, t('browser.quoteIntro', { source: '{{source}}' })))
  }, [t])

  const quoteToDocument = useCallback((selection: WebSelection) => {
    const { document } = latest.current
    if (!document) {
      toast.error(t(latest.current.projectRoot ? 'browser.quoteNoDocument' : 'browser.quoteNeedsProject'))
      return
    }
    const { path } = document.target
    if (!insertQuote(latest.current, selection)) {
      toast.error(t('browser.quoteNotEditable', { name: fileName(path) }))
      return
    }
    toast.success(t('browser.quoteInserted', { name: fileName(path) }), {
      action: {
        label: t('browser.showInDocument'),
        onClick: () => {
          void Promise.resolve(latest.current.openFile(path)).then(() => {
            // The editor can only scroll once its tab is on screen again.
            requestAnimationFrame(() => requestAnimationFrame(() => latest.current.editorRef.current?.revealCaret()))
          })
        },
      },
    })
  }, [t])

  const distill = useCallback(({ text, source }: WebSelection) => {
    const quote = formatWebQuoteForChat(text, source, t('browser.quoteIntro', { source: '{{source}}' }))
    void latest.current.sendToChat(`${t('browser.distillRequest')}\n\n${quote}`)
  }, [t])

  const savePage = useCallback(async (clip: PageClip) => {
    // Fixed now: switching projects while images are written must not split the page.
    const root = projectRoot!
    const saved = await savePageClip({
      root, clip, api: window.electronAPI,
      untitled: t('browser.untitledPage'),
      imageLabel: t('browser.pageImage'),
      sourceLine: source => t('browser.pageSource', { date: new Date().toLocaleDateString('sv'), source: '{{source}}' })
        .replace('{{source}}', () => source),
    })
    await latest.current.showSaved(root, saved.directories)
    toast.success(t('browser.pageSaved', { path: saved.relativePath }), {
      description: saved.missingImages ? t('browser.pageImagesMissing', { number: saved.missingImages }) : undefined,
      action: { label: t('common.open'), onClick: () => { void latest.current.openFile(saved.path) } },
    })
  }, [projectRoot, t])

  const annotate = useCallback((note: RegionNote) => {
    const name = `annotation-${new Date().toLocaleString('sv').replace(/\D/g, '')}.png`
    latest.current.addToDraft(
      formatRegionNote(t, note, name),
      [new File([new Uint8Array(note.image)], name, { type: 'image/png' })],
    )
  }, [t])

  return useMemo(() => ({
    quoteToChat, quoteToDocument, distill, annotate, ...(projectRoot ? { savePage } : {}),
  }), [annotate, distill, projectRoot, quoteToChat, quoteToDocument, savePage])
}
