import { describe, expect, test } from 'bun:test'
import type { WalletView } from '@craft-agent/shared/billing'
import { formatWalletPoints, getWalletPreflightMessage } from '../wallet'

const wallet: WalletView = {
  currency: 'JM_POINT', paymentStatus: 'ready',
  jumeng: { name: 'Example', userId: '415533' },
}

describe('wallet presentation', () => {
  test('guides only unbound accounts or explicitly unconfirmed payments; known debt goes to the gateway', () => {
    expect(getWalletPreflightMessage(wallet)).toBeUndefined()
    expect(getWalletPreflightMessage({ ...wallet, jumeng: null })).toBe('settings.wallet.unbound')
    expect(getWalletPreflightMessage({ ...wallet, paymentStatus: 'payment_due' })).toBeUndefined()
    expect(getWalletPreflightMessage({ ...wallet, paymentStatus: 'payment_unconfirmed' })).toBe('settings.wallet.paymentUnconfirmed')
  })

  test('displays two rounded fractional digits without converting balances to floating point', () => {
    expect(formatWalletPoints('0.000001', 'en')).toBe('0.00')
    expect(formatWalletPoints('-0.005', 'en')).toBe('-0.01')
    expect(formatWalletPoints('1.995', 'de')).toBe('2,00')
    expect(formatWalletPoints('99999999999999999.995', 'en')).toBe('100,000,000,000,000,000.00')
  })
})
