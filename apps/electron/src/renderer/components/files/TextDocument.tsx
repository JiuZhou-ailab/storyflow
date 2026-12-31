// input: Runtime-owned file identity, watcher refresh hint and optional Search Hit
// output: Shared document bar (status, conflict choice), autosave and the original-text view
// pos: Text file views using the shared renderer document lifecycle and versioned RPC
import { useCallback, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { splitFrontmatter, type DocumentSearchTarget } from '@craft-agent/ui'
import { classifyFile } from '@craft-agent/ui/file-classification'
import { cn } from '@/lib/utils'
import { TextSource, type DocumentSearchRequest, type SourcePositions } from './TextSource'
import { countMarkdownTextCharacters, countTextCharacters, DocumentStatus } from './DocumentStatus'
import { discardDocumentDraft, documentModel, dirtyDocument, flushDocument, keepDraft, releaseDocument, retainDocument, reloadDocument, saveDocument, updateDocument, type DocumentModel, type DocumentState } from './text-document-state'

export function useDocumentState(model: DocumentModel): DocumentState {
  const subscribe = useMemo(() => (listener: () => void) => {
    retainDocument(model)
    model.listeners.add(listener)
    return () => { model.listeners.delete(listener); releaseDocument(model) }
  }, [model])
  return useSyncExternalStore(subscribe, () => model.state)
}

const AUTOSAVE_DELAY_MS = 800

/** Saves a changed draft once typing pauses. A failed draft waits for an edit or manual retry. */
export function useDocumentAutosave(state: DocumentState | null, save: () => Promise<unknown>) {
  useEffect(() => {
    if (!state || state.loading || state.readOnly || state.saving || state.conflict) return
    if (state.content === state.baseline || state.content === state.saveFailure?.content) return
    const timeoutId = window.setTimeout(() => { void save() }, AUTOSAVE_DELAY_MS)
    return () => window.clearTimeout(timeoutId)
  }, [save, state])
}

const barButton = 'inline-flex h-6 items-center rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground disabled:pointer-events-none disabled:opacity-40'

function documentErrorKey(error: string, dirty: boolean) {
  if (error === 'conflict' || error === 'readOnly' || error === 'limit') return error
  if (error === 'missing' || /ENOENT/.test(error)) return dirty ? 'missing' : 'notFound'
  if (/EACCES|EPERM|EROFS|permission denied/i.test(error)) return 'permission'
  if (/ENOSPC|EDQUOT/.test(error)) return 'diskFull'
  if (/EBUSY|ETXTBSY/.test(error)) return 'busy'
  if (/Unsupported text encoding/.test(error)) return 'encoding'
  if (/Mixed or unsupported line endings/.test(error)) return 'lineEndings'
  if (/Binary content/.test(error)) return 'binary'
  if (/Attachment originals are immutable/.test(error)) return 'attachment'
  if (/text editing limit|too large to read as text/.test(error)) return 'limit'
  return 'failed'
}

export function documentErrorMessage(t: TFunction, error: string, dirty = false) {
  const code = /unsupported control character (U\+[0-9A-F]{4})/i.exec(error)?.[1]
  if (code) return t('textDocument.controlCharacter', { code })
  const key = documentErrorKey(error, dirty)
  return key === 'failed' ? t('textDocument.failed', { reason: error }) : t(`textDocument.${key}`)
}

export type TextDocumentStatusKey = 'loading' | 'saving' | 'readOnly' | 'unsaved' | 'saved'

export function getTextDocumentStatus(model: DocumentModel, state: DocumentState): {
  status: TextDocumentStatusKey
  dirty: boolean
} {
  const dirty = !!state.snapshotError || dirtyDocument(model)
  const status: TextDocumentStatusKey = state.loading ? 'loading' : state.saving ? 'saving' : state.readOnly ? 'readOnly' : dirty ? 'unsaved' : 'saved'
  return { status, dirty }
}

/** Conditional alert strip shown only on conflict, missing file, read-only, or save failure. */
export function TextDocumentAlertBanner({ model, state, save }: {
  model: DocumentModel; state: DocumentState; save: () => Promise<boolean>
}) {
  const { t } = useTranslation()
  const { dirty } = getTextDocumentStatus(model, state)
  const reason = state.error ?? state.saveFailure?.message
  const error = state.snapshotError ?? (reason && documentErrorMessage(t, reason, dirty))
  const recoveryError = state.recoveryError
    ? t(['textDocument', 'recoveryFailed'].join('.'), { reason: state.recoveryError })
    : null
  if (!error && !recoveryError) return null
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-destructive/20 bg-destructive/5 px-3 py-1.5 text-xs text-destructive">
      <span role="alert" className="mr-auto min-w-0 break-words">{[error, recoveryError].filter(Boolean).join(' ')}</span>
      {!dirty && state.readOnly && !state.loading && (
        <button type="button" className={barButton} onClick={() => { void reloadDocument(model) }}>{t('common.retry')}</button>
      )}
      {state.conflict && <>
        <button type="button" className={barButton} disabled={state.saving} onClick={() => { void keepDraft(model) }}>{t('textDocument.keepDraft')}</button>
        <button type="button" className={barButton} disabled={state.saving} onClick={() => {
          if (window.confirm(t('textDocument.discardQuestion')) && flushDocument(model)) {
            void discardDocumentDraft(model)
          }
        }}>{t('textDocument.reload')}</button>
      </>}
      {!state.conflict && state.saveFailure && dirty && !state.readOnly && (
        <button type="button" className={barButton} disabled={state.saving} onClick={() => { void save() }}>{t('common.retry')}</button>
      )}
    </div>
  )
}

