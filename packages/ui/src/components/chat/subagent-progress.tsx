// input: Live SubagentProgress snapshots carried by running subagent tool messages
// output: Progress wording shared with the processing indicator, and the ticking tool-card label
// pos: Keeps the tool card and the processing indicator consistent

import * as React from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { SubagentProgress } from '@craft-agent/core'

/** Compact clock that needs no translation: "42s", "4:05". */
export function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}:${(seconds % 60).toString().padStart(2, '0')}`
}

export function describeSubagentProgress(t: TFunction, progress: Omit<SubagentProgress, 'startedAt'>): string {
  return [
    t('chat.subagent.step', { step: progress.step }),
    progress.currentTool,
    progress.filesWritten > 0 ? t('chat.subagent.filesWritten', { count: progress.filesWritten }) : undefined,
  ].filter(Boolean).join(' · ')
}

export function SubagentProgressLabel({ progress }: { progress: SubagentProgress }) {
  const { t } = useTranslation()
  const [now, setNow] = React.useState(Date.now)
  React.useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [])
  const elapsed = Math.max(0, Math.floor((now - progress.startedAt) / 1000))
  return (
    <span data-testid="subagent-progress" className="flex min-w-0 tabular-nums">
      <span className="truncate">{describeSubagentProgress(t, progress)}</span>
      <span className="shrink-0 whitespace-pre"> · {formatElapsed(elapsed)}</span>
    </span>
  )
}
