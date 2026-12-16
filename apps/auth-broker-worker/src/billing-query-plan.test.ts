// input: Production migrations (0001..0010) and exported SQL statements from billing.ts & access-state.ts
// output: Fast CI gate enforcing zero full-table SCANs under both fresh and 500k-row SQLite planner statistics
// pos: Runs on every PR in `bun run test` / `validate:ci` and before managed-auth deploys

import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import {
  WORKER_MIGRATION_FILES,
  buildCoreQueryPlanChecks,
  evaluateQueryPlan,
  loadMigrationStatements,
} from '../../../scripts/backend-perf/query-plan-guard'

const MIGRATIONS_DIR = join(import.meta.dir, '..', 'migrations')

function createMigratedDb(untilFile?: string): Database {
  const db = new Database(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const file of WORKER_MIGRATION_FILES) {
    if (untilFile && file === untilFile) break
    for (const stmt of loadMigrationStatements(MIGRATIONS_DIR, file)) {
      db.exec(stmt)
    }
  }
  return db
}

/**
 * Injects realistic 1,500-user / 500,000-row cardinality statistics into `sqlite_stat1`
 * so the SQLite cost-based query planner exercises the exact index choices of a 500k-row production DB
 * within a fast CI unit test (< 200ms).
 */
function seedStandardFixturePlannerStats(db: Database): void {
  const now = 1_765_350_000_000
  db.exec('BEGIN;')
  db.query("INSERT INTO access_accounts(subject, scopes, updated_at) VALUES ('feishu:perf-user-0001', '[\"model:chat\"]', ?)").run(Math.floor(now / 1000))
  db.query("INSERT INTO access_sessions(sid, subject, authenticated_at, expires_at) VALUES ('sid-perf-0001', 'feishu:perf-user-0001', ?, ?)").run(Math.floor(now / 1000), Math.floor(now / 1000) + 86400)
  db.query("INSERT INTO billing_wallets(subject) VALUES ('feishu:perf-user-0001')").run()
  db.query("INSERT INTO billing_jumeng_bindings(subject, user_id, name) VALUES ('feishu:perf-user-0001', 100001, 'Perf User 1')").run()
  db.query("INSERT INTO billing_usage(id, subject, model, status, upstream_id, created_at, next_attempt_at, charge_user, cost_units) VALUES ('usage-1', 'feishu:perf-user-0001', 'gpt-5.6-sol', 'pending', 'req-1', ?, ?, 1, NULL)").run(now, now)
  db.query("INSERT INTO billing_usage(id, subject, model, status, upstream_id, created_at, next_attempt_at, charge_user, cost_units) VALUES ('usage-2', 'feishu:perf-user-0001', 'gpt-5.6-sol', 'settled', 'req-2', ?, ?, 1, 2000000000)").run(now - 60_000, now - 60_000)
  db.query("INSERT INTO billing_charges(usage_id, subject, receipt_units, due_points, paid_points, status) VALUES ('usage-2', 'feishu:perf-user-0001', 1000000000, 1, 0, 'debt')").run()
  db.query("INSERT INTO billing_payments(request_id, usage_id, subject, user_id, kind, requested_points, status, confirmed_points, provider_balance, trace_id, started_at, finished_at) VALUES ('pay-1', 'usage-2', 'feishu:perf-user-0001', 100001, 'model_usage', 1, 'confirmed', 1, 500, 'trace-1', ?, ?)").run(now - 50_000, now - 49_000)
  db.exec('COMMIT;')

  // Materialize sqlite_stat1 via ANALYZE, then overwrite with 1,500-user / 500k-row cardinalities.
  db.exec('ANALYZE;')
  const statRows: Array<[string, string | null, string]> = [
    ['access_accounts', null, '1500'],
    ['access_accounts', 'sqlite_autoindex_access_accounts_1', '1500 1'],
    ['access_sessions', null, '3000'],
    ['access_sessions', 'sqlite_autoindex_access_sessions_1', '3000 1'],
    ['access_sessions', 'access_sessions_by_subject', '3000 2'],
    ['billing_wallets', null, '1500'],
    ['billing_wallets', 'sqlite_autoindex_billing_wallets_1', '1500 1'],
    ['billing_jumeng_bindings', null, '1500'],
    ['billing_jumeng_bindings', 'sqlite_autoindex_billing_jumeng_bindings_1', '1500 1'],
    ['billing_jumeng_bindings', 'sqlite_autoindex_billing_jumeng_bindings_2', '1500 1'],
    ['billing_usage', null, '500000'],
    ['billing_usage', 'sqlite_autoindex_billing_usage_1', '500000 1'],
    ['billing_usage', 'sqlite_autoindex_billing_usage_2', '500000 1'],
    ['billing_usage', 'billing_due_usage', '120 1'],
    ['billing_usage', 'billing_due_started_usage', '20 1'],
    ['billing_usage', 'billing_due_pending_usage', '100 1 1 1'],
    ['billing_usage', 'billing_wallet_usage_by_time', '499880 334 1 1'],
    ['billing_charges', null, '375000'],
    ['billing_charges', 'sqlite_autoindex_billing_charges_1', '375000 1'],
    ['billing_charges', 'billing_debt_by_subject', '30 1'],
    ['billing_charges', 'billing_pending_charges', '200 2'],
    ['billing_payments', null, '375000'],
    ['billing_payments', 'sqlite_autoindex_billing_payments_1', '375000 1'],
    ['billing_payments', 'sqlite_autoindex_billing_payments_2', '375000 1'],
    ['billing_payments', 'billing_balance_snapshots', '374945 250 250 1'],
    ['billing_payments', 'billing_visible_payments', '374995 250 1'],
    ['billing_payments', 'billing_wallet_payments_by_time', '374995 250 1 1'],
    ['billing_payments', 'billing_sending_payments', '5 1'],
    ['billing_payments', 'billing_one_payment_in_flight', '5 1'],
    ['billing_payments', 'billing_one_unresolved_charge_payment', '55 1'],
    ['billing_payments', 'billing_unknown_payments_by_usage', '50 1'],
    ['billing_payments', 'billing_unresolved_payments_by_user', '55 1 1 1'],
  ]
  db.exec('DELETE FROM sqlite_stat1;')
  const insertStat = db.query('INSERT INTO sqlite_stat1(tbl, idx, stat) VALUES (?, ?, ?)')
  for (const [tbl, idx, stat] of statRows) {
    insertStat.run(tbl, idx, stat)
  }
  // Force SQLite to reload sqlite_stat1 into its active query planner cache.
  db.exec('ANALYZE sqlite_master;')
}

