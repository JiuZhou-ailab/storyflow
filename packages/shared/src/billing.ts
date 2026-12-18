export function isFreeHostedModel(modelId: string | undefined): boolean {
  return modelId === 'deepseek-v4-flash'
}

export type WalletErrorCode = 'wallet_jumeng_unbound' | 'wallet_jumeng_insufficient_balance'
  | 'wallet_payment_due' | 'wallet_unavailable'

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
  id?: string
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
