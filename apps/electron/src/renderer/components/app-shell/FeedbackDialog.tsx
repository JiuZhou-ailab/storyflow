// input: User-authored product feedback and pasted screenshots
// output: Dialog that validates screenshot type and byte budgets before submitting feedback
// pos: App-shell feedback capture surface

import * as React from "react"
import { useTranslation } from "react-i18next"
import { Loader2, MessageSquarePlus, X } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { rendererPlatform } from "@/lib/platform"
import appPackage from "../../../../package.json"
import type { FeedbackIssueAttachment } from "../../../shared/types"
import { formatFeedbackErrorMessage } from "./feedback-error"

type FeedbackDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

type ScreenshotAttachment = FeedbackIssueAttachment & {
  previewUrl: string
}

function readScreenshot(file: File, index: number): Promise<ScreenshotAttachment | null> {
  if (!file.type.startsWith('image/')) return Promise.resolve(null)

  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : ''
      const comma = dataUrl.indexOf(',')
      const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : ''
      if (!base64) {
        resolve(null)
        return
      }

      const extension = file.type.split('/')[1] || 'png'
      resolve({
        name: file.name && file.name !== 'image.png' ? file.name : `pasted-screenshot-${index}.${extension}`,
        mimeType: file.type,
        size: file.size,
        base64,
        previewUrl: dataUrl,
      })
    }
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })
}

export function FeedbackDialog({ open, onOpenChange }: FeedbackDialogProps) {
  const { t } = useTranslation()
  const [title, setTitle] = React.useState("")
  const [message, setMessage] = React.useState("")
  const [email, setEmail] = React.useState("")
  const [{ screenshots, error }, setAttachments] = React.useState<{ screenshots: ScreenshotAttachment[]; error: string | null }>({ screenshots: [], error: null })
  const generation = React.useRef(0)
  const setError = (error: string | null) => setAttachments(prev => ({ ...prev, error }))
  const [submitting, setSubmitting] = React.useState(false)
  const [issueUrl, setIssueUrl] = React.useState<string | null>(null)

  const reset = React.useCallback(() => {
    setTitle("")
    setMessage("")
    setEmail("")
    generation.current += 1
    setAttachments({ screenshots: [], error: null })
    setSubmitting(false)
    setIssueUrl(null)
  }, [])

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen)
    if (!nextOpen) reset()
  }

  const addScreenshots = async (files: File[]) => {
    if (files.length === 0) return
    const validate = (items: { size: number }[]) => {
      if (files.some(file => !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type))) return t('feedback.screenshotTypeError')
      if (items.some(file => file.size > 5 * 1024 * 1024)) return t('feedback.screenshotSizeError')
      if (items.reduce((total, file) => total + file.size, 0) > 15 * 1024 * 1024) return t('feedback.screenshotsTotalSizeError')
      if (items.length > 5) return t('feedback.screenshotsCountError')
      return null
    }
    const error = validate([...screenshots, ...files])
    if (error) { setError(error); return }
    const batchGeneration = generation.current
    const next = await Promise.all(files.map((file, index) => readScreenshot(file, screenshots.length + index + 1)))
    if (batchGeneration !== generation.current) return
    const valid = next.filter((item): item is ScreenshotAttachment => item !== null)
    // Recheck against the latest state: concurrent pastes can finish in either order.
    setAttachments(prev => {
      const screenshots = [...prev.screenshots, ...valid]
      const error = validate(screenshots)
      return error ? { ...prev, error } : { screenshots, error: null }
    })
  }

  const handlePaste = (event: React.ClipboardEvent) => {
    const files = Array.from(event.clipboardData.files)
    if (files.some((file) => file.type.startsWith('image/'))) {
      event.preventDefault()
      void addScreenshots(files)
    }
  }

  const handleSubmit = async () => {
    if (!title.trim() || !message.trim() || submitting) return

    setSubmitting(true)
    setError(null)
    setIssueUrl(null)
    try {
      const result = await window.electronAPI.submitFeedbackIssue({
        title,
        message,
        email,
        appVersion: appPackage.version,
        platform: rendererPlatform,
        attachments: screenshots.map(({ previewUrl: _previewUrl, ...attachment }) => attachment),
      })
      setIssueUrl(result.url)
    } catch (err) {
      setError(formatFeedbackErrorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  const canSubmit = title.trim().length > 0 && message.trim().length > 0 && !submitting

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} busy={submitting}>
      <DialogContent size="xl" className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <MessageSquarePlus className="h-5 w-5" />
            {t("feedback.title", "反馈")}
          </DialogTitle>
          <DialogDescription hidden={!!issueUrl} className="text-left">
            {t("feedback.description", "描述你遇到的问题或建议，可以直接粘贴截图。")}
          </DialogDescription>
        </DialogHeader>

        <div data-feedback-form hidden={!!issueUrl} className="min-h-0 space-y-4 overflow-y-auto p-1" onPaste={handlePaste}>
          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="feedback-title">
              {t("feedback.summary", "标题")}
            </label>
            <Input
              id="feedback-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={t("feedback.summaryPlaceholder", "一句话说明反馈内容")}
              disabled={submitting || !!issueUrl}
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="feedback-message">
              {t("feedback.details", "详情")}
            </label>
            <Textarea
              id="feedback-message"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              placeholder={t("feedback.detailsPlaceholder", "发生了什么？你期望它怎样工作？可直接粘贴截图。")}
              className="min-h-[128px] resize-none"
              disabled={submitting || !!issueUrl}
            />
            {screenshots.length > 0 && (
              <div className="grid grid-cols-5 gap-2 pt-1">
                {screenshots.map((screenshot, index) => (
                  <div key={`${screenshot.name}-${index}`} className="group relative aspect-square overflow-hidden rounded-md border border-foreground/10 bg-foreground/5">
                    <img src={screenshot.previewUrl} alt={screenshot.name} className="h-full w-full object-cover" />
                    {!submitting && !issueUrl && (
                      <button
                        type="button"
                        className="absolute right-1 top-1 rounded bg-background/90 p-0.5 opacity-0 shadow-xs transition-opacity group-hover:opacity-100"
                        aria-label={t("common.remove", "移除")}
                        onClick={() => setAttachments(prev => ({ ...prev, screenshots: prev.screenshots.filter((_, i) => i !== index) }))}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="feedback-email">
              {t("feedback.contact", "联系方式")}
              <span className="ml-1 text-muted-foreground">{t("common.optional", "可选")}</span>
            </label>
            <Input
              id="feedback-email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder={t("feedback.contactPlaceholder", "方便追问时填写邮箱")}
              disabled={submitting || !!issueUrl}
            />
          </div>
        </div>

        {error && !issueUrl && (
          <div role="alert" className="max-h-[20dvh] overflow-y-auto rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
            {error}
          </div>
        )}

        {issueUrl && (
          <div role="status" className="overflow-y-auto rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm text-emerald-700 dark:text-emerald-300">
            {t("feedback.sent", "反馈已提交到 GitHub issue。")}
          </div>
        )}

        <DialogFooter>
          {issueUrl ? (
            <>
              <Button variant="ghost" onClick={() => handleOpenChange(false)}>
                {t("common.close")}
              </Button>
              <Button onClick={() => window.electronAPI.openUrl(issueUrl)}>
                {t("feedback.openIssue", "查看 issue")}
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => handleOpenChange(false)} disabled={submitting}>
                {t("common.cancel")}
              </Button>
              <Button onClick={handleSubmit} disabled={!canSubmit}>
                {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {t("feedback.submit", "提交反馈")}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
