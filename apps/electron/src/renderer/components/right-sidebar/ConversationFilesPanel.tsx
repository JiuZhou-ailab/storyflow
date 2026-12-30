import { requestDocumentLeave } from '../files/text-document-state'
import { FREE_CONVERSATION_WORKSPACE_ID } from '@craft-agent/shared/protocol'
// input: Active conversation identity, optional file-open intent, shared directory layout props, and session file RPC/events
// output: Session-owned file groups, shared scoped tabs, left directory tree, and non-path-leaking preview
// pos: Conversation-owned files capability adapter rendered inside RightWorkspaceHost (and compact drawer)

import * as React from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useAtom } from 'jotai'
import { FolderTree } from 'lucide-react'
import type { ConversationFile, ConversationFiles } from '../../../shared/types'
import { PreviewAnnotator } from '../annotation/PreviewAnnotator'
import type { RegionNote } from '../annotation/region'
import { FileViewer } from '../files/FileViewer'
import { HeaderIconButton } from '../ui/HeaderIconButton'
import type { ResizableColumnMode } from '../app-shell/ResizableColumn'
import { WORKSPACE_DIRECTORY_DEFAULT_WIDTH } from '../app-shell/panel-constants'
import { WorkspaceDockLayout } from '../workspace/WorkspaceDockLayout'
import { WorkspaceFileHeaderActions } from '../workspace/WorkspaceFileHeaderActions'
import { NovelDocumentTabStrip } from '../writing/NovelDocumentTabStrip'
import { Button } from '../ui/button'
import type { NovelWorkspaceFile } from '@/lib/writing-workspace'
import { RightWorkspaceHeaderSlotContext } from './RightWorkspaceHost'
import {
  closeAllScopedTabs,
  closeOtherScopedTabs,
  closeScopedTab,
  getSessionScopeKey,
  openScopedTab,
  reorderScopedTabs,
  resolveWorkspaceDirectoryMode,
  rightWorkspaceTabsByScopeAtom,
} from './right-workspace-state'

const WorkspaceFileTree = React.lazy(async () => {
  const module = await import('../workspace/WorkspaceFileTree')
  return { default: module.WorkspaceFileTree }
})

export function findConversationFile(content: ConversationFiles, path: string): ConversationFile | undefined {
  const find = (files: ConversationFile[]): ConversationFile | undefined => {
    for (const file of files) {
      if (file.type === 'file' && file.path === path) return file
      const child = file.children && find(file.children)
      if (child) return child
    }
  }
  for (const group of content.groups) {
    const file = find(group.files)
    if (file) return file
  }
}

function findConversationFileDisplayPath(
  content: ConversationFiles,
  path: string,
  translateGroup: (kind: ConversationFiles['groups'][number]['kind']) => string,
): string | undefined {
  const search = (entries: ConversationFile[], parent = ''): string | undefined => {
    for (const entry of entries) {
      const relative = parent ? `${parent}/${entry.name}` : entry.name
      if (entry.type === 'file' && entry.path === path) return relative
      if (entry.children) {
        const nested = search(entry.children, relative)
        if (nested) return nested
      }
    }
    return undefined
  }

  for (const group of content.groups) {
    const relative = search(group.files)
    if (relative) {
      return `${translateGroup(group.kind)} / ${relative}`
    }
  }
  return undefined
}

export interface ConversationFilesPanelProps {
  sessionId?: string
  requestedFile?: { path: string; requestId?: number }
  onConsumeRequestedFile?: (request: { path: string; requestId?: number }) => void
  compact?: boolean
  isWide?: boolean
  directoryWidth?: number
  overlayDirectoryWidth?: number
  wideDirectoryVisible?: boolean
  onToggleWideDirectory?: () => void
  onDirectoryResize?: (mode: ResizableColumnMode, event: React.MouseEvent<HTMLDivElement>) => void
  resizingDirectory?: boolean
  visible?: boolean
  onAnnotate?: (note: RegionNote) => void
}

// Reset asynchronous file-list queries synchronously when session ownership changes,
// while reading/writing open file tabs from the shared scope-keyed atom.
export function ConversationFilesPanel(props: ConversationFilesPanelProps) {
  return <ConversationFilesContent key={props.sessionId ?? 'empty'} {...props} />
}

