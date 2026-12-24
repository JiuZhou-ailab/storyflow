// input: Error message model, link handler, session ID, and manual retry callback
// output: Rendered error card with recovery action buttons and collapsible technical details
// pos: Leaf UI component extracted from ChatDisplay for isolated rendering and tests

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { AnimatedCollapsibleContent } from '@/components/ui/collapsible'
import type { Message } from '../../../shared/types'
import { getErrorMessageBody, handleErrorMessageAction, redactErrorDetails, runRetry } from './error-message-actions'

export function ErrorMessage({
  message,
  onOpenUrl,
  sessionId,
  onRetry,
}: {
  message: Message
  onOpenUrl?: (url: string) => void
  sessionId?: string
  onRetry?: () => void | Promise<void>
}) {
  const { t } = useTranslation()
  const hasDetails = (message.errorDetails && message.errorDetails.length > 0) || message.errorOriginal
  const body = getErrorMessageBody(message)
  const original = message.errorOriginal && redactErrorDetails(message.errorOriginal)
  const details = message.errorDetails?.map(redactErrorDetails)
  const [detailsOpen, setDetailsOpen] = React.useState(false)
  const [retrying, setRetrying] = React.useState(false)
  const actions = message.errorActions?.filter(a => {
    if (a.action === 'open_url') return !!a.url && !!onOpenUrl
    return true
  })

  return (
    <div className="flex justify-start mt-4">
      {/* Subtle bg (3% opacity) + tinted shadow for softer error appearance */}
      <div
        className="max-w-[80%] shadow-tinted rounded-[8px] pl-5 pr-4 pt-2 pb-2.5 break-words"
        style={{
          backgroundColor: 'oklch(from var(--destructive) l c h / 0.03)',
          '--shadow-color': 'var(--destructive-rgb)',
        } as React.CSSProperties}
      >
        <div className="text-xs text-destructive/50 mb-0.5 font-semibold">
          {message.errorTitle || t('common.error')}
        </div>
        <p className="text-sm text-destructive">{body}</p>

        {/* Action buttons */}
        {actions && actions.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {actions.map((action) => (
              <button
                key={action.key}
                disabled={action.action === 'retry' && retrying}
                aria-busy={action.action === 'retry' && retrying}
                onClick={() => {
                  handleErrorMessageAction(action, {
                    sessionId,
                    onOpenUrl,
                    onRetry: onRetry && (() => {
                      void runRetry(message.id, onRetry, setRetrying)
                    }),
                  })
                }}
                className="text-xs px-2 py-0.5 rounded border border-destructive/20 text-destructive/70 hover:text-destructive hover:border-destructive/40 transition-colors"
              >
                {action.label}{action.action === 'open_url' ? ' ↗' : ''}
              </button>
            ))}
          </div>
        )}

        {/* Collapsible Details Toggle */}
        {hasDetails && (
          <div className="mt-2">
            <button
              onClick={() => setDetailsOpen(!detailsOpen)}
              className="flex items-center gap-1 text-xs text-destructive/70 hover:text-destructive transition-colors"
            >
              {detailsOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              <span>{detailsOpen ? t('chat.hideTechnicalDetails') : t('chat.showTechnicalDetails')}</span>
            </button>

            <AnimatedCollapsibleContent isOpen={detailsOpen} className="overflow-hidden">
              <div className="mt-2 pt-2 border-t border-destructive/20 text-xs text-destructive/60 font-mono space-y-0.5">
                {details?.map((detail, i) => (
                  <div key={i}>{detail}</div>
                ))}
                {original && !details?.some(detail => detail.includes('Raw error:') && detail.includes(original)) && (
                  original.length <= 200 ? (
                    <div className="mt-1 select-text">{t('chat.rawError')} {original}</div>
                  ) : (
                    <details className="group/raw mt-1">
                      <summary className="cursor-pointer">
                        {t('chat.rawError')} <span className="group-open/raw:hidden">{original.slice(0, 200)}…</span>
                      </summary>
                      <pre className="max-h-64 select-text overflow-y-auto whitespace-pre-wrap break-all">{original}</pre>
                    </details>
                  )
                )}
              </div>
            </AnimatedCollapsibleContent>
          </div>
        )}
      </div>
    </div>
  )
}
