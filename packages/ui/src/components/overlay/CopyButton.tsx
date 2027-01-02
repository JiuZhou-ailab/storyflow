/**
 * CopyButton - Reusable copy-to-clipboard button with feedback
 *
 * Shows "Copy" initially, then "Copied!" with checkmark for 2 seconds after copying.
 * Used in overlay headers for copying content.
 */

import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, Check } from 'lucide-react'
import { cn } from '../../lib/utils'

export interface CopyButtonProps {
  /** Content to copy to clipboard */
  content: string
  /** Optional label (default: "Copy") */
  label?: string
  /** Optional tooltip for the button */
  title?: string
  /** Optional className override */
  className?: string
}

export function CopyButton({ content, title, className }: CopyButtonProps) {
  const { t } = useTranslation()
  const resolvedTitle = title ?? t('common.copy')
  const [copied, setCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  const retryLabel = `${t('toast.copyFailed')} · ${t('common.retry')}`

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(content)
      setFailed(false)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
      setFailed(true)
    }
  }, [content])

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={cn(
        'flex items-center justify-center w-7 h-7 rounded-[6px] transition-colors shrink-0 select-none',
        copied
          ? 'text-success'
          : 'text-muted-foreground hover:text-foreground hover:bg-foreground/5',
        'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        className,
        failed && 'w-auto gap-1 px-1 text-xs text-destructive'
      )}
      title={failed ? retryLabel : copied ? t('common.copied') : resolvedTitle}
    >
      {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
      {failed && <span role="alert">{retryLabel}</span>}
    </button>
  )
}
