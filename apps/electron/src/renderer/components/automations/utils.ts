/**
 * Shared automation utilities.
 *
 * Cron helpers used by AutomationInfoPage.
 * Time formatting shared by AutomationsListPanel and AutomationEventTimeline.
 */

import { Cron } from 'croner'

// Electron can wrap RPC errors and drop custom Error properties.
export function automationTargetErrorKey(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('AUTOMATION_IDLESS_DUPLICATE')) return 'automations.idlessDuplicate'
  if (message.includes('AUTOMATION_DUPLICATE_ID')) return 'automations.duplicateId'
  if (message.includes('AUTOMATION_WEBHOOK_ADDRESS_UNMATCHED')) return 'automations.webhookAddressUnmatched'
  if (message.includes('AUTOMATION_WEBHOOK_AMBIGUOUS')) return 'automations.webhookAmbiguous'
  if (message.includes('AUTOMATION_TARGET_CHANGED')) return 'automations.targetChanged'
  return undefined
}

/**
 * Format a timestamp as a compact relative time string (e.g. "3m", "2h", "5d").
 * Used by both AutomationsListPanel (trailing timestamp) and AutomationEventTimeline.
 */
export function formatShortRelativeTime(timestamp: number): string {
  const diff = Date.now() - timestamp
  const seconds = Math.floor(diff / 1000)
  const minutes = Math.floor(diff / 60000)
  const hours = Math.floor(diff / 3600000)
  const days = Math.floor(diff / 86400000)

  if (seconds < 60) return 'Just now'
  if (minutes < 60) return `${minutes}m ago`
  if (hours < 24) return `${hours}h ago`
  return `${days}d ago`
}

/**
 * Describe a cron expression in human-readable form.
 */
export function describeCron(cron: string): string {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return 'Invalid schedule'

  const [minute, hour, dom, month, dow] = parts

  if (hour === '*' && dom === '*' && month === '*' && dow === '*') {
    if (minute === '*') return 'Every minute'
    const step = /^\*\/(\d+)$/.exec(minute)
    if (step && 60 % Number(step[1]) === 0) return `Every ${step[1]} minutes`
    if (/^\d+$/.test(minute)) return `Every hour at :${minute.padStart(2, '0')}`
  }
  if (!/^\d+$/.test(hour) || !/^\d+$/.test(minute)) return cron
  if (dom === '*' && month === '*') {
    const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`
    if (dow === '*') return `Daily at ${time}`
    if (dow === '1-5') return `Weekdays at ${time}`
    if (dow === '0,6') return `Weekends at ${time}`
    return cron
  }
  if (/^\d+$/.test(dom) && month === '*' && dow === '*') {
    const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`
    return `Monthly on day ${dom} at ${time}`
  }
  return cron
}

/**
 * Compute the next N run times for a cron expression using croner.
 */
export function computeNextRuns(cron: string, count: number = 3, timezone?: string): Date[] {
  try {
    const job = new Cron(cron, timezone ? { timezone } : undefined)
    return job.nextRuns(count)
  } catch {
    return []
  }
}
