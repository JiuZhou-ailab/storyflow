export type WalletErrorCode = 'wallet_insufficient_balance' | 'wallet_recharge_pending' | 'wallet_recharge_unconfirmed'
  | 'wallet_jumeng_insufficient_balance' | 'wallet_topup_limit' | 'wallet_unavailable'

export interface WalletView {
  currency: 'JM_POINT'
  balance: string
  autoTopup: boolean
  jumeng: { name: string; phoneMasked: string } | null
  pendingTopup: boolean
  autoTopupUnconfirmed?: boolean
}

export interface WalletEntriesPage {
  items: Array<{
    id: string
    kind: 'manual_topup' | 'auto_topup' | 'model_usage'
    amount: string
    balanceAfter: string
    model?: string
    createdAt: number
  }>
  nextCursor: string | null
}

export interface WalletTopup {
  id: string
  status: 'pending' | 'succeeded' | 'failed'
  amount: string
  creditedAmount: string | null
  failureCode?: WalletErrorCode
}

export type WalletRequest =
  | { kind: 'wallet' }
  | { kind: 'jumeng' }
  | { kind: 'autoTopup'; enabled: boolean }
  | { kind: 'entries'; cursor?: string }
  | { kind: 'createTopup'; amount: string; requestId: string }
  | { kind: 'topup'; id: string }
  | { kind: 'topupByRequestId'; requestId: string }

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
  pendingUsage(): Promise<PendingModelUsage[]>
  settleUsage(id: string, requestId: string, receipt: unknown): Promise<boolean>
  deferUsage(id: string): Promise<void>
}
