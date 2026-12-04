import type { WalletBalance, WalletEntriesPage, WalletRequest, WalletView } from '@craft-agent/shared/billing'

interface WalletReplies {
  wallet: WalletView
  jumeng: WalletBalance
  entries: WalletEntriesPage
}

export type WalletReply<K extends WalletRequest['kind'] = WalletRequest['kind']> =
  | { ok: true; data: WalletReplies[K] }
  | { ok: false; code: string; status?: number }

export type RequestClientWallet = <R extends WalletRequest>(request: R, accountKey: string) => Promise<WalletReply<R['kind']>>

export function walletAccountKey(user: { provider: string; organizationId?: string; userId: string }): string {
  return JSON.stringify([user.provider, user.organizationId ?? null, user.userId])
}

export function readWalletRequest(value: unknown): WalletRequest | undefined {
  if (!value || typeof value !== 'object' || !('kind' in value)) return
  const input = value as Record<string, unknown>
  switch (input.kind) {
    case 'wallet': return { kind: 'wallet' }
    case 'jumeng': return { kind: 'jumeng' }
    case 'entries':
      if (input.cursor === undefined) return { kind: 'entries' }
      if (typeof input.cursor === 'string' && input.cursor.length > 0 && input.cursor.length <= 1024) {
        return { kind: 'entries', cursor: input.cursor }
      }
      break
  }
}

export function isWalletDecimal(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 100 && /^-?\d+(?:\.\d+)?$/.test(value)
}
