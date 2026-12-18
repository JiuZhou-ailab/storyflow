// input: Selected document content, read readiness, and save/open callbacks
// output: Markdown document editor, selection actions and nullable live snapshots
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
import { TiptapMarkdownEditor, type TiptapMarkdownEditorHandle } from '@/components/markdown'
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
  searchTarget?: DocumentSearchTarget
  loading: boolean
  editable?: boolean
  saving: boolean
  error?: string | null
  onChange?: (content: string) => void
  onDocumentChanged?: () => void
  onAskAiForSelection?: (request: NovelSelectionAiRequest) => Promise<string>
  onAddSelectionToChat?: (message: string) => void
  onSendSelectionToChat?: (message: string) => Promise<void> | void
  toolbarAccessory?: React.ReactNode
  documentStatus?: React.ReactNode
  className?: string
}

export type NovelDocumentEditorPanelHandle = TiptapMarkdownEditorHandle

export const NovelDocumentEditorPanel = React.forwardRef<NovelDocumentEditorPanelHandle, NovelDocumentEditorPanelProps>(function NovelDocumentEditorPanel({
  file,
  content,
  searchTarget,
  loading,
  editable = true,
  saving,
  error,
  onDocumentChanged,
  onAskAiForSelection,
  onAddSelectionToChat,
  onSendSelectionToChat,
  toolbarAccessory,
  documentStatus,
  className,
}, ref) {
  const { t } = useTranslation()
  const [searchLocation, setSearchLocation] = React.useState<(DocumentSearchLocation & { requestId: string }) | null>(null)
  const handleSearchLocation = React.useCallback((location: DocumentSearchLocation) => {
    if (searchTarget) setSearchLocation({ ...location, requestId: searchTarget.requestId })
  }, [searchTarget])
  const editorRef = React.useRef<TiptapMarkdownEditorHandle>(null)
  const getMarkdownSnapshot = React.useCallback(
    () => editorRef.current?.getMarkdownSnapshot() ?? content,
    [content]
  )
  React.useImperativeHandle(ref, () => ({
    getMarkdownSnapshot: () => editorRef.current?.getMarkdownSnapshot() ?? null,
  }), [])
  const characterCount = React.useMemo(() => countMarkdownTextCharacters(content), [content])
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
      return selectedText
    }

    if (!onAskAiForSelection) return selectedText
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
      data-document-search-state={searchTarget ? (searchLocation?.requestId === searchTarget.requestId ? searchLocation.status : 'pending') : undefined}>
      {searchLocation && searchLocation.requestId === searchTarget?.requestId && searchLocation.status !== 'located' ? (
        <div role="status" className="shrink-0 px-3 py-2 text-xs text-muted-foreground">
          {t(`globalSearch.location.${searchLocation.status}`)}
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
            searchTarget={searchTarget}
            onSearchLocation={handleSearchLocation}
            onDocumentChanged={onDocumentChanged}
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
