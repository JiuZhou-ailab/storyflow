import { describe, expect, it } from 'bun:test'
import { getProviderIcon, isMonochromeProviderIcon } from '../provider-icons'

describe('isMonochromeProviderIcon', () => {
  it('flags black artwork so it can be inverted on dark surfaces', () => {
    expect(isMonochromeProviderIcon(getProviderIcon('openai')!)).toBe(true)
    expect(isMonochromeProviderIcon(getProviderIcon('pi', null, 'deepseek')!)).toBe(true)
  })

  it('leaves colored brand icons and remote favicons unchanged', () => {
    expect(isMonochromeProviderIcon(getProviderIcon('anthropic')!)).toBe(false)
    expect(isMonochromeProviderIcon('https://example.com/favicon.png')).toBe(false)
  })
})
