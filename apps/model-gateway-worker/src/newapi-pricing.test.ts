import { describe, expect, it } from 'bun:test'
import { parseNewApiModelPricing } from './newapi-pricing'

const JZAPI_STATUS = {
  success: true,
  data: {
    quota_display_type: 'CUSTOM',
    custom_currency_symbol: '💎',
    custom_currency_exchange_rate: 125,
    quota_per_unit: 500_000,
  },
}

const JZAPI_PRICING = {
  success: true,
  group_ratio: {
    default: 0.5,
    genai: 0.5,
    guoneijushen: 0.5,
    haiwaijushen: 0.5,
    juxiaomeng: 0.5,
    vip: 0.5,
  },
  data: [
    {
      model_name: 'gpt-6.1-sol',
      quota_type: 0,
      model_ratio: 37.5,
      completion_ratio: 2,
      enable_groups: ['genai', 'juxiaomeng', 'vip', 'default'],
      billing_mode: 'tiered_expr',
      billing_expr: 'len < 272000 ? tier("第1档", p * 2 + c * 10) : tier("第2档", p * 4 + c * 15)',
    },
    {
      model_name: 'gpt-6.3-astra',
      quota_type: 0,
      model_ratio: 37.5,
      completion_ratio: 2,
      enable_groups: ['default', 'genai', 'vip'],
      billing_mode: 'tiered_expr',
      billing_expr: 'len < 272000 ? tier("第1档", p * 8 + c * 40 + cr * 0.4) : tier("第2档", p * 16 + c * 60 + cr * 0.8)',
    },
    {
      model_name: 'gpt-5.6-sol',
      quota_type: 0,
      model_ratio: 37.5,
      completion_ratio: 8,
      enable_groups: ['default', 'genai', 'juxiaomeng', 'vip'],
      billing_mode: 'tiered_expr',
      billing_expr: 'len <= 272000 ? tier("第1档", p * 4 + c * 20) : tier("第2档", p * 8 + c * 30)',
    },
    {
      model_name: 'claude-sonnet-5',
      quota_type: 0,
      model_ratio: 1.5,
      completion_ratio: 5,
      enable_groups: ['default', 'genai', 'juxiaomeng', 'vip'],
    },
    {
      model_name: 'claude-opus-5-5',
      quota_type: 0,
      model_ratio: 2.5,
      completion_ratio: 5,
      enable_groups: ['vip', 'genai', 'juxiaomeng'],
    },
    {
      model_name: 'gemini-3.8-flash',
      quota_type: 0,
      model_ratio: 0.75,
      completion_ratio: 5,
      enable_groups: ['genai', 'vip', 'default'],
    },
    {
      model_name: 'gemini-4-argon',
      quota_type: 0,
      model_ratio: 2,
      completion_ratio: 5,
      enable_groups: ['default', 'genai', 'vip'],
    },
    {
      model_name: 'gemini-4-hydrogen',
      quota_type: 0,
      model_ratio: 0.75,
      completion_ratio: 5,
      enable_groups: ['vip', 'default', 'genai'],
    },
    {
      model_name: 'deepseek-v4-pro',
      quota_type: 0,
      model_ratio: 0.96,
      completion_ratio: 2,
      enable_groups: ['vip', 'default', 'genai'],
      billing_mode: 'tiered_expr',
      billing_expr: '(tier("基础定价", p * 1.44 + c * 4.32 + cr * 0.048)) * (hour("Asia/Shanghai") >= 9 && hour("Asia/Shanghai") < 12 ? 2 : 1) * (hour("Asia/Shanghai") >= 14 && hour("Asia/Shanghai") < 18 ? 2 : 1)',
    },
    {
      model_name: 'deepseek-v4-flash',
      quota_type: 0,
      model_ratio: 0.32,
      completion_ratio: 2,
      enable_groups: ['vip', 'default', 'genai'],
      billing_mode: 'tiered_expr',
      billing_expr: '(tier("基础定价", p * 0.16 + c * 0.64 + cr * 0.0032)) * (hour("Asia/Shanghai") >= 9 && hour("Asia/Shanghai") < 12 ? 2 : 1)',
    },
  ],
}

