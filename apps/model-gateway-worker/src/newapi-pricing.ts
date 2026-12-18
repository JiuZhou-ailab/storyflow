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

/**
 * Rounds a JM_POINT unit price for display. Returns null when the result is not a finite,
 * non-negative number (e.g. an extreme upstream ratio overflowing to Infinity), so the caller
 * omits that model's pricing instead of serializing Infinity as JSON null.
 */
function normalizePoints(value: number): number | null {
  const rounded = Math.round(value * 1_000_000) / 1_000_000
  return Number.isFinite(rounded) && rounded >= 0 ? rounded : null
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
    // Only `(cond ? N : 1)` surcharges with N >= 1 keep the base tier a true lower bound.
    // Any other extra factor (discounts, unknown functions) would make the "from" price wrong.
    const multiplierRe = /^\(.+ \? ([\d.eE+-]+) : 1\)$/s
    const baseParts: string[] = []
    for (const factor of factors) {
      const multiplier = multiplierRe.exec(factor)
      if (!multiplier) {
        baseParts.push(factor)
        continue
      }
      const surcharge = finiteNumber(multiplier[1])
      if (surcharge === null || surcharge < 1) return null
    }
    if (baseParts.length !== 1) return null
    dynamicMultiplier = true
    baseExpr = unwrapBalancedParens(baseParts[0]!)
  }

  const tierPattern = /tier\("[^"]*",\s*([^)]+)\)/g
  const tierBodies: string[] = []
  let match: RegExpExecArray | null
  while ((match = tierPattern.exec(baseExpr)) !== null) {
    if (match[1]) tierBodies.push(match[1])
  }
  if (tierBodies.length === 0) return null

  // The "from" price is the cheapest tier per dimension; tier order in the expression is not
  // a price order. Every tier must parse, otherwise the minimum is not trustworthy.
  let inputUsdPerMillion = Number.POSITIVE_INFINITY
  let outputUsdPerMillion = Number.POSITIVE_INFINITY
  for (const tierBody of tierBodies) {
    const inputMatch = /\bp\s*\*\s*([\d.eE+-]+)/.exec(tierBody)
    const outputMatch = /\bc\s*\*\s*([\d.eE+-]+)/.exec(tierBody)
    const tierInput = inputMatch ? finiteNumber(inputMatch[1]) : null
    const tierOutput = outputMatch ? finiteNumber(outputMatch[1]) : null
    if (tierInput === null || tierInput < 0 || tierOutput === null || tierOutput < 0) return null
    inputUsdPerMillion = Math.min(inputUsdPerMillion, tierInput)
    outputUsdPerMillion = Math.min(outputUsdPerMillion, tierOutput)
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
      const inputPerMillion = normalizePoints(parsed.inputUsdPerMillion * usdToUserPoints)
      const outputPerMillion = normalizePoints(parsed.outputUsdPerMillion * usdToUserPoints)
      if (inputPerMillion === null || outputPerMillion === null) continue
      result[modelId] = {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion,
        outputPerMillion,
        ...(parsed.tiered ? { tiered: true } : {}),
        ...(parsed.dynamicMultiplier ? { dynamicMultiplier: true } : {}),
      }
      continue
    }

    if (item.quota_type === 1) {
      const modelPrice = finiteNumber(item.model_price)
      if (modelPrice === null || modelPrice < 0) continue
      const perRequest = normalizePoints(modelPrice * usdToUserPoints)
      if (perRequest === null) continue
      result[modelId] = {
        currency: 'JM_POINT',
        mode: 'per_request',
        perRequest,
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
      const inputPerMillion = normalizePoints(inputUsdPerMillion * usdToUserPoints)
      const outputPerMillion = normalizePoints(outputUsdPerMillion * usdToUserPoints)
      if (inputPerMillion === null || outputPerMillion === null) continue
      result[modelId] = {
        currency: 'JM_POINT',
        mode: 'per_token',
        inputPerMillion,
        outputPerMillion,
      }
    }
  }

  return result
}
