import { describe, expect, it } from 'bun:test'
import { redactErrorDetails } from '../redact-error-details'

const VALUE = 'demoValue1234567890abcd'

describe('redact error details regressions', () => {
  it('keeps protected values hidden after escaped prefixes', () => {
    const cases = [
      String.raw`\token=${VALUE}`,
      String.raw`\secret=${VALUE}`,
      String.raw`\sk-${VALUE}`,
      String.raw`C:\dir\secret=${VALUE}`,
    ]

    for (const input of cases) {
      expect(redactErrorDetails(input)).not.toContain(VALUE)
    }
  })

  it('keeps repeated nested structures within the redaction time budget', () => {
    const nested = String.raw`\token={`
    const input = `cookie: ${nested.repeat(Math.ceil(160 * 1024 / nested.length))}`.slice(0, 160 * 1024)

    const samples: number[] = []
    for (let i = 0; i < 3; i++) {
      const started = process.cpuUsage()
      redactErrorDetails(input)
      const usage = process.cpuUsage(started)
      samples.push((usage.user + usage.system) / 1000)
    }

    expect(Math.min(...samples)).toBeLessThan(500)
  })
})