describe('parseNewApiModelPricing', () => {
  it('computes half-price JM_POINT unit rates for all managed models and skips free hosted models', () => {
    const parsed = parseNewApiModelPricing(JZAPI_STATUS, JZAPI_PRICING)

    expect(parsed).toEqual({
      'gpt-6.1-sol': {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 62.5,
        outputPerMillion: 312.5,
        tiered: true,
      },
      'gpt-6.3-astra': {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 250,
        outputPerMillion: 1250,
        tiered: true,
      },
      'gpt-5.6-sol': {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 125,
        outputPerMillion: 625,
        tiered: true,
      },
      'claude-sonnet-5': {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 93.75,
        outputPerMillion: 468.75,
      },
      'claude-opus-5-5': {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 156.25,
        outputPerMillion: 781.25,
      },
      'gemini-3.8-flash': {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 46.875,
        outputPerMillion: 234.375,
      },
      'gemini-4-argon': {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 125,
        outputPerMillion: 625,
      },
      'gemini-4-hydrogen': {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 46.875,
        outputPerMillion: 234.375,
      },
      'deepseek-v4-pro': {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 45,
        outputPerMillion: 135,
        dynamicMultiplier: true,
      },
    })
    expect(parsed?.['deepseek-v4-flash']).toBeUndefined()
  })

  it('supports per-request models and explicit pricing group overrides', () => {
    const parsed = parseNewApiModelPricing(JZAPI_STATUS, {
      group_ratio: { default: 1, vip: 0.4 },
      data: [
        {
          model_name: 'image-model',
          quota_type: 1,
          model_price: 0.16,
          enable_groups: ['default', 'vip'],
        },
        {
          model_name: 'claude-sonnet-5',
          quota_type: 0,
          model_ratio: 1.5,
          completion_ratio: 5,
          enable_groups: ['default', 'vip'],
        },
      ],
    }, { group: 'default' })

    expect(parsed).toEqual({
      'image-model': {
        currency: 'JM_POINT',
        mode: 'per_request',
        perRequest: 10,
      },
      'claude-sonnet-5': {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 187.5,
        outputPerMillion: 937.5,
      },
    })
  })

  it('fails closed for unparseable tiered expressions instead of reading placeholder model_ratio', () => {
    const parsed = parseNewApiModelPricing(JZAPI_STATUS, {
      group_ratio: { default: 0.5 },
      data: [
        {
          model_name: 'special-model',
          quota_type: 0,
          model_ratio: 37.5,
          completion_ratio: 2,
          enable_groups: ['default'],
          billing_mode: 'tiered_expr',
          billing_expr: 'custom_fn(p, c)',
        },
        {
          model_name: 'versioned-tier',
          quota_type: 0,
          model_ratio: 37.5,
          completion_ratio: 2,
          enable_groups: ['default'],
          billing_mode: 'tiered_expr',
          billing_expr: 'v2:tier("base", p * 2 + c * 8)',
        },
      ],
    })

    expect(parsed).toEqual({
      'versioned-tier': {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: 62.5,
        outputPerMillion: 250,
      },
    })
  })

  it('returns null when status does not use custom currency exchange rate', () => {
    expect(parseNewApiModelPricing({ data: { quota_display_type: 'USD', custom_currency_exchange_rate: 125 } }, JZAPI_PRICING)).toBeNull()
    expect(parseNewApiModelPricing({ data: { quota_display_type: 'CUSTOM', custom_currency_exchange_rate: 0 } }, JZAPI_PRICING)).toBeNull()
    expect(parseNewApiModelPricing(JZAPI_STATUS, { data: 'invalid' })).toBeNull()
  })
})