function ConversationFilesContent({
  sessionId,
  requestedFile,
  onConsumeRequestedFile,
  compact,
  isWide = false,
  directoryWidth = WORKSPACE_DIRECTORY_DEFAULT_WIDTH,
  overlayDirectoryWidth,
  wideDirectoryVisible = true,
  onToggleWideDirectory,
  onDirectoryResize,
  resizingDirectory,
  visible = true,
  onAnnotate,
}: ConversationFilesPanelProps) {
  const { t } = useTranslation()
  const headerSlotEl = React.useContext(RightWorkspaceHeaderSlotContext)
  const [tabsByScope, setTabsByScope] = useAtom(rightWorkspaceTabsByScopeAtom)
  const scopeKey = sessionId ? getSessionScopeKey(sessionId) : null
  const sessionTabs = scopeKey
    ? (tabsByScope[scopeKey] ?? { workspaceRoot: sessionId ?? null, paths: [], activePath: null })
    : { workspaceRoot: null, paths: [], activePath: null }
  const paths = sessionTabs.paths
  const selectedPath = sessionTabs.activePath ?? undefined

  const [content, setContent] = React.useState<ConversationFiles>({ groups: [], truncated: false })
  const [error, setError] = React.useState(false)
  const [loading, setLoading] = React.useState(Boolean(sessionId))
  const [expanded, setExpanded] = React.useState(() => new Set(['work', 'downloads', 'attachments'].map(kind => `${kind}/writing:project:conversation:${kind}`)))
  const [filter, setFilter] = React.useState('')
  const [compactDirectoryVisible, setCompactDirectoryVisible] = React.useState(true)
  const [narrowDirectoryOverride, setNarrowDirectoryOverride] = React.useState<boolean | null>(null)
  const [revision, setRevision] = React.useState(0)
  const [retry, setRetry] = React.useState(0)

  const activate = React.useCallback((path: string) => {
    if (!scopeKey || !sessionId) return
    setTabsByScope(previous => openScopedTab(previous, scopeKey, sessionId, path, 'append'))
    setNarrowDirectoryOverride(null)
  }, [scopeKey, sessionId, setTabsByScope])

  const select = React.useCallback(async (path: string) => {
    if (await requestDocumentLeave()) activate(path)
  }, [activate])

  const handledRequestRef = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (!requestedFile) return
    const key = `${requestedFile.requestId ?? ''}:${requestedFile.path}`
    if (handledRequestRef.current === key) return
    handledRequestRef.current = key
    onConsumeRequestedFile?.(requestedFile)
    void select(requestedFile.path)
  }, [onConsumeRequestedFile, requestedFile, select])

  React.useEffect(() => {
    setNarrowDirectoryOverride(null)
  }, [isWide])

  React.useEffect(() => {
    if (!sessionId) return
    let alive = true
    let request = 0
    const consumerId = `conversation-files:${crypto.randomUUID()}`
    const reload = async () => {
      const version = ++request
      try {
        const next = await window.electronAPI.getSessionFiles(sessionId, 'conversation')
        if (!alive || version !== request) return
        setContent(next)
        setError(false)
      } catch {
        if (alive && version === request) setError(true)
      } finally {
        if (alive && version === request) setLoading(false)
      }
    }
    const connect = async () => {
      try {
        await window.electronAPI.watchSessionFiles(sessionId, consumerId)
        // A close while subscribing must not resurrect a listener after cleanup.
        if (!alive) { await window.electronAPI.unwatchSessionFiles(consumerId); return }
        await reload()
      } catch {
        if (alive) { setError(true); setLoading(false) }
      }
    }
    setLoading(true)
    void connect()
    const stopFiles = window.electronAPI.onSessionFilesChanged(id => { if (id === sessionId) void reload() })
    const stopReconnect = window.electronAPI.onReconnected(() => { void connect() })
    return () => {
      alive = false
      stopFiles()
      stopReconnect()
      void window.electronAPI.unwatchSessionFiles(consumerId)
    }
  }, [sessionId, retry])

  const selected = React.useMemo(
    () => (selectedPath
      ? findConversationFile(content, selectedPath) ?? { path: selectedPath, name: selectedPath.split('/').pop() ?? selectedPath, type: 'file' as const }
      : undefined),
    [content, selectedPath],
  )
  const selectedDisplayPath = React.useMemo(() => {
    if (!selected) return undefined
    return findConversationFileDisplayPath(content, selected.path, kind => t(`conversationFiles.groups.${kind}`))
      ?? selected.name
  }, [content, selected, t])

  const reveal = (path: string) => { void window.electronAPI.showInFolder(path) }
  const toggleFolder = (id: string, open: boolean) => setExpanded(previous => {
    const next = new Set(previous)
    if (open) next.add(id)
    else next.delete(id)
    return next
  })

  const empty = !loading && !error && content.groups.length === 0
  const hasFiles = error || content.groups.some(group => group.files.length > 0)
  const directoryMode = compact
    ? (compactDirectoryVisible ? 'docked' : 'hidden')
    : resolveWorkspaceDirectoryMode({
        isWide,
        hasFiles,
        hasOpenFile: Boolean(selected),
        wideDirectoryVisible,
        narrowDirectoryOverride,
      })
  const directoryVisible = directoryMode !== 'hidden'

  const handleToggleDirectory = React.useCallback(() => {
    if (compact) {
      setCompactDirectoryVisible(value => !value)
      return
    }
    if (isWide) {
      onToggleWideDirectory?.()
      return
    }
    setNarrowDirectoryOverride(previous => {
      const currentlyVisible = previous !== null ? previous : (!selected && hasFiles)
      return !currentlyVisible
    })
  }, [compact, hasFiles, isWide, onToggleWideDirectory, selected])

  const groups = React.useMemo(() => content.groups.map(group => {
    const files: NovelWorkspaceFile[] = []
    const directories: string[] = []
    const visit = (entries: ConversationFile[], parent = '') => {
      for (const file of entries) {
        const relativePath = parent + file.name + (file.unavailable ? ` (${t('conversationFiles.unavailable')})` : '')
        if (file.type === 'directory') { directories.push(relativePath); visit(file.children ?? [], `${relativePath}/`) }
        else files.push({ path: file.path, relativePath })
      }
    }
    visit(group.files)
    return { kind: group.kind, files, directories }
  }), [content, t])

  const directory = (
    <nav aria-label={t('conversationFiles.title')} className="flex min-h-full flex-col font-sans">
      {error && (
        <div role="alert" className="px-3 py-2 text-sm text-destructive">
          <p>{t('conversationFiles.loadFailed')}</p>
          <Button variant="ghost" size="sm" onClick={() => setRetry(value => value + 1)}>
            {t('conversationFiles.retry')}
          </Button>
        </div>
      )}
      <input
        aria-label={t('fileViewer.filterFiles')}
        placeholder={t('fileViewer.filterFiles')}
        value={filter}
        onChange={event => setFilter(event.target.value)}
        className="m-2 rounded border border-border/40 bg-transparent px-2 py-1 text-xs"
      />
      <React.Suspense fallback={<p role="status" className="px-4 text-xs text-muted-foreground">{t('conversationFiles.loading')}</p>}>
        {/* Group roots are presentation labels; only original file paths have actions. */}
        {groups.map(group => (
          <WorkspaceFileTree
            key={group.kind}
            workspaceId={`conversation:${group.kind}`}
            workspaceName={t(`conversationFiles.groups.${group.kind}`)}
            filter={filter}
            rootPath=""
            files={group.files}
            directories={group.directories}
            fitContent
            selectedPath={selectedPath}
            expandedIds={new Set([...expanded].filter(id => id.startsWith(`${group.kind}/`)).map(id => id.slice(group.kind.length + 1)))}
            onExpandedChange={(id, open) => toggleFolder(`${group.kind}/${id}`, open)}
            labels={{ rename: t('common.rename'), delete: t('common.delete') }}
            onSelectFile={file => { void select(file.path) }}
            getMenuActions={entry => entry.type === 'file' ? [{ id: 'reveal', label: t('conversationFiles.reveal'), onSelect: () => reveal(entry.path) }] : []}
          />
        ))}
      </React.Suspense>
      {content.truncated && <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{t('conversationFiles.truncated')}</p>}
    </nav>
  )

  const directoryLabel = t(directoryVisible ? 'writing.directory.collapse' : 'writing.directory.expand')
  const useHostHeaderSlot = !compact && Boolean(headerSlotEl)
  const header = (
    <NovelDocumentTabStrip
      files={paths.map(path => ({
        path,
        relativePath: findConversationFile(content, path)?.name ?? path.split('/').pop() ?? path,
      }))}
      activePath={selectedPath ?? null}
      onActivate={file => { void select(file.path) }}
      onClose={async (path) => {
        if (path === selectedPath && !await requestDocumentLeave()) return
        if (!scopeKey) return
        setTabsByScope(previous => closeScopedTab(previous, scopeKey, path))
      }}
      onReorder={(nextPaths) => {
        if (!scopeKey) return
        setTabsByScope(previous => reorderScopedTabs(previous, scopeKey, nextPaths))
      }}
      onCloseOthers={async (keepPath) => {
        if (keepPath !== selectedPath && !await requestDocumentLeave()) return
        if (!scopeKey) return
        setTabsByScope(previous => closeOtherScopedTabs(previous, scopeKey, keepPath))
      }}
      onCloseAll={async () => {
        if (selectedPath && !await requestDocumentLeave()) return
        if (!scopeKey) return
        setTabsByScope(previous => closeAllScopedTabs(previous, scopeKey))
      }}
      onRevealInFinder={reveal}
      visible={visible}
      embedded={useHostHeaderSlot}
      trailingActions={(
        <>
          {selected && !selected.unavailable ? (
            <WorkspaceFileHeaderActions
              compactMenu={useHostHeaderSlot}
              path={selected.path}
              readOnly={selected.readOnly}
              beforeOpen={requestDocumentLeave}
              onRefresh={() => {
                void requestDocumentLeave().then(ok => {
                  if (ok) setRevision(value => value + 1)
                })
              }}
            />
          ) : null}
          <HeaderIconButton
            icon={<FolderTree className="h-4 w-4" strokeWidth={1.7} />}
            tooltip={directoryLabel}
            data-testid="toggle-directory"
            aria-label={directoryLabel}
            aria-expanded={directoryVisible}
            data-state={directoryVisible ? 'open' : 'closed'}
            onClick={handleToggleDirectory}
            className="h-[26px] w-[26px] rounded-lg"
          />
        </>
      )}
    />
  )

  return (
    <section
      data-testid="conversation-files"
      data-session-id={sessionId}
      aria-label={t('conversationFiles.title')}
      className="flex h-full min-h-0 flex-1 flex-col bg-background"
    >
      {useHostHeaderSlot && visible && headerSlotEl ? createPortal(header, headerSlotEl) : null}
      <WorkspaceDockLayout
        header={useHostHeaderSlot ? undefined : header}
        directory={directoryVisible ? directory : undefined}
        directoryMode={directoryMode}
        directoryWidth={directoryWidth}
        overlayWidth={overlayDirectoryWidth}
        directoryLabel={t('writing.directory.title')}
        onDirectoryResize={onDirectoryResize}
        onDismissDirectoryOverlay={() => setNarrowDirectoryOverride(false)}
        resizingDirectory={resizingDirectory}
        compact={compact}
      >
        <div data-testid="conversation-preview" className="h-full min-h-0">
          {loading && !selected ? (
            <div role="status" className="flex h-full items-center justify-center px-6 text-sm text-muted-foreground">
              {t('conversationFiles.loading')}
            </div>
          ) : selectedPath && !selected ? (
            <div role="status" className="flex h-full items-center justify-center px-6 text-sm text-muted-foreground">
              {t('conversationFiles.missing')}
            </div>
          ) : selected ? (
            <PreviewAnnotator path={selected.path} onAnnotate={onAnnotate}>
              <FileViewer
                workspaceId={FREE_CONVERSATION_WORKSPACE_ID}
                sessionId={sessionId}
                refresh={`${selected.modifiedAt}:${selected.size}:${revision}`}
                path={selected.path}
                displayPath={selectedDisplayPath}
                externalPreviewHint={selected.readOnly ? t('conversationFiles.unsupported') : undefined}
              />
            </PreviewAnnotator>
          ) : (
            <div className="flex h-full items-center justify-center px-6 text-sm text-muted-foreground">
              {t(empty ? 'conversationFiles.empty' : 'conversationFiles.select')}
            </div>
          )}
        </div>
      </WorkspaceDockLayout>
    </section>
  )
}
