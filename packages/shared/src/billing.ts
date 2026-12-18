export function isFreeHostedModel(modelId: string | undefined): boolean {
  return modelId === 'deepseek-v4-flash'
}

const BILLING_MODEL_CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/

export function normalizeBillingModelName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 256 || BILLING_MODEL_CONTROL_CHARS_RE.test(trimmed)) return null
  return trimmed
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
  recordUnchargedUsage(input: BillingAdmission, upstreamRequestId: string | null, usageId?: string): Promise<void>
  pendingUsage(): Promise<PendingModelUsage[]>
  settleUsage(id: string, requestId: string, receipt: unknown): Promise<boolean>
  deferUsage(id: string): Promise<void>
}

export type UsageRecordRetryKind = 'paid' | 'uncharged'

export interface UsageRecordRetryMessage {
  version: 1
  kind: UsageRecordRetryKind
  usageId: string
  subject: string
  model: string
  receiptId: string | null
  billingTier: 'paid' | 'free' | 'canary'
  modelCallId: string | null
  logReceiptId?: string | null
  recordedAt: number
  enqueuedAt: number
}

export interface QueueProducerLike<T> {
  send(body: T, options?: { delaySeconds?: number }): Promise<unknown>
}

export interface QueueMessageLike<T> {
  readonly id: string
  readonly attempts: number
  readonly body: T
  ack(): void
  retry(options?: { delaySeconds?: number }): void
}

export interface QueueBatchLike<T> {
  readonly queue: string
  readonly messages: readonly QueueMessageLike<T>[]
}
