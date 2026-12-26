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
})
