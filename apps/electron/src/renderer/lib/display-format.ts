// input: Epoch timestamps
// output: Localized relative-time labels
// pos: Tiny display helpers shared by project manager and workspace create forms

/** Relative activity label for list rows. */
export function formatRelativeTimestamp(at: number | undefined, empty = '未打开过', locale = 'zh-CN'): string {
  if (typeof at !== 'number') return empty
  const delta = Date.now() - at
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (!locale.startsWith('zh') && delta < 7 * day) {
    const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' })
    if (delta < minute) return relative.format(0, 'second')
    if (delta < hour) return relative.format(-Math.floor(delta / minute), 'minute')
    if (delta < day) return relative.format(-Math.floor(delta / hour), 'hour')
    return relative.format(-Math.floor(delta / day), 'day')
  }
  if (delta < minute) return '刚刚'
  if (delta < hour) return `${Math.floor(delta / minute)} 分钟前`
  if (delta < day) return `${Math.floor(delta / hour)} 小时前`
  if (delta < 7 * day) return `${Math.floor(delta / day)} 天前`
  try {
    return new Date(at).toLocaleDateString(locale, { month: 'short', day: 'numeric' })
  } catch {
    return locale.startsWith('zh') ? '更早' : empty
  }
}
