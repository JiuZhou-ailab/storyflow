// input: display-format timestamp helper
// output: Contract tests for relative timestamps
// pos: Guards shared project-list display utilities

import { describe, expect, it } from 'bun:test'
import { formatRelativeTimestamp } from '../display-format'

describe('formatRelativeTimestamp', () => {
  it('returns empty label for missing values', () => {
    expect(formatRelativeTimestamp(undefined)).toBe('未打开过')
  })

  it('uses the rail language for relative and calendar dates', () => {
    expect(formatRelativeTimestamp(Date.now() - 10_000, '', 'en')).toBe('now')
    expect(formatRelativeTimestamp(Date.now() - 5 * 60_000, '', 'en')).toContain('ago')
    expect(formatRelativeTimestamp(new Date(2020, 0, 1).getTime(), '', 'en')).toBe('Jan 1')
  })

  it('labels recent timestamps', () => {
    expect(formatRelativeTimestamp(Date.now() - 10_000)).toBe('刚刚')
    expect(formatRelativeTimestamp(Date.now() - 5 * 60_000)).toBe('5 分钟前')
  })
})