describe('Core SQL EXPLAIN QUERY PLAN CI gate (0 big-table SCAN)', () => {
  const sample = {
    subject: 'feishu:perf-user-0001',
    sid: 'sid-perf-0001',
    userId: 100001,
    usageId: 'usage-1',
    upstreamId: 'req-1',
    requestId: 'pay-1',
    nowMs: 1_765_350_000_000,
  }

  it('asserts 0 big-table SCAN across every core auth and billing SQL statement after migration 0010 (empty stats)', () => {
    const db = createMigratedDb()
    try {
      const checks = buildCoreQueryPlanChecks(sample)
      for (const check of checks) {
        const rows = db.query(`EXPLAIN QUERY PLAN ${check.explainSql ?? check.sql}`).all(...(check.params as [])) as Array<{ detail: string }>
        const report = evaluateQueryPlan(check, rows.map(r => r.detail))
        expect(report.violations, `${check.name} query plan failed:\n${report.details.join('\n')}`).toEqual([])
      }
    } finally {
      db.close()
    }
  })

  it('asserts 0 big-table SCAN across every core auth and billing SQL statement under 1,500-user / 500,000-row planner stats', () => {
    const db = createMigratedDb()
    try {
      seedStandardFixturePlannerStats(db)
      const checks = buildCoreQueryPlanChecks(sample)
      for (const check of checks) {
        const rows = db.query(`EXPLAIN QUERY PLAN ${check.explainSql ?? check.sql}`).all(...(check.params as [])) as Array<{ detail: string }>
        const report = evaluateQueryPlan(check, rows.map(r => r.detail))
        expect(report.violations, `${check.name} (500k stats) query plan failed:\n${report.details.join('\n')}`).toEqual([])
      }
    } finally {
      db.close()
    }
  })

  it('preserves deploy-window index compatibility before migration 0010 applies', () => {
    const db = createMigratedDb('0010_billing_query_indexes.sql')
    try {
      const checks = buildCoreQueryPlanChecks(sample).filter(c =>
        c.name === 'billing.admitReadAccount'
        || c.name === 'billing.pendingUsageSelect'
        || c.name === 'billing.maintainPaymentsActiveSending'
        || c.name === 'billing.maintainPaymentsCandidates'
        || c.name === 'billing.paymentClaim'
        || c.name === 'billing.paymentDispatchClaim'
        || c.name === 'billing.paymentDispatchInspect'
        || c.name === 'billing.paymentReleaseUnissued',
      )
      for (const check of checks) {
        const rows = db.query(`EXPLAIN QUERY PLAN ${check.sql}`).all(...(check.params as [])) as Array<{ detail: string }>
        const details = rows.map(r => r.detail)
        const preCheck = { ...check, mustUseAnyOf: undefined }
        const report = evaluateQueryPlan(preCheck, details)
        expect(report.violations, `${check.name} (pre-0010) query plan failed:\n${details.join('\n')}`).toEqual([])
      }
    } finally {
      db.close()
    }
  })
})
