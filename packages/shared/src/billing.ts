export const HOSTED_MODEL_DISCOUNT_MULTIPLIER = 0.5

export function isFreeHostedModel(modelId: string | undefined): boolean {
  return modelId === 'deepseek-v4-flash'
}

export type ModelPricing =
  | {
      currency: 'JM_POINT'
      mode: 'per_token'
      /** Effective JM_POINT per 1M input tokens after the hosted discount. */
      inputPerMillion: number
      /** Effective JM_POINT per 1M output tokens after the hosted discount. */
      outputPerMillion: number
      /** True when upstream defines higher-rate tiers (e.g. long context). */
      tiered?: boolean
      /** True when upstream applies dynamic request/time multipliers (e.g. peak hours). */
      dynamicMultiplier?: boolean
    }
  | {
      currency: 'JM_POINT'
      mode: 'per_request'
      /** Effective JM_POINT per request after the hosted discount. */
      perRequest: number
    }

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function parseModelPricing(value: unknown): ModelPricing | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.currency !== 'JM_POINT') return null
  if (record.mode === 'per_token') {
    const { inputPerMillion, outputPerMillion, tiered, dynamicMultiplier } = record
    if (
      !isNonNegativeFiniteNumber(inputPerMillion)
      || !isNonNegativeFiniteNumber(outputPerMillion)
      || (tiered !== undefined && typeof tiered !== 'boolean')
      || (dynamicMultiplier !== undefined && typeof dynamicMultiplier !== 'boolean')
    ) {
      return null
    }
    return {
      currency: 'JM_POINT',
      mode: 'per_token',
      inputPerMillion,
      outputPerMillion,
      ...(tiered ? { tiered: true } : {}),
      ...(dynamicMultiplier ? { dynamicMultiplier: true } : {}),
    }
  }
  if (record.mode === 'per_request') {
    const { perRequest } = record
    if (!isNonNegativeFiniteNumber(perRequest)) return null
    return {
      currency: 'JM_POINT',
      mode: 'per_request',
      perRequest,
    }
  }
  return null
}

export function isValidModelPricing(value: unknown): value is ModelPricing {
  return parseModelPricing(value) !== null
}

export type WalletErrorCode = 'wallet_jumeng_unbound' | 'wallet_jumeng_insufficient_balance'
  | 'wallet_payment_due' | 'wallet_payment_collecting' | 'wallet_unavailable'

export interface WalletView {
  currency: 'JM_POINT'
  paymentStatus: 'ready' | 'payment_due' | 'payment_unconfirmed'
  jumeng: { name: string; userId: string } | null
  jumengBindingStatus?: 'lookup_failed'
}

export interface WalletBalance {
  balance: string
  asOf: number
  stale: boolean
  debtStatus?: 'clear' | 'collecting' | 'insufficient'
}

export interface WalletEntriesPage {
  items: Array<{
    id: string
    kind: 'model_usage' | 'debt_collection'
    amount: string | null
    model: string
    createdAt: number
    discountMultiplier?: 0.5
  }>
  nextCursor: string | null
}

export type WalletRequest =
  | { kind: 'wallet' }
  | { kind: 'jumeng' }
  | { kind: 'entries'; cursor?: string }

export interface BillingAdmission {
  subject: string
  model: string
}

export type BillingAdmissionResult = { id: string } | { code: WalletErrorCode }

export interface PendingModelUsage {
  id: string
  requestId: string
}

export interface BillingAuthority {
  ready(): Promise<boolean>
  admit(input: BillingAdmission): Promise<BillingAdmissionResult>
  recordUsage(id: string, upstreamRequestId: string | null): Promise<void>
  recordUnchargedUsage(input: BillingAdmission, upstreamRequestId: string | null): Promise<void>
  pendingUsage(): Promise<PendingModelUsage[]>
  settleUsage(id: string, requestId: string, receipt: unknown): Promise<boolean>
  deferUsage(id: string): Promise<void>
}
