// input: Mock upstream ledger summary plus Staging D1 aggregate query results
// output: Scenario D conservation and integrity reconciliation report (exact cost, charge, debit, and non-replay invariants)
// pos: Shared verifier for both local Miniflare staging and remote Cloudflare Staging D1 (storyflow-access-staging)

import type { StagingLedgerSummary } from '../../apps/staging-mock-upstream/src/mock-core'

export interface D1ReconciliationSnapshot {
  totalUsageRows: number
  paidUsageRows: number
  freeUsageRows: number
  settledUsageRows: number
  pendingUsageRows: number
  startedUsageRows: number
  unconfirmedUsageRows: number
  settledCostUnits: number
  settledPaidCostUnits: number
  settledFreeCostUnits: number
  chargesCount: number
  chargesTotalDuePoints: number
  chargesTotalPaidPoints: number
  chargesPendingRemainingPoints: number
  chargesDebtRemainingPoints: number
  paymentsConfirmedPoints: number
  paymentsUnknownRequestedPoints: number
  paymentsSendingCount: number
  paymentsUnknownCount: number
}

export interface ReconciliationCheck {
  name: string
  passed: boolean
  expected: string | number
  actual: string | number
  note?: string
}

export interface ReconciliationReport {
  passed: boolean
  sinceMs: number
  mock: StagingLedgerSummary
  d1: D1ReconciliationSnapshot
  checks: ReconciliationCheck[]
}

