// input: Upstream NewAPI /api/status and /api/pricing JSON payloads
// output: Per-model effective JM_POINT pricing after the hosted billing discount
// pos: Pure pricing adapter between upstream NewAPI rate tables and gateway /v1/models

import {
  HOSTED_MODEL_DISCOUNT_MULTIPLIER,
  isFreeHostedModel,
  type ModelPricing,
} from '../../../packages/shared/src/billing'

const DEFAULT_QUOTA_PER_UNIT = 500_000
const TOKENS_PER_MILLION = 1_000_000

export interface NewApiPricingOptions {
  /** Optional NewAPI group name when overriding the minimum enabled group ratio. */
  group?: string
  /** Storyflow hosted billing multiplier applied on top of NewAPI's JM_POINT quote (default 0.5). */
  discountMultiplier?: number
}

interface ParsedCurrencyConfig {
  exchangeRate: number
  usdPerRatioUnit: number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function normalizePoints(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function parseCurrencyConfig(statusBody: unknown): ParsedCurrencyConfig | null {
  const root = asRecord(statusBody)
  const data = asRecord(root?.data)
  if (!data) return null
  if (data.quota_display_type !== 'CUSTOM') return null
  const exchangeRate = finiteNumber(data.custom_currency_exchange_rate)
  if (exchangeRate === null || exchangeRate <= 0) return null
  const quotaPerUnit = finiteNumber(data.quota_per_unit)
  const resolvedQuotaPerUnit = quotaPerUnit !== null && quotaPerUnit > 0
    ? quotaPerUnit
    : DEFAULT_QUOTA_PER_UNIT
  return {
    exchangeRate,
    usdPerRatioUnit: TOKENS_PER_MILLION / resolvedQuotaPerUnit,
  }
}

function resolveGroupRatio(
  enableGroups: unknown,
  groupRatioMap: Record<string, unknown>,
  preferredGroup?: string,
): number {
  const trimmedGroup = preferredGroup?.trim()
  if (trimmedGroup) {
    const preferred = finiteNumber(groupRatioMap[trimmedGroup])
    if (preferred !== null && preferred >= 0) return preferred
  }
  if (!Array.isArray(enableGroups) || enableGroups.length === 0) return 1
  let min = Number.POSITIVE_INFINITY
  for (const group of enableGroups) {
    if (typeof group !== 'string') continue
    const ratio = finiteNumber(groupRatioMap[group])
    if (ratio !== null && ratio >= 0 && ratio < min) min = ratio
  }
  return Number.isFinite(min) ? min : 1
}

function splitTopLevelMulFactors(expr: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (depth === 0 && expr.slice(i, i + 3) === ' * ') {
      parts.push(expr.slice(start, i).trim())
      start = i + 3
      i += 2
    }
  }
  parts.push(expr.slice(start).trim())
  return parts.filter(Boolean)
}

function unwrapBalancedParens(expr: string): string {
  let current = expr.trim()
  while (current.startsWith('(') && current.endsWith(')')) {
    let depth = 0
    let wrapsWhole = true
    for (let i = 0; i < current.length; i += 1) {
      if (current[i] === '(') depth += 1
      else if (current[i] === ')') depth -= 1
      if (depth === 0 && i < current.length - 1) {
        wrapsWhole = false
        break
      }
    }
    if (!wrapsWhole || depth !== 0) break
    current = current.slice(1, -1).trim()
  }
  return current
}

function parseTieredExpression(rawExpr: string): {
  inputUsdPerMillion: number
  outputUsdPerMillion: number
  tiered: boolean
  dynamicMultiplier: boolean
} | null {
  const strippedVersion = rawExpr.trim().replace(/^v\d+:/, '').trim()
  if (!strippedVersion) return null

  const factors = splitTopLevelMulFactors(strippedVersion)
  let baseExpr = strippedVersion
  let dynamicMultiplier = false

  if (factors.length > 1) {
    const multiplierRe = /^\(.+ \? [\d.eE+-]+ : 1\)$/s
    const multiplierParts: string[] = []
    const baseParts: string[] = []
    for (const factor of factors) {
      if (multiplierRe.test(factor)) multiplierParts.push(factor)
      else baseParts.push(factor)
    }
    if (multiplierParts.length > 0 && baseParts.length === 1) {
      dynamicMultiplier = true
      baseExpr = unwrapBalancedParens(baseParts[0]!)
    }
  }

  const tierPattern = /tier\("[^"]*",\s*([^)]+)\)/g
  const tierBodies: string[] = []
  let match: RegExpExecArray | null
  while ((match = tierPattern.exec(baseExpr)) !== null) {
    if (match[1]) tierBodies.push(match[1])
  }
  if (tierBodies.length === 0) return null

  const firstTier = tierBodies[0]!
  const inputMatch = /\bp\s*\*\s*([\d.eE+-]+)/.exec(firstTier)
  const outputMatch = /\bc\s*\*\s*([\d.eE+-]+)/.exec(firstTier)
  if (!inputMatch || !outputMatch) return null

  const inputUsdPerMillion = finiteNumber(inputMatch[1])
  const outputUsdPerMillion = finiteNumber(outputMatch[1])
  if (
    inputUsdPerMillion === null || inputUsdPerMillion < 0
    || outputUsdPerMillion === null || outputUsdPerMillion < 0
  ) {
    return null
  }

  return {
    inputUsdPerMillion,
    outputUsdPerMillion,
    tiered: tierBodies.length > 1,
    dynamicMultiplier,
  }
}

export function parseNewApiModelPricing(
  statusBody: unknown,
  pricingBody: unknown,
  options?: NewApiPricingOptions,
): Record<string, ModelPricing> | null {
  const currency = parseCurrencyConfig(statusBody)
  if (!currency) return null

  const pricingRoot = asRecord(pricingBody)
  if (!pricingRoot || !Array.isArray(pricingRoot.data)) return null
  const groupRatioMap = asRecord(pricingRoot.group_ratio) ?? {}
  const discount = options?.discountMultiplier ?? HOSTED_MODEL_DISCOUNT_MULTIPLIER
  if (!Number.isFinite(discount) || discount < 0) return null

  const result: Record<string, ModelPricing> = {}

  for (const rawItem of pricingRoot.data) {
    const item = asRecord(rawItem)
    if (!item || typeof item.model_name !== 'string') continue
    const modelId = item.model_name.trim()
    if (!modelId || isFreeHostedModel(modelId)) continue

    const groupRatio = resolveGroupRatio(item.enable_groups, groupRatioMap, options?.group)
    const usdToUserPoints = groupRatio * currency.exchangeRate * discount

    // Tiered-expression models carry a placeholder model_ratio in NewAPI; never fall back to it.
    if (item.billing_mode === 'tiered_expr') {
      if (typeof item.billing_expr !== 'string') continue
      const parsed = parseTieredExpression(item.billing_expr)
      if (!parsed) continue
      result[modelId] = {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: normalizePoints(parsed.inputUsdPerMillion * usdToUserPoints),
        outputPerMillion: normalizePoints(parsed.outputUsdPerMillion * usdToUserPoints),
        ...(parsed.tiered ? { tiered: true } : {}),
        ...(parsed.dynamicMultiplier ? { dynamicMultiplier: true } : {}),
      }
      continue
    }

    if (item.quota_type === 1) {
      const modelPrice = finiteNumber(item.model_price)
      if (modelPrice === null || modelPrice < 0) continue
      result[modelId] = {
        currency: 'JM_POINT',
        mode: 'per_request',
        perRequest: normalizePoints(modelPrice * usdToUserPoints),
      }
      continue
    }

    if (item.quota_type === 0) {
      const modelRatio = finiteNumber(item.model_ratio)
      const completionRatio = finiteNumber(item.completion_ratio)
      if (
        modelRatio === null || modelRatio < 0
        || completionRatio === null || completionRatio < 0
      ) {
        continue
      }
      const inputUsdPerMillion = currency.usdPerRatioUnit * modelRatio
      const outputUsdPerMillion = inputUsdPerMillion * completionRatio
      result[modelId] = {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion: normalizePoints(inputUsdPerMillion * usdToUserPoints),
        outputPerMillion: normalizePoints(outputUsdPerMillion * usdToUserPoints),
      }
    }
  }

  return result
}
