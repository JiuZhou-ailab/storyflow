// input: The open export request and the main-process bundle preview, export and reveal calls
// output: File list with sizes, a conversation text choice, and saved or failed feedback
// pos: Single diagnostic bundle dialog, mounted once at AppShell level

import * as React from 'react'
import { useAtom } from 'jotai'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Spinner } from '@craft-agent/ui'
import { diagnosticBundleRequestAtom } from '@/atoms/diagnostic-bundle'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { getFileManagerName } from '@/lib/platform'
import type { DiagnosticBundleEntry } from '../../../shared/types'

const FILE_LABELS: Record<DiagnosticBundleEntry['name'], string> = {
  'manifest.json': 'diagnosticBundle.file.manifest',
  'environment.json': 'diagnosticBundle.file.environment',
  'startup.jsonl': 'diagnosticBundle.file.startup',
  'diagnostics.jsonl': 'diagnosticBundle.file.diagnostics',
  'session.jsonl': 'diagnosticBundle.file.session',
  'session-outline.jsonl': 'diagnosticBundle.file.outline',
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function DiagnosticBundleDialog() {
  const [request, setRequest] = useAtom(diagnosticBundleRequestAtom)
  const [saving, setSaving] = React.useState(false)
  return (
    <Dialog open={!!request} onOpenChange={open => { if (!open) setRequest(null) }} busy={saving}>
      {/* Mounted per request, so a late preview never lands in another session's dialog. */}
      {request && <DiagnosticBundleContent sessionId={request.sessionId} saving={saving} setSaving={setSaving} onClose={() => setRequest(null)} />}
    </Dialog>
  )
}

function DiagnosticBundleContent({ sessionId, saving, setSaving, onClose }: {
  sessionId?: string
  saving: boolean
  setSaving: (saving: boolean) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [preview, setPreview] = React.useState<DiagnosticBundleEntry[] | 'loading' | 'failed'>('loading')
  const [includeContent, setIncludeContent] = React.useState(true)
  const [saveFailed, setSaveFailed] = React.useState(false)
  const [savedId, setSavedId] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (preview !== 'loading') return
    let active = true
    window.electronAPI.previewDiagnosticBundle(sessionId).then(
      entries => { if (active) setPreview(entries) },
      () => { if (active) setPreview('failed') },
    )
    return () => { active = false }
  }, [preview, sessionId])

  const handleSave = async () => {
    setSaving(true)
    setSaveFailed(false)
    try {
      const result = await window.electronAPI.exportDiagnosticBundle({ sessionId, includeContent })
      if (result.saved) setSavedId(result.diagnosticId)
    } catch {
      setSaveFailed(true)
    } finally {
      setSaving(false)
    }
  }

  const handleCopyId = async () => {
    try {
      await navigator.clipboard.writeText(savedId ?? '')
      toast.success(t('toast.copied'))
    } catch {
      toast.error(t('toast.copyFailed'))
    }
  }

  const sizeOf = (entry: DiagnosticBundleEntry) => {
    if (entry.status === 'missing') return t('diagnosticBundle.missing')
    if (entry.name === 'session.jsonl' && !includeContent) return t('diagnosticBundle.excluded')
    const size = formatSize(entry.bytes)
    return entry.status === 'truncated' ? t('diagnosticBundle.truncated', { size }) : size
  }

  return (
    <DialogContent size="md" className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto]">
      <DialogHeader>
        <DialogTitle>{t('diagnosticBundle.title')}</DialogTitle>
        <DialogDescription className="text-left">
          {savedId ? t('diagnosticBundle.shareHint') : t('diagnosticBundle.description')}
        </DialogDescription>
      </DialogHeader>

      <div className="min-h-0 space-y-3 overflow-y-auto text-sm">
        {savedId ? (
          <div role="status" className="space-y-1 rounded-md border border-foreground/10 bg-foreground/[0.03] p-3">
            <p className="font-medium">{t('diagnosticBundle.saved')}</p>
            <p className="break-all text-xs text-muted-foreground">{t('diagnosticBundle.id', { id: savedId })}</p>
          </div>
        ) : preview === 'loading' ? (
          <div role="status" className="flex items-center gap-2 py-6 text-muted-foreground">
            <Spinner />
            {t('common.loading')}
          </div>
        ) : preview === 'failed' ? (
          <div role="alert" className="flex items-center justify-between gap-3 text-destructive">
            {t('diagnosticBundle.previewFailed')}
            <Button variant="outline" size="sm" onClick={() => setPreview('loading')}>{t('common.retry')}</Button>
          </div>
        ) : (
          <ul className="divide-y divide-foreground/5 rounded-md border border-foreground/10">
            {preview.map(entry => {
              const label = t(FILE_LABELS[entry.name])
              const optional = entry.name === 'session.jsonl' && entry.status !== 'missing'
              return (
                <li key={entry.name} className="px-3 py-2">
                  <div className="flex items-center justify-between gap-3">
                    {optional ? (
                      <label className="flex min-w-0 items-center gap-2 font-medium">
                        <input
                          type="checkbox"
                          className="size-3.5 shrink-0 accent-accent"
                          checked={includeContent}
                          disabled={saving}
                          aria-describedby="diagnostic-bundle-content-hint"
                          onChange={event => setIncludeContent(event.target.checked)}
                        />
                        {label}
                      </label>
                    ) : <span className="min-w-0">{label}</span>}
                    <span className="shrink-0 text-xs text-muted-foreground">{sizeOf(entry)}</span>
                  </div>
                  {optional && (
                    <p id="diagnostic-bundle-content-hint" className="mt-1 pl-[22px] text-xs text-muted-foreground">
                      {t('diagnosticBundle.contentHint')}
                    </p>
                  )}
                </li>
              )
            })}
          </ul>
        )}
        {saveFailed && <p role="alert" className="text-destructive">{t('diagnosticBundle.saveFailed')}</p>}
      </div>

      <DialogFooter>
        {savedId ? (
          <>
            <Button variant="ghost" onClick={() => { void handleCopyId() }}>{t('diagnosticBundle.copyId')}</Button>
            <Button variant="outline" onClick={() => { void window.electronAPI.revealDiagnosticBundle(savedId) }}>
              {t('sessionMenu.showInFileManager', { fileManager: getFileManagerName() })}
            </Button>
            <Button onClick={onClose}>{t('common.done')}</Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose} disabled={saving}>{t('common.cancel')}</Button>
            <Button onClick={() => { void handleSave() }} disabled={saving || !Array.isArray(preview)}>
              {saving && <Spinner className="mr-1.5" />}
              {saving ? t('common.saving') : t('diagnosticBundle.save')}
            </Button>
          </>
        )}
      </DialogFooter>
    </DialogContent>
  )
}
