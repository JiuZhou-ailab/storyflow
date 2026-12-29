// input: Turn activity of the open session
// output: Current step with its timers, a stall hint, and a screen reader status without running times
// pos: Bottom row of the transcript while a turn is running or stopping

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { AnimatePresence, motion } from 'motion/react'
import { describeSubagentProgress, Spinner } from '@craft-agent/ui'
import { cn } from '@/lib/utils'
import type { TurnActivity } from '../../../shared/types'
import { MIN_STEP_MS, nextTurnActivityDisplay, type TurnActivityDisplay } from './turn-activity-view'

type Translate = (key: string, params?: Record<string, string | number>) => string

function formatDuration(ms: number, t: Translate): string {
  const total = Math.floor(ms / 1000)
  const pad = (value: number) => value.toString().padStart(2, '0')
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return t('chat.turnActivity.durationHours', { hours, minutes: pad(minutes) })
  if (minutes > 0) return t('chat.turnActivity.durationMinutes', { minutes, seconds: pad(seconds) })
  return t('chat.turnActivity.durationSeconds', { seconds })
}

interface ProcessingIndicatorProps {
  activity?: TurnActivity
  /** Start of the turn as the transcript knows it, used until the Host reports activity. */
  turnStartedAt?: number
}

/** Matches TurnCard header layout for visual continuity. Mount with the session id as key. */
export function ProcessingIndicator({ activity, turnStartedAt }: ProcessingIndicatorProps) {
  const { t } = useTranslation()
  const [display, setDisplay] = React.useState<TurnActivityDisplay>(
    () => nextTurnActivityDisplay(null, activity, turnStartedAt, Date.now()),
  )

  const displayRef = React.useRef(display)

  React.useLayoutEffect(() => {
    let timer: number | undefined
    const update = () => {
      const now = Date.now()
      const next = nextTurnActivityDisplay(displayRef.current, activity, turnStartedAt, now)
      displayRef.current = next
      setDisplay(next)
      // A step that was held back appears as soon as the current one had its minimum time.
      const holdMs = MIN_STEP_MS - (now - next.shownSince)
      timer = window.setTimeout(update, holdMs > 0 ? holdMs : 1_000)
    }
    update()
    return () => window.clearTimeout(timer)
  }, [activity, turnStartedAt])

  const { view } = display
  const label = t(view.label.key, {
    ...view.label.params,
    // Round up: a countdown reaches zero when the wait is over, not a second before.
    ...(view.countdownMs !== undefined && {
      duration: formatDuration(Math.ceil(view.countdownMs / 1000) * 1000, t),
    }),
  })
  const announcement = view.announcement ? t(view.announcement.key, view.announcement.params) : label
  const hint = view.hint && t(view.hint.key)
  const elapsed = view.elapsedMs !== undefined && view.elapsedMs >= 1_000 && formatDuration(view.elapsedMs, t)
  const details = [
    view.otherTools > 0 && t('chat.turnActivity.moreTools', { number: view.otherTools }),
    view.turnElapsedMs !== undefined
      && t('chat.turnActivity.turnTotal', { duration: formatDuration(view.turnElapsedMs, t) }),
  ].filter(detail => typeof detail === 'string')

  return (
    <div data-testid="processing-indicator" className="px-3 py-1 -mb-1 text-[13px] text-muted-foreground">
      <div aria-hidden="true" className="flex items-center gap-2">
        {/* Spinner in same location as TurnCard chevron */}
        <div className="w-3 h-3 flex items-center justify-center shrink-0">
          <Spinner className="text-[10px]" />
        </div>
        {/* Keyed by step, so running times do not restart the crossfade. */}
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={view.id}
            className="min-h-5 flex flex-wrap items-center"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15, ease: 'easeInOut' }}
          >
            {label}
            {view.subtask && <span className="ml-1">· {describeSubagentProgress(t, view.subtask)}</span>}
            {elapsed && <span className="ml-1 tabular-nums">· {elapsed}</span>}
            {details.map((detail, index) => (
              <span key={index} className="ml-1 tabular-nums text-muted-foreground/60">· {detail}</span>
            ))}
          </motion.span>
        </AnimatePresence>
      </div>
      {hint && (
        <div
          aria-hidden="true"
          className={cn('pl-5', view.hint?.tone === 'warning' && 'text-amber-700 dark:text-amber-300')}
        >
          {hint}
        </div>
      )}
      <span role="status" className="sr-only">
        <span>{announcement}</span>
        {hint && <span>{hint}</span>}
      </span>
    </div>
  )
}
