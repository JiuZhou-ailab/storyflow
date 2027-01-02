// input: Managed model IDs, gateway ModelPricing payloads, and real zh-Hans/en locale dictionaries
// output: Regression coverage for model picker price badges, tooltips, fallbacks, and FreeFormInput wiring
// pos: Guards hosted model price display without mounting the full composer

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import enLocale from '@craft-agent/shared/i18n/locales/en.json'
import zhHansLocale from '@craft-agent/shared/i18n/locales/zh-Hans.json'
import { formatManagedModelPrice, formatModelPricePoints } from '../model-pricing'

function makeTranslator(dict: Record<string, string>) {
  return (key: string, options?: Record<string, string>) => {
    const template = dict[key]
    if (!template) throw new Error(`Missing locale key: ${key}`)
    return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => options?.[name] ?? '')
  }
}

describe('formatManagedModelPrice', () => {
  const tZh = makeTranslator(zhHansLocale)
  const tEn = makeTranslator(enLocale)

  it('always displays limited-time free for free hosted models even when pricing metadata exists', () => {
    expect(formatManagedModelPrice({
      modelId: 'deepseek-v4-flash',
      pricing: { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 5, outputPerMillion: 20 },
      t: tZh,
      locale: 'zh-Hans',
    })).toEqual({ badge: '限时免费' })
  })

  it('falls back to 0.50x when a paid managed model has no pricing metadata yet', () => {
    expect(formatManagedModelPrice({
      modelId: 'claude-sonnet-5',
      pricing: undefined,
      t: tZh,
      locale: 'zh-Hans',
    })).toEqual({ badge: '0.50x' })
  })

  it('formats fixed per-token rates with exact JM_POINT precision and settlement notes', () => {
    const gemini = formatManagedModelPrice({
      modelId: 'gemini-3.8-flash',
      pricing: { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 46.875, outputPerMillion: 234.375 },
      t: tZh,
      locale: 'zh-Hans',
    })
    expect(gemini.badge).toBe('入 46.875 / 出 234.375 积分/百万 Token')
    expect(gemini.tooltipLines).toEqual([
      '输入 46.875 / 输出 234.375 剧梦积分（每百万 Token）',
      '已按半价折算；单次结算不足 0.5 积分免费，否则向上取整',
    ])

    const claudeEn = formatManagedModelPrice({
      modelId: 'claude-sonnet-5',
      pricing: { currency: 'JM_POINT', mode: 'per_token', inputPerMillion: 93.75, outputPerMillion: 468.75 },
      t: tEn,
      locale: 'en',
    })
    expect(claudeEn.badge).toBe('In 93.75 / Out 468.75 pts/1M tokens')
    expect(claudeEn.tooltipLines).toEqual([
      'Input 93.75 / Output 468.75 Jumeng points per 1M tokens',
      'Includes 0.5x discount; calls under 0.5 points are free, otherwise rounded up',
    ])
  })

  it('marks tiered and dynamic-multiplier models honestly in both badge and tooltip', () => {
    const gpt = formatManagedModelPrice({
      modelId: 'gpt-6.3-astra',
      pricing: {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 250,
        outputPerMillion: 1250,
        tiered: true,
      },
      t: tZh,
      locale: 'zh-Hans',
    })
    expect(gpt.badge).toBe('入 250 / 出 1250 积分/百万 Token 起')
    expect(gpt.tooltipLines).toEqual([
      '输入 250 / 输出 1250 剧梦积分（每百万 Token）',
      '已按半价折算；单次结算不足 0.5 积分免费，否则向上取整',
      '长上下文按上游阶梯价计费',
    ])

    const deepseek = formatManagedModelPrice({
      modelId: 'deepseek-v4-pro',
      pricing: {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 45,
        outputPerMillion: 135,
        dynamicMultiplier: true,
      },
      t: tEn,
      locale: 'en',
    })
    expect(deepseek.badge).toBe('From In 45 / Out 135 pts/1M tokens')
    expect(deepseek.tooltipLines).toEqual([
      'Input 45 / Output 135 Jumeng points per 1M tokens',
      'Includes 0.5x discount; calls under 0.5 points are free, otherwise rounded up',
      'Peak-hour or dynamic upstream multipliers may apply',
    ])
  })

  it('formats per-request pricing and handles small decimals and invalid locales safely', () => {
    const perCall = formatManagedModelPrice({
      modelId: 'custom-image',
      pricing: { currency: 'JM_POINT', mode: 'per_request', perRequest: 10 },
      t: tZh,
      locale: 'zh-Hans',
    })
    expect(perCall.badge).toBe('10 积分/次')
    expect(perCall.tooltipLines).toEqual([
      '每次调用 10 剧梦积分',
      '已按半价折算；单次结算不足 0.5 积分免费，否则向上取整',
    ])

    expect(formatModelPricePoints(0.0625, 'en')).toBe('0.0625')
    expect(formatModelPricePoints(-0, 'en')).toBe('0')
    expect(formatModelPricePoints(1250, 'invalid_locale_tag')).toBe('1250')
  })

  it('wires pricing through FreeFormInput model menu items without nesting tooltips on locked rows', () => {
    const source = readFileSync(new URL('../FreeFormInput.tsx', import.meta.url), 'utf-8')
    expect(source).toContain('formatManagedModelPrice({ modelId: option.id, pricing: option.pricing, t, locale: i18n.language })')
    expect(source).toContain('pricing: model.pricing,')
    expect(source).toContain('!disabled && priceDisplay?.tooltipLines?.length')
  })
})
