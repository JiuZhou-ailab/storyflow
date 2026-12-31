// input: Selected file path, refresh action, and optional save/read-only/compact-menu constraints
// output: Shared refresh, system-open, and file-location header actions (inline or overflow menu)
// pos: File operations shared by project and conversation workspace headers

import { ExternalLink, FolderOpen, MoreHorizontal, RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { HeaderIconButton } from '../ui/HeaderIconButton'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
} from '../ui/styled-dropdown'
import { getFileManagerName } from '@/lib/platform'

export function WorkspaceFileHeaderActions({ path, onRefresh, readOnly, busy, beforeOpen, compactMenu = false }: {
  path: string
  onRefresh: () => void
  readOnly?: boolean
  busy?: boolean
  beforeOpen?: () => Promise<boolean>
  compactMenu?: boolean
}) {
  const { t } = useTranslation()
  const open = async () => {
    if (beforeOpen && !await beforeOpen()) return
    try {
      // eslint-disable-next-line craft-links/no-direct-file-open -- this action leaves the in-app preview for the system app
      await window.electronAPI.openFile(path)
    } catch (error) {
      toast.error(t('toast.failedToOpenFile'), { description: String(error) })
    }
  }
  const reveal = () => {
    void window.electronAPI.showInFolder(path).catch(error => {
      toast.error(t('toast.failedToReveal', { fileManager: getFileManagerName() }), { description: String(error) })
    })
  }
  if (compactMenu) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <HeaderIconButton
            data-testid="workspace-file-actions-trigger"
            icon={<MoreHorizontal className="h-4 w-4" />}
            title={t('common.more')}
            aria-label={t('common.more')}
            className="h-[26px] w-[26px] rounded-lg"
          />
        </DropdownMenuTrigger>
        <StyledDropdownMenuContent align="end" sideOffset={4}>
          <StyledDropdownMenuItem disabled={busy} onSelect={onRefresh}>
            <RefreshCw className="mr-2 h-3.5 w-3.5" />
            {t('textDocument.reloadFile')}
          </StyledDropdownMenuItem>
          {!readOnly ? (
            <StyledDropdownMenuItem disabled={busy} onSelect={() => { void open() }}>
              <ExternalLink className="mr-2 h-3.5 w-3.5" />
              {t('common.open')}
            </StyledDropdownMenuItem>
          ) : null}
          <StyledDropdownMenuItem onSelect={reveal}>
            <FolderOpen className="mr-2 h-3.5 w-3.5" />
            {t('conversationFiles.reveal')}
          </StyledDropdownMenuItem>
        </StyledDropdownMenuContent>
      </DropdownMenu>
    )
  }
  return <>
    <HeaderIconButton icon={<RefreshCw className="h-4 w-4" />} tooltip={t('textDocument.reloadFile')} aria-label={t('textDocument.reloadFile')} disabled={busy} onClick={onRefresh} />
    {!readOnly && <HeaderIconButton icon={<ExternalLink className="h-4 w-4" />} tooltip={t('common.open')} aria-label={t('common.open')} disabled={busy} onClick={() => { void open() }} />}
    <HeaderIconButton icon={<FolderOpen className="h-4 w-4" />} tooltip={t('conversationFiles.reveal')} aria-label={t('conversationFiles.reveal')} onClick={reveal} />
  </>
}
