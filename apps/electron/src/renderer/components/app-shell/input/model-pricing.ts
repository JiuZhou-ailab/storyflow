// input: Managed model ID, optional gateway JM_POINT pricing metadata, i18n translator, and locale
// output: Compact badge label plus honest hover breakdown for the model picker menu
// pos: Pure presentation helper for hosted model unit prices beside each model menu item

import { isFreeHostedModel, type ModelPricing } from '@craft-agent/shared/billing'

export interface ModelPriceDisplay {
  badge: string
  tooltipLines?: string[]
  ariaLabel?: string
}

type Translate = (key: string, options?: Record<string, string>) => string

export function formatModelPricePoints(value: number, locale?: string): string {
  const normalized = Object.is(value, -0) ? 0 : value
  const maximumFractionDigits = normalized > 0 && normalized < 1 ? 4 : 3
  try {
    return new Intl.NumberFormat(locale, {
      useGrouping: false,
      minimumFractionDigits: 0,
      maximumFractionDigits,
    }).format(normalized)
  } catch {
    return new Intl.NumberFormat('en', {
      useGrouping: false,
      minimumFractionDigits: 0,
      maximumFractionDigits,
    }).format(normalized)
  }
}

export function formatManagedModelPrice({
  modelId,
  pricing,
  t,
  locale,
}: {
  modelId: string
  pricing?: ModelPricing
  t: Translate
  locale?: string
}): ModelPriceDisplay {
  if (isFreeHostedModel(modelId)) {
    return { badge: t('chat.modelPicker.limitedTimeFree') }
  }
  if (!pricing) {
    // Graceful fallback before gateway pricing is fetched or when an upstream model lacks rate metadata.
    return { badge: '0.50x' }
  }
  if (pricing.mode === 'per_request') {
    const amount = formatModelPricePoints(pricing.perRequest, locale)
    const detail = t('chat.modelPicker.priceDetailPerRequest', { amount })
    return {
      badge: t('chat.modelPicker.pricePerRequest', { amount }),
      tooltipLines: [
        detail,
        t('chat.modelPicker.priceSettlementNote'),
      ],
      ariaLabel: detail,
    }
  }

  const input = formatModelPricePoints(pricing.inputPerMillion, locale)
  const output = formatModelPricePoints(pricing.outputPerMillion, locale)
  const variableRate = Boolean(pricing.tiered || pricing.dynamicMultiplier)
  const badge = variableRate
    ? t('chat.modelPicker.pricePerMillionTokensFrom', { input, output })
    : t('chat.modelPicker.pricePerMillionTokens', { input, output })
  const detail = t('chat.modelPicker.priceDetailPerMillion', { input, output })
  const tooltipLines = [
    detail,
    t('chat.modelPicker.priceSettlementNote'),
    ...(pricing.tiered ? [t('chat.modelPicker.priceTieredNote')] : []),
    ...(pricing.dynamicMultiplier ? [t('chat.modelPicker.priceDynamicNote')] : []),
  ]
  return {
    badge,
    tooltipLines,
    ariaLabel: tooltipLines.join(' · '),
  }
}