export type D1SqlRunner = (sql: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>

const STAGING_DB_NAME = 'storyflow-access-staging'

/**
 * Queries Cloudflare D1 REST API while strictly refusing any database whose name is not `storyflow-access-staging`.
 */
export async function createRemoteStagingD1Runner(options: {
  accountId: string
  apiToken: string
  databaseId: string
}): Promise<D1SqlRunner> {
  const { accountId, apiToken, databaseId } = options
  if (!/^[a-f0-9]{32}$/i.test(accountId)) throw new Error('Invalid CLOUDFLARE_ACCOUNT_ID')
  if (!/^[a-f0-9-]{36}$/i.test(databaseId)) throw new Error('Invalid STAGING_D1_ID UUID')

  // Hard safety guard: verify remote D1 metadata name === storyflow-access-staging before issuing ANY query.
  const metaRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}`, {
    headers: { Authorization: `Bearer ${apiToken}` },
    signal: AbortSignal.timeout(15_000),
  })
  const metaJson = await metaRes.json() as { success?: boolean; result?: { name?: string } }
  if (!metaRes.ok || !metaJson.success || metaJson.result?.name !== STAGING_DB_NAME) {
    throw new Error(
      `Refusing to query D1 ${databaseId}: expected database name '${STAGING_DB_NAME}', got '${metaJson.result?.name ?? 'unknown'}'`,
    )
  }

  return async (sql: string, params: unknown[] = []) => {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(30_000),
    })
    const payload = await res.json() as {
      success?: boolean
      result?: Array<{ success?: boolean; results?: Array<Record<string, unknown>> }>
      errors?: Array<{ message?: string }>
    }
    if (!res.ok || !payload.success || !payload.result?.[0]?.success) {
      throw new Error(`Staging D1 query failed (${res.status}): ${JSON.stringify(payload.errors ?? payload)}`)
    }
    return payload.result[0].results ?? []
  }
}

export async function queryD1ReconciliationSnapshot(runSql: D1SqlRunner, sinceMs: number): Promise<D1ReconciliationSnapshot> {
  const [usageRow] = await runSql(
    `SELECT
      COUNT(*) AS total_usage_rows,
      COALESCE(SUM(CASE WHEN charge_user = 1 THEN 1 ELSE 0 END), 0) AS paid_usage_rows,
      COALESCE(SUM(CASE WHEN charge_user = 0 THEN 1 ELSE 0 END), 0) AS free_usage_rows,
      COALESCE(SUM(CASE WHEN status = 'settled' THEN 1 ELSE 0 END), 0) AS settled_usage_rows,
      COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_usage_rows,
      COALESCE(SUM(CASE WHEN status = 'started' THEN 1 ELSE 0 END), 0) AS started_usage_rows,
      COALESCE(SUM(CASE WHEN status = 'unconfirmed' THEN 1 ELSE 0 END), 0) AS unconfirmed_usage_rows,
      COALESCE(SUM(CASE WHEN status = 'settled' THEN COALESCE(cost_units, 0) ELSE 0 END), 0) AS settled_cost_units,
      COALESCE(SUM(CASE WHEN status = 'settled' AND charge_user = 1 THEN COALESCE(cost_units, 0) ELSE 0 END), 0) AS settled_paid_cost_units,
      COALESCE(SUM(CASE WHEN status = 'settled' AND charge_user = 0 THEN COALESCE(cost_units, 0) ELSE 0 END), 0) AS settled_free_cost_units
    FROM billing_usage
    WHERE created_at >= ?`,
    [sinceMs],
  )

  const [chargeRow] = await runSql(
    `SELECT
      COUNT(*) AS charges_count,
      COALESCE(SUM(c.due_points), 0) AS total_due_points,
      COALESCE(SUM(c.paid_points), 0) AS total_paid_points,
      COALESCE(SUM(CASE WHEN c.status = 'pending' THEN c.due_points - c.paid_points ELSE 0 END), 0) AS pending_remaining_points,
      COALESCE(SUM(CASE WHEN c.status = 'debt' THEN c.due_points - c.paid_points ELSE 0 END), 0) AS debt_remaining_points
    FROM billing_charges c
    JOIN billing_usage u ON u.id = c.usage_id
    WHERE u.created_at >= ?`,
    [sinceMs],
  )

  const [paymentRow] = await runSql(
    `SELECT
      COALESCE(SUM(CASE WHEN p.status = 'confirmed' THEN COALESCE(p.confirmed_points, 0) ELSE 0 END), 0) AS confirmed_points,
      COALESCE(SUM(CASE WHEN p.status = 'unknown' THEN p.requested_points ELSE 0 END), 0) AS unknown_requested_points,
      COALESCE(SUM(CASE WHEN p.status = 'sending' THEN 1 ELSE 0 END), 0) AS sending_count,
      COALESCE(SUM(CASE WHEN p.status = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_count
    FROM billing_payments p
    JOIN billing_usage u ON u.id = p.usage_id
    WHERE u.created_at >= ?`,
    [sinceMs],
  )

  const num = (row: Record<string, unknown> | undefined, key: string) => Number(row?.[key] ?? 0)
  return {
    totalUsageRows: num(usageRow, 'total_usage_rows'),
    paidUsageRows: num(usageRow, 'paid_usage_rows'),
    freeUsageRows: num(usageRow, 'free_usage_rows'),
    settledUsageRows: num(usageRow, 'settled_usage_rows'),
    pendingUsageRows: num(usageRow, 'pending_usage_rows'),
    startedUsageRows: num(usageRow, 'started_usage_rows'),
    unconfirmedUsageRows: num(usageRow, 'unconfirmed_usage_rows'),
    settledCostUnits: num(usageRow, 'settled_cost_units'),
    settledPaidCostUnits: num(usageRow, 'settled_paid_cost_units'),
    settledFreeCostUnits: num(usageRow, 'settled_free_cost_units'),
    chargesCount: num(chargeRow, 'charges_count'),
    chargesTotalDuePoints: num(chargeRow, 'total_due_points'),
    chargesTotalPaidPoints: num(chargeRow, 'total_paid_points'),
    chargesPendingRemainingPoints: num(chargeRow, 'pending_remaining_points'),
    chargesDebtRemainingPoints: num(chargeRow, 'debt_remaining_points'),
    paymentsConfirmedPoints: num(paymentRow, 'confirmed_points'),
    paymentsUnknownRequestedPoints: num(paymentRow, 'unknown_requested_points'),
    paymentsSendingCount: num(paymentRow, 'sending_count'),
    paymentsUnknownCount: num(paymentRow, 'unknown_count'),
  }
}

export function evaluateConservation(
  mock: StagingLedgerSummary,
  d1: D1ReconciliationSnapshot,
  sinceMs: number,
  options: { requireFullDrain?: boolean } = {},
): ReconciliationReport {
  const requireFullDrain = options.requireFullDrain ?? true
  const checks: ReconciliationCheck[] = []

  // 1. Zero duplicate non-idempotent Jumeng debit replays (absolute financial invariant)
  checks.push({
    name: 'zero_duplicate_jumeng_debits',
    passed: mock.duplicateDebitAttempts === 0,
    expected: 0,
    actual: mock.duplicateDebitAttempts,
    note: mock.duplicateDebitAttempts > 0 ? `Replayed requestIds: ${mock.duplicateDebitRequestIds.slice(0, 5).join(', ')}` : undefined,
  })

  // 2. Zero dropped usage registration (#306 check: every upstream model request must exist in billing_usage)
  checks.push({
    name: 'zero_dropped_usage_records',
    passed: d1.totalUsageRows === mock.totalModelRequests && d1.unconfirmedUsageRows === 0,
    expected: mock.totalModelRequests,
    actual: d1.totalUsageRows,
    note: d1.unconfirmedUsageRows > 0 ? `unconfirmed=${d1.unconfirmedUsageRows}` : undefined,
  })

  // 3. Exact cost conservation between Mock NewAPI and D1 settled billing_usage
  const costMatches = requireFullDrain
    ? d1.settledCostUnits === mock.totalCostUnits && d1.pendingUsageRows === 0 && d1.startedUsageRows === 0
    : d1.settledCostUnits <= mock.totalCostUnits
  checks.push({
    name: 'newapi_to_d1_cost_conservation',
    passed: costMatches,
    expected: mock.totalCostUnits,
    actual: d1.settledCostUnits,
    note: `pending_usage=${d1.pendingUsageRows}, started_usage=${d1.startedUsageRows}`,
  })

  // 4. Charge points conservation: total due == paid + pending_remaining + debt_remaining
  const chargeSum = d1.chargesTotalPaidPoints + d1.chargesPendingRemainingPoints + d1.chargesDebtRemainingPoints
  const dueMatchesMock = requireFullDrain ? d1.chargesTotalDuePoints === mock.expectedDuePoints : d1.chargesTotalDuePoints <= mock.expectedDuePoints
  checks.push({
    name: 'charge_points_conservation',
    passed: d1.chargesTotalDuePoints === chargeSum && dueMatchesMock,
    expected: mock.expectedDuePoints,
    actual: chargeSum,
    note: `d1_due=${d1.chargesTotalDuePoints}, paid=${d1.chargesTotalPaidPoints}, pending=${d1.chargesPendingRemainingPoints}, debt=${d1.chargesDebtRemainingPoints}`,
  })

  // 5. Jumeng confirmed debits match D1 confirmed payments exactly, and any dropped-after-commit debits match unknown isolation
  const jumengConfirmedMatches = d1.paymentsConfirmedPoints === mock.jumengConfirmedPoints
    && d1.chargesTotalPaidPoints === d1.paymentsConfirmedPoints
  checks.push({
    name: 'jumeng_confirmed_debit_conservation',
    passed: jumengConfirmedMatches,
    expected: mock.jumengConfirmedPoints,
    actual: d1.paymentsConfirmedPoints,
    note: `d1_charges_paid=${d1.chargesTotalPaidPoints}, dropped_after_commit=${mock.jumengDroppedConfirmedPoints}, d1_unknown_count=${d1.paymentsUnknownCount}`,
  })

  if (mock.jumengDroppedConfirmedPoints > 0 || d1.paymentsUnknownCount > 0) {
    checks.push({
      name: 'unknown_payment_isolation_match',
      passed: d1.paymentsUnknownRequestedPoints >= mock.jumengDroppedConfirmedPoints,
      expected: mock.jumengDroppedConfirmedPoints,
      actual: d1.paymentsUnknownRequestedPoints,
      note: `unknown_rows=${d1.paymentsUnknownCount}, sending_rows=${d1.paymentsSendingCount}`,
    })
  }

  return {
    passed: checks.every(c => c.passed),
    sinceMs,
    mock,
    d1,
    checks,
  }
}
