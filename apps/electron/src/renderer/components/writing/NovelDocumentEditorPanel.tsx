// input: Selected document content, read readiness, and save/open callbacks
// output: Markdown document editor, selection actions, nullable live snapshots and the way out of a read-only view
// pos: Shared document surface for project workspaces and conversation file previews

import * as React from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { DocumentSearchTarget, DocumentSearchLocation } from '@craft-agent/ui'
import {
  buildNovelSelectionContext,
  formatNovelSelectionChatMessage,
  formatNovelSelectionContextForChat,
} from '@craft-agent/shared/writing/selection-context'
import { requiresSourceView, splitFrontmatter, TiptapMarkdownEditor, type TiptapMarkdownEditorHandle, type TiptapMarkdownEditorProps } from '@/components/markdown'
import { searchNotice, useSourceSearch, type DocumentSearchRequest } from '@/components/files/TextSource'
import { cn } from '@/lib/utils'
import type { NovelWorkspaceFile } from '@/lib/writing-workspace'

export function countMarkdownTextCharacters(markdown: string): number {
  const text = markdown
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, ''))
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/[*_~]/g, '')

  return countTextCharacters(text)
}

function countTextCharacters(text: string) {
  const foldedText = text.replace(/(?:\u2026+|\.{3,})/gu, '…')
  return Array.from(foldedText).filter(character => !/\s/u.test(character)).length
}

export interface NovelSelectionAiRequest {
  selectedText: string
  instruction: string
}

export interface NovelSelectionChatRequest {
  selectedText: string
}

export interface NovelDocumentEditorPanelProps {
  file?: NovelWorkspaceFile
  content: string
  positions?: TiptapMarkdownEditorProps['positions']
  searchTarget?: DocumentSearchRequest | DocumentSearchTarget
  loading: boolean
  editable?: boolean
  saving: boolean
  error?: string | null
  onChange?: (content: string) => void
  onDocumentChanged?: () => void
  onAskAiForSelection?: (request: NovelSelectionAiRequest) => Promise<string>
  onAddSelectionToChat?: (message: string) => void
  onSendSelectionToChat?: (message: string) => Promise<void> | void
  /** Opens hidden metadata or protected Markdown for editing. */
  onSwitchToSource?: () => void
  toolbarAccessory?: React.ReactNode
  documentStatus?: React.ReactNode
  className?: string
}

export type NovelDocumentEditorPanelHandle = TiptapMarkdownEditorHandle

