import type { WalletEntriesPage, WalletRequest, WalletTopup, WalletView } from '@craft-agent/shared/billing'

interface WalletReplies {
  wallet: WalletView
  jumeng: { balance: string }
  autoTopup: WalletView
  entries: WalletEntriesPage
  createTopup: WalletTopup
  topup: WalletTopup
  topupByRequestId: WalletTopup
}

export type WalletReply<K extends WalletRequest['kind'] = WalletRequest['kind']> =
  | { ok: true; data: WalletReplies[K] }
  | { ok: false; code: string; status?: number }

export type RequestClientWallet = <R extends WalletRequest>(request: R, accountKey: string) => Promise<WalletReply<R['kind']>>

export const MAX_WALLET_TOPUP = 9_007_199

export function walletAccountKey(user: { provider: string; organizationId?: string; userId: string }): string {
  return JSON.stringify([user.provider, user.organizationId ?? null, user.userId])
}

export function isWalletTopupAmount(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,6}$/.test(value) && Number(value) <= MAX_WALLET_TOPUP
}

export function readWalletRequest(value: unknown): WalletRequest | undefined {
  if (!value || typeof value !== 'object' || !('kind' in value)) return
  const input = value as Record<string, unknown>
  switch (input.kind) {
    case 'wallet': return { kind: 'wallet' }
    case 'jumeng': return { kind: 'jumeng' }
    case 'autoTopup':
      if (typeof input.enabled === 'boolean') return { kind: 'autoTopup', enabled: input.enabled }
      break
    case 'entries':
      if (input.cursor === undefined) return { kind: 'entries' }
      if (typeof input.cursor === 'string' && input.cursor.length > 0 && input.cursor.length <= 1024) {
        return { kind: 'entries', cursor: input.cursor }
      }
      break
    case 'createTopup':
      if (isWalletTopupAmount(input.amount) && isWalletTopupId(input.requestId)) {
        return { kind: 'createTopup', amount: input.amount, requestId: input.requestId }
      }
      break
    case 'topup':
      if (isWalletTopupId(input.id)) return { kind: 'topup', id: input.id }
      break
    case 'topupByRequestId':
      if (isWalletTopupId(input.requestId)) return { kind: 'topupByRequestId', requestId: input.requestId }
      break
  }
}

export function isWalletTopupId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{1,80}$/.test(value)
}

export function isWalletDecimal(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 100 && /^-?\d+(?:\.\d+)?$/.test(value)
}