export function SourceDocumentStatus({ model, state, status }: {
  model: DocumentModel; state: DocumentState; status: ReactNode
}) {
  const path = model.target.path
  const count = useMemo(() => {
    if (state.loading || state.page || (state.error && !state.content)) return
    if (classifyFile(path).type === 'markdown') return countMarkdownTextCharacters(splitFrontmatter(state.content).body)
    if (/\.txt$/i.test(path)) return countTextCharacters(state.content)
  }, [path, state.content, state.loading, state.page, state.error])
  return <DocumentStatus status={status} count={count} />
}

/** One bar per document: every view of the file shares its status and conflict choice. */
export function TextDocumentBar({ model, state, save, leading, trailing }: {
  model: DocumentModel; state: DocumentState; save: () => Promise<boolean>; leading?: ReactNode; trailing?: ReactNode
}) {
  const { t } = useTranslation()
  const { status, dirty } = getTextDocumentStatus(model, state)
  return <>
    <div className="flex h-9 shrink-0 items-center gap-1 border-b border-foreground/[0.06] px-3 text-xs">
      {leading}
      <div className={cn('mr-auto flex shrink-0 items-center gap-1 pl-2', dirty ? 'text-foreground/70' : 'text-muted-foreground')}>
        <SourceDocumentStatus model={model} state={state} status={<span role="status">{t(`textDocument.${status}`)}</span>} />
      </div>
      {trailing}
    </div>
    <TextDocumentAlertBanner model={model} state={state} save={save} />
  </>
}

/** Original-text view of a document; the bar is supplied by the host when it owns one. */
export function TextDocumentSource({ model, state, searchTarget, positions }: { model: DocumentModel; state: DocumentState; searchTarget?: DocumentSearchRequest | DocumentSearchTarget; positions?: SourcePositions }) {
  const { t } = useTranslation()
  const page = state.page
  if (page) return <>
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 text-xs">
      <span className="mr-auto">{t('textDocument.preview')}</span>
      <button type="button" className={barButton} disabled={!page.index} onClick={() => void reloadDocument(model, { page: page.index - 1 })}>{t('table.previousPage')}</button>
      <span role="status">{page.index + 1} / {page.count}</span>
      <button type="button" className={barButton} disabled={page.index + 1 >= page.count} onClick={() => void reloadDocument(model, { page: page.index + 1 })}>{t('table.nextPage')}</button>
    </div>
    <pre key={page.index} className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-3 text-sm leading-6">{state.content}</pre>
  </>
  return state.loading
    ? <div role="status">{t('fileViewer.loadingContent')}</div>
    : <TextSource key={positions ? model.key : undefined} positions={positions} label={model.target.path} wrap={classifyFile(model.target.path).type === 'markdown'} content={state.content} searchTarget={searchTarget} onChange={state.readOnly ? undefined : content => updateDocument(model, { content })} />
}

export function TextDocument({ path, workspaceId, sessionId, refresh, searchTarget, leading }: {
  path: string; workspaceId: string; sessionId?: string; refresh?: string | number; searchTarget?: DocumentSearchRequest | DocumentSearchTarget; leading?: ReactNode
}) {
  const model = useMemo(() => documentModel(workspaceId, { path, sessionId }), [workspaceId, path, sessionId])
  const state = useDocumentState(model)
  const save = useCallback(() => saveDocument(model), [model])
  useEffect(() => { model.autosave = true }, [model])
  useEffect(() => { void reloadDocument(model) }, [model, refresh])
  useDocumentAutosave(state, save)
  return <div className="flex h-full min-h-0 flex-col" data-testid="text-document" onKeyDown={event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void save() }
  }}>
    <TextDocumentBar model={model} state={state} save={save} leading={leading} />
    <TextDocumentSource model={model} state={state} searchTarget={searchTarget} />
  </div>
}
