import { describe, expect, test } from 'bun:test'
import type { WalletView } from '@craft-agent/shared/billing'
import { formatWalletPoints, isWalletDisabled, shouldGuideToWallet } from '../wallet'

const wallet: WalletView = {
  currency: 'JM_POINT', balance: '0', autoTopup: true, pendingTopup: false,
  jumeng: { name: 'Example', phoneMasked: '138****0000' },
}

describe('wallet presentation', () => {
  test('only blocks known zero without automatic recharge eligibility or debt with recharge off', () => {
    expect(shouldGuideToWallet(wallet)).toBe(false)
    expect(shouldGuideToWallet({ ...wallet, jumeng: null })).toBe(true)
    expect(shouldGuideToWallet({ ...wallet, autoTopup: false })).toBe(true)
    expect(shouldGuideToWallet({ ...wallet, balance: '-0.000001', jumeng: null })).toBe(false)
    expect(shouldGuideToWallet({ ...wallet, balance: '-0.000001' })).toBe(false)
    expect(shouldGuideToWallet({ ...wallet, balance: '-0.000001', autoTopup: false })).toBe(true)
    expect(shouldGuideToWallet({ ...wallet, balance: '0.000001', autoTopup: false, jumeng: null })).toBe(false)
  })

  test('displays two rounded fractional digits without converting balances to floating point', () => {
    expect(formatWalletPoints('0.000001', 'en')).toBe('0.00')
    expect(formatWalletPoints('-0.005', 'en')).toBe('-0.01')
    expect(formatWalletPoints('1.995', 'de')).toBe('2,00')
    expect(formatWalletPoints('99999999999999999.995', 'en')).toBe('100,000,000,000,000,000.00')
  })

  test('hides a disabled wallet but does not conflate service errors with disabling', () => {
    expect(isWalletDisabled({ ok: false, code: 'wallet_unavailable', status: 404 })).toBe(true)
    expect(isWalletDisabled({ ok: false, code: 'wallet_unavailable', status: 503 })).toBe(false)
  })
})
