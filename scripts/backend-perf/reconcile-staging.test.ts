import { describe, expect, it } from 'bun:test'
import { evaluateConservation, type D1ReconciliationSnapshot } from './reconcile-staging'
import type { StagingLedgerSummary } from '../../apps/staging-mock-upstream/src/mock-core'

describe('Scenario D conservation reconciliation', () => {
  const baseMock: StagingLedgerSummary = {
    totalModelRequests: 100,
    paidModelRequests: 60,
    freeModelRequests: 40,
    totalCostUnits: 220_000_000_000,
    paidCostUnits: 180_000_000_000,
    freeCostUnits: 40_000_000_000,
    expectedDuePoints: 90,
    receiptsIssued: 100,
    receiptsFetched: 100,
    jumengBalanceCalls: 60,
    jumengDeductCalls: 60,
    jumengConfirmedPoints: 88,
    jumengDroppedConfirmedPoints: 2,
    jumengInsufficientCalls: 0,
    duplicateDebitAttempts: 0,
    duplicateDebitRequestIds: [],
    seededUsers: 1500,
    faultConfig: {
      newapiLatencyMode: 'instant',
      newapiFixedDelayMs: 0,
      newapiErrorRate: 0,
      newapiErrorStatus: 502,
      receiptDelayMs: 0,
      jumengDelayMs: 0,
      jumengErrorRate: 0,
      jumengErrorStatus: 503,
      jumengDropDeductRemaining: 0,
    },
  }

  const baseD1: D1ReconciliationSnapshot = {
    totalUsageRows: 100,
    paidUsageRows: 60,
    freeUsageRows: 40,
    settledUsageRows: 100,
    pendingUsageRows: 0,
    startedUsageRows: 0,
    unconfirmedUsageRows: 0,
    settledCostUnits: 220_000_000_000,
    settledPaidCostUnits: 180_000_000_000,
    settledFreeCostUnits: 40_000_000_000,
    chargesCount: 60,
    chargesTotalDuePoints: 90,
    chargesTotalPaidPoints: 88,
    chargesPendingRemainingPoints: 2,
    chargesDebtRemainingPoints: 0,
    paymentsConfirmedPoints: 88,
    paymentsUnknownRequestedPoints: 2,
    paymentsSendingCount: 0,
    paymentsUnknownCount: 1,
  }

  it('passes when cost, charge points, confirmed debits, unknown isolation, and zero replay all conserve', () => {
    const report = evaluateConservation(baseMock, baseD1, 1000)
    expect(report.passed).toBe(true)
    expect(report.checks.every(c => c.passed)).toBe(true)
  })

  it('fails immediately if a duplicate debit replay or dropped usage record occurs', () => {
    const badReplay = evaluateConservation({ ...baseMock, duplicateDebitAttempts: 1, duplicateDebitRequestIds: ['dup-1'] }, baseD1, 1000)
    expect(badReplay.passed).toBe(false)
    expect(badReplay.checks.find(c => c.name === 'zero_duplicate_jumeng_debits')?.passed).toBe(false)

    const droppedUsage = evaluateConservation(baseMock, { ...baseD1, totalUsageRows: 99 }, 1000)
    expect(droppedUsage.passed).toBe(false)
    expect(droppedUsage.checks.find(c => c.name === 'zero_dropped_usage_records')?.passed).toBe(false)
  })
})