export const NovelDocumentEditorPanel = React.forwardRef<NovelDocumentEditorPanelHandle, NovelDocumentEditorPanelProps>(function NovelDocumentEditorPanel({
  file,
  positions,
  content,
  searchTarget,
  loading,
  editable: canEdit = true,
  saving,
  error,
  onDocumentChanged,
  onAskAiForSelection,
  onAddSelectionToChat,
  onSendSelectionToChat,
  onSwitchToSource,
  toolbarAccessory,
  documentStatus,
  className,
}, ref) {
  const { t } = useTranslation()
  const sourceLocation = useSourceSearch(content, searchTarget)
  const [searchLocation, setSearchLocation] = React.useState<(DocumentSearchLocation & { requestId: string }) | null>(null)
  const [searchNoticeVisible, setSearchNoticeVisible] = React.useState(true)
  const handleSearchLocation = React.useCallback((location: DocumentSearchLocation, source?: string) => {
    if (!searchTarget) return
    setSearchLocation({ ...location, requestId: searchTarget.requestId })
    setSearchNoticeVisible(true)
    if ('onResult' in searchTarget) {
      searchTarget.onResult(location.status === 'not-visible' ? location : sourceLocation ?? location, source ?? content)
    }
  }, [content, searchTarget, sourceLocation])
  const handleDocumentChanged = React.useCallback(() => {
    setSearchNoticeVisible(false)
    onDocumentChanged?.()
  }, [onDocumentChanged])
  // Decided when text is loaded or changed outside. This editor's own snapshot coming
  // back as `content` must not lock the view while the author is typing.
  const emittedSnapshot = React.useRef<string | null>(null)
  const sourceRequired = React.useMemo(
    () => content !== emittedSnapshot.current && requiresSourceView(content),
    [content],
  )
  // Pending saves retain this handle across controlled content echoes.
  const protectedSource = React.useRef<string | null>(null)
  protectedSource.current = sourceRequired ? content : null
  const editorRef = React.useRef<TiptapMarkdownEditorHandle>(null)
  const getMarkdownSnapshot = React.useCallback(
    () => editorRef.current?.getMarkdownSnapshot() ?? content,
    [content]
  )
  React.useImperativeHandle(ref, () => ({
    getMarkdownSnapshot: () => {
      if (protectedSource.current !== null) return protectedSource.current
      emittedSnapshot.current = editorRef.current?.getMarkdownSnapshot() ?? null
      return emittedSnapshot.current
    },
  }), [])
  const editable = canEdit && !sourceRequired
  const { header, body } = React.useMemo(() => splitFrontmatter(content), [content])
  const headerHidden = Boolean(header)
  const [characterCount, setCharacterCount] = React.useState(() => countMarkdownTextCharacters(body))
  const handleText = React.useCallback((text: string) => setCharacterCount(countTextCharacters(text)), [])
  const totalCharactersLabel = t('writing.totalCharacters', { defaultValue: 'Total {{count}} characters', count: characterCount })
  const statusBadgeContent = documentStatus ? (
    <>
      {documentStatus}
      <span aria-hidden="true" className="opacity-45">·</span>
      <span>{totalCharactersLabel}</span>
    </>
  ) : totalCharactersLabel
  const handleAddSelectionToChat = React.useCallback(({ selectedText }: NovelSelectionChatRequest) => {
    if (!file || !onAddSelectionToChat) return

    const currentContent = getMarkdownSnapshot()
    const context = buildNovelSelectionContext({
      content: currentContent,
      selectedText,
      filePath: file.path,
      relativePath: file.relativePath,
    })
    onAddSelectionToChat(formatNovelSelectionContextForChat(context))
  }, [file, getMarkdownSnapshot, onAddSelectionToChat])
  const handleAskAiForSelection = React.useCallback(async ({ selectedText, instruction }: NovelSelectionAiRequest) => {
    if (file && onSendSelectionToChat) {
      const currentContent = getMarkdownSnapshot()
      const context = buildNovelSelectionContext({
        content: currentContent,
        selectedText,
        filePath: file.path,
        relativePath: file.relativePath,
      })
      await onSendSelectionToChat(formatNovelSelectionChatMessage(context, instruction))
      return
    }

    if (!onAskAiForSelection) return
    return onAskAiForSelection({ selectedText, instruction })
  }, [file, getMarkdownSnapshot, onAskAiForSelection, onSendSelectionToChat])

  if (!file) {
    return (
      <div className={cn('flex h-full min-w-0 flex-col bg-background', className)}>
        <div className="flex h-full items-center justify-center px-6 text-center text-xs text-muted-foreground">
          {t('writing.emptySection')}
        </div>
      </div>
    )
  }

  return (
    <div className={cn('flex h-full min-w-0 flex-col bg-background', className)}
      data-document-path={file.path}
      data-document-loading={loading ? 'true' : 'false'}
      data-document-search-state={searchTarget && searchNoticeVisible ? (searchLocation?.requestId === searchTarget.requestId ? searchLocation.status : (searchTarget.result ? searchNotice(content, sourceLocation, searchTarget.result) : 'pending')) : undefined}>
      {searchNoticeVisible && searchLocation && searchLocation.requestId === searchTarget?.requestId && searchLocation.status !== 'located' ? (
        <div role="status" className="shrink-0 px-3 py-2 text-xs text-muted-foreground">
          {t(`globalSearch.location.${searchLocation.status}`)}
        </div>
      ) : null}
      {(sourceRequired || headerHidden) && !loading ? (
        <div role="status" className="flex shrink-0 items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
          <div className="min-w-0">
            {headerHidden && <div>{t('writing.frontmatterHidden')}</div>}
            {sourceRequired && <div>{t('writing.sourceRequired')}</div>}
          </div>
          {onSwitchToSource ? (
            <button
              type="button"
              className="inline-flex h-6 shrink-0 items-center rounded-md bg-foreground/[0.05] px-2 text-foreground transition-colors hover:bg-foreground/[0.09] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={onSwitchToSource}
            >
              {t('writing.switchToSource')}
            </button>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 truncate">{error}</span>
        </div>
      ) : null}

      <div className="relative min-h-0 flex-1">
        {/* Keep the editor mounted during loads so chapter switches reuse one
            ProseMirror instance (setContent). Toggling to a loading-only branch
            remounted TipTap every open and drove document open/close heap growth. */}
        <div className={cn('flex h-full min-h-0 flex-col', loading && 'opacity-60')}>
          <TiptapMarkdownEditor
            ref={editorRef}
            content={content}
            contentIdentity={file.path}
            positions={positions}
            searchTarget={loading ? undefined : searchTarget}
            onSearchLocation={handleSearchLocation}
            onSyncedText={handleText}
            onDocumentChanged={handleDocumentChanged}
            placeholder={t('writing.emptySection')}
            editable={!loading && editable}
            showToolbar
            toolbarAccessory={toolbarAccessory}
            surface="manuscript"
            showLineNumbers
            bottomRightAccessory={statusBadgeContent}
            onAskAiForSelection={onSendSelectionToChat || onAskAiForSelection ? handleAskAiForSelection : undefined}
            onAddSelectionToChat={onAddSelectionToChat ? handleAddSelectionToChat : undefined}
            className="min-h-0 flex-1"
          />
        </div>
        {loading ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 bg-background/40 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('fileViewer.loadingContent')}
          </div>
        ) : null}
      </div>
    </div>
  )
})
