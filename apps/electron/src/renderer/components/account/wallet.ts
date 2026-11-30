import type { WalletView } from '@craft-agent/shared/billing'
import type { RequestClientWallet, WalletReply } from '../../../shared/wallet'

const unavailable = { ok: false, code: 'wallet_unavailable' } as const

export const requestWallet: RequestClientWallet = async (request, accountKey) => {
  try {
    return await window.electronAPI?.requestClientWallet?.(request, accountKey) ?? unavailable
  } catch {
    return unavailable
  }
}

export function shouldGuideToWallet(wallet: WalletView): boolean {
  const nonzero = /[1-9]/.test(wallet.balance)
  if (nonzero && !wallet.balance.startsWith('-')) return false
  return !(wallet.autoTopup && (nonzero || wallet.jumeng !== null))
}

export function isWalletDisabled(reply: WalletReply): boolean {
  return !reply.ok && reply.status === 404 && reply.code === 'wallet_unavailable'
}

export function formatWalletPoints(value: string, locale: string): string {
  const negative = value.startsWith('-')
  const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.')
  const cents = BigInt(whole ?? '0') * 100n
    + BigInt(fraction.slice(0, 2).padEnd(2, '0')) + (Number(fraction[2] ?? '0') >= 5 ? 1n : 0n)
  const integer = new Intl.NumberFormat(locale).format(negative && cents !== 0n ? (-(cents / 100n) || -0) : cents / 100n)
  const digits = new Intl.NumberFormat(locale, { minimumIntegerDigits: 2 }).format(cents % 100n)
  const separator = new Intl.NumberFormat(locale).formatToParts(1.1).find(part => part.type === 'decimal')?.value ?? '.'
  return `${integer}${separator}${digits}`
}
