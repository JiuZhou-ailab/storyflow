// input: An app-owned failed-save manuscript copy and explicit user choice
// output: Restore/discard prompt with external-change warning and a content preview
// pos: Startup recovery surface. It never writes the project file by itself.

import { useTranslation } from 'react-i18next'
import type { DocumentRecoveryRecord } from '@craft-agent/shared/protocol'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog'

export interface DocumentRecoveryDialogProps {
  recovery: DocumentRecoveryRecord | null
  visible?: boolean
  externalChanged?: boolean
  missingOriginal?: boolean
  draftPresent?: boolean
  error?: string | null
  errorKind?: 'restore' | 'discard'
  busy?: boolean
  onRestore: () => void
  onRestoreExternal: () => void
  onDiscard: () => void
  onDismiss: () => void
}

export function handleDocumentRecoveryDialogOpenChange(nextOpen: boolean, busy: boolean, onDismiss: () => void): void {
  if (!nextOpen && !busy) onDismiss()
}

export function DocumentRecoveryDialog({
  recovery,
  visible = true,
  externalChanged = false,
  missingOriginal = false,
  draftPresent = false,
  error = null,
  errorKind = 'restore',
  busy = false,
  onRestore,
  onRestoreExternal,
  onDiscard,
  onDismiss,
}: DocumentRecoveryDialogProps) {
  const { t } = useTranslation()
  const open = recovery !== null && visible
  const errorKey = errorKind === 'discard' ? 'discardFailed' : 'restoreFailed'
  return (
    <Dialog open={open} busy={busy} onOpenChange={next => handleDocumentRecoveryDialogOpenChange(next, busy, onDismiss)}>
      <DialogContent size="md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t(['documentRecovery', 'title'].join('.'), '恢复未保存稿件')}</DialogTitle>
          <DialogDescription className="break-all">
            {draftPresent
                ? t(['documentRecovery', 'draftPresent'].join('.'), '当前文件有未保存内容，请先保存或切换文件后再恢复副本。')
                : missingOriginal
                ? t(['documentRecovery', 'missingOriginal'].join('.'), '原文件已删除，恢复副本仍可载入。')
                : externalChanged
              ? t(['documentRecovery', 'externalChanged'].join('.'), '原文件在保存失败后已被其他程序修改。恢复副本不会自动覆盖它。')
              : t(['documentRecovery', 'description'].join('.'), '上次保存失败，Storyflow 找到一份未保存的稿件副本。请选择如何处理。')}
          </DialogDescription>
        </DialogHeader>
        {error ? <div role="alert" data-testid="document-recovery-error" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{t(['documentRecovery', errorKey].join('.'), { reason: error, defaultValue: errorKind === 'discard' ? '删除副本失败：{{reason}}' : '恢复失败：{{reason}}' })}</div> : null}
        {recovery ? (
          <div className="min-w-0 rounded-md border border-foreground/[0.08] bg-foreground/[0.03] p-3">
            <div className="mb-2 truncate text-xs font-medium text-foreground/75">{recovery.path.split(/[\\/]/).pop()}</div>
            <pre data-testid="document-recovery-preview" className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs leading-5 text-foreground/80">{recovery.content}</pre>
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={onDismiss}>{t(['documentRecovery', 'defer'].join('.'), '稍后处理')}</Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={onDiscard}>{t(['documentRecovery', 'discard'].join('.'), '放弃副本')}</Button>
          {externalChanged && !missingOriginal ? (
            <Button type="button" disabled={busy} onClick={onRestoreExternal}>{t(['documentRecovery', 'loadExternal'].join('.'), '载入副本并保留外部修改')}</Button>
          ) : (
            <Button type="button" disabled={busy} onClick={onRestore}>{t(['documentRecovery', missingOriginal ? 'confirmMissingOriginal' : 'restore'].join('.'), missingOriginal ? '确认载入副本' : '恢复稿件')}</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export async function tryDeleteDocumentRecovery(
  deleteDocumentRecovery: (id: string) => Promise<void>,
  id: string,
): Promise<{ deleted: true } | { deleted: false; error: string }> {
  try {
    await deleteDocumentRecovery(id)
    return { deleted: true }
  } catch (error) {
    return { deleted: false, error: String(error) }
  }
}
