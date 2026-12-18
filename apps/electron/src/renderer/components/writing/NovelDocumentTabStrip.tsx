// input: Open file descriptors, active path, optional dirty/reorder/batch/maximize callbacks, and trailing header controls
// output: Shared closable file-tab header backed by WorkspaceTabStrip
// pos: Workspace chrome shared by project documents and conversation previews

import * as React from 'react'
import { Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { getFileManagerName } from '@/lib/platform'
import type { NovelWorkspaceFile } from '@/lib/writing-workspace'
import { formatNovelWorkspaceFileTitle } from './novel-file-display'
import { WorkspaceTabStrip } from '../right-sidebar/WorkspaceTabStrip'
import { useDirtyDocumentPaths } from '../right-sidebar/useDirtyDocumentPaths'
import type { WorkspaceTabItem } from '../right-sidebar/tab-strip-model'

export interface NovelDocumentTabStripProps {
  files: NovelWorkspaceFile[]
  activePath: string | null
  onActivate: (file: NovelWorkspaceFile) => void
  onClose: (path: string) => void | Promise<void>
  onCreateFile?: () => void
  /** Leading action slot (e.g., #372 left directory toggle). */
  leadingActions?: React.ReactNode
  trailingActions?: React.ReactNode
  dirtyPaths?: ReadonlySet<string>
  onReorder?: (nextPaths: string[]) => void
  onCloseOthers?: (keepPath: string) => void | Promise<void>
  onCloseAll?: () => void | Promise<void>
  /** Path-based reveal callback matching #372 interface. */
  onRevealInFinder?: (path: string) => void
  onRevealInFolder?: (file: NovelWorkspaceFile) => void
  maximized?: boolean
  onToggleMaximize?: () => void
  onReturnToChat?: () => void
  visible?: boolean
  enableCloseShortcut?: boolean
  embedded?: boolean
  forceOverflowMenu?: boolean
}

export function NovelDocumentTabStrip({
  files,
  activePath,
  onActivate,
  onClose,
  onCreateFile,
  leadingActions,
  trailingActions,
  dirtyPaths,
  onReorder,
  onCloseOthers,
  onCloseAll,
  onRevealInFinder,
  onRevealInFolder,
  maximized,
  onToggleMaximize,
  onReturnToChat,
  visible,
  enableCloseShortcut,
  embedded,
  forceOverflowMenu,
}: NovelDocumentTabStripProps) {
  const { t } = useTranslation()
  const liveDirtyPaths = useDirtyDocumentPaths()
  const resolvedDirtyPaths = dirtyPaths ?? liveDirtyPaths

  const fileByPath = React.useMemo(
    () => new Map(files.map((file) => [file.path, file])),
    [files],
  )

  const items = React.useMemo<WorkspaceTabItem[]>(() => files.map((file) => {
    const title = formatNovelWorkspaceFileTitle(file, t)
    return {
      id: file.path,
      title,
      tooltip: file.relativePath,
      subtitle: file.relativePath,
      dirty: resolvedDirtyPaths.has(file.path),
      revealPath: file.path,
    }
  }), [files, resolvedDirtyPaths, t])

  const handleRevealItem = React.useCallback((item: WorkspaceTabItem) => {
    const file = fileByPath.get(item.id)
    if (!file) return
    if (onRevealInFinder) {
      onRevealInFinder(file.path)
      return
    }
    if (onRevealInFolder) {
      onRevealInFolder(file)
      return
    }
    void window.electronAPI?.showInFolder?.(file.path).catch((error) => {
      toast.error(t('toast.failedToReveal', { fileManager: getFileManagerName() }), { description: String(error) })
    })
  }, [fileByPath, onRevealInFinder, onRevealInFolder, t])

  const createButton = onCreateFile ? (
    <button
      type="button"
      data-workspace-action="create-file"
      aria-label={t('writing.createFile.menu', '新建文件')}
      title={t('writing.createFile.menu', '新建文件')}
      onClick={onCreateFile}
      className="titlebar-no-drag inline-flex h-full w-8 shrink-0 items-center justify-center text-foreground/75 transition-colors hover:bg-foreground/[0.04] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <Plus className="h-3.5 w-3.5" strokeWidth={2} />
    </button>
  ) : null

  return (
    <WorkspaceTabStrip
      items={items}
      activeId={activePath}
      ariaLabel={t('writing.workspace')}
      panelRole="writing-file-tabs"
      className={embedded ? undefined : 'h-[38px]'}
      embedded={embedded}
      dirtyIds={resolvedDirtyPaths}
      onActivate={(item) => {
        const file = fileByPath.get(item.id)
        if (file) onActivate(file)
      }}
      onClose={onClose}
      onReorder={onReorder}
      onCloseOthers={onCloseOthers}
      onCloseAll={onCloseAll}
      onRevealItem={handleRevealItem}
      leadingActions={leadingActions}
      createAction={createButton}
      trailingActions={trailingActions}
      maximized={maximized}
      onToggleMaximize={onToggleMaximize}
      onReturnToChat={onReturnToChat}
      visible={visible}
      enableCloseShortcut={enableCloseShortcut}
      forceOverflowMenu={forceOverflowMenu}
    />
  )
}
