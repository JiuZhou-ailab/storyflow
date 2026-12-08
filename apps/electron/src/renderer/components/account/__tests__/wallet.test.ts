import { describe, expect, test } from 'bun:test'
import type { WalletView } from '@craft-agent/shared/billing'
import { formatWalletPoints, getWalletPreflightMessage } from '../wallet'

const wallet: WalletView = {
  currency: 'JM_POINT', paymentStatus: 'ready',
  jumeng: { name: 'Example', userId: '415533' },
}

describe('wallet presentation', () => {
  test('free Flash never queries the wallet, even for unbound users', async () => {
    const readWallet = async () => { throw new Error('Free Flash queried the wallet') }
    expect(await getWalletPreflightMessage('deepseek-v4-flash', readWallet)).toBeUndefined()
  })

  test('paid models still guide unbound users without blocking on payment status', async () => {
    const model = 'deepseek-v4-pro'
    expect(await getWalletPreflightMessage(model, async () => wallet)).toBeUndefined()
    expect(await getWalletPreflightMessage(model, async () => ({ ...wallet, jumeng: null }))).toBe('settings.wallet.unbound')
    expect(await getWalletPreflightMessage(model, async () => ({ ...wallet, jumeng: null, jumengBindingStatus: 'lookup_failed' })))
      .toBe('settings.wallet.bindingLookupFailed')
    expect(await getWalletPreflightMessage(model, async () => ({ ...wallet, paymentStatus: 'payment_due' }))).toBeUndefined()
    expect(await getWalletPreflightMessage(model, async () => ({ ...wallet, paymentStatus: 'payment_unconfirmed' }))).toBeUndefined()
  })

  test('displays two rounded fractional digits without converting balances to floating point', () => {
    expect(formatWalletPoints('0.000001', 'en')).toBe('0.00')
    expect(formatWalletPoints('-0.005', 'en')).toBe('-0.01')
    expect(formatWalletPoints('1.995', 'de')).toBe('2,00')
    expect(formatWalletPoints('99999999999999999.995', 'en')).toBe('100,000,000,000,000,000.00')
  })
})
