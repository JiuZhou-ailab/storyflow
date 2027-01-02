import { isFreeHostedModel, type WalletBalance, type WalletView } from '@craft-agent/shared/billing'
import type { RequestClientWallet } from '../../../shared/wallet'

const unavailable = { ok: false, code: 'wallet_unavailable' } as const

export const requestWallet: RequestClientWallet = async (request, accountKey) => {
  try {
    return await window.electronAPI?.requestClientWallet?.(request, accountKey) ?? unavailable
  } catch {
    return unavailable
  }
}

export async function getWalletPreflightMessage(modelId: string | undefined, readWallet: () => Promise<WalletView | null>) {
  if (isFreeHostedModel(modelId)) return
  const wallet = await readWallet()
  if (wallet?.jumeng === null) return getJumengBindingMessage(wallet)
}

export function getJumengBindingMessage(wallet: WalletView | null) {
  return wallet?.jumengBindingStatus === 'lookup_failed' ? 'settings.wallet.bindingLookupFailed' : 'settings.wallet.unbound'
}

export function getWalletPaymentMessage(status: WalletView['paymentStatus'], balance?: WalletBalance | null) {
  const debt = balance?.stale ? undefined : balance?.debtStatus
  if (debt === 'insufficient') return 'settings.wallet.paymentDue'
  if (debt === 'collecting') return 'settings.wallet.paymentCollecting'
  if (status === 'payment_unconfirmed') return 'settings.wallet.paymentUnconfirmed'
  if (status === 'payment_due' && !debt) return 'settings.wallet.paymentPending'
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
