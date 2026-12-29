// input: Live SubagentProgress snapshots carried by running subagent tool messages
// output: Shared progress wording, selection of the run to feature, and the ticking tool-card label
// pos: Keeps the tool card and the session status line consistent

import * as React from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { Message, SubagentProgress } from '@craft-agent/core'

/** Compact clock that needs no translation: "42s", "4:05". */
export function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}:${(seconds % 60).toString().padStart(2, '0')}`
}

function describeSubagentProgress(t: TFunction, progress: SubagentProgress): string {
  return [
    t('chat.subagent.step', { step: progress.step }),
    progress.currentTool,
    progress.filesWritten > 0 ? t('chat.subagent.filesWritten', { count: progress.filesWritten }) : undefined,
  ].filter(Boolean).join(' · ')
}

export interface SubagentStatus {
  message: string
  startedAt: number
}

/** Status line for the longest-running subagent, or undefined when none is running. */
export function getSubagentStatus(t: TFunction, messages: readonly Message[]): SubagentStatus | undefined {
  let featured: SubagentProgress | undefined
  let running = 0
  for (const { toolStatus, subagentProgress } of messages) {
    if (toolStatus !== 'executing' || !subagentProgress) continue
    running++
    if (!featured || subagentProgress.startedAt < featured.startedAt) featured = subagentProgress
  }
  if (!featured) return undefined

  const parts = [t('chat.subagent.running'), describeSubagentProgress(t, featured)]
  if (running > 1) parts.push(t('chat.subagent.moreRunning', { count: running - 1 }))
  return { message: parts.join(' · '), startedAt: featured.startedAt }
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
