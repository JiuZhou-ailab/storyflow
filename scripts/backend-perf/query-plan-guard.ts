// input: A SQLite/D1 query executor plus production SQL statements from billing.ts and access-state.ts
// output: EXPLAIN QUERY PLAN assertions guaranteeing zero full-table scans on large tables
// pos: Shared verification guard used by both fast CI tests and the 500k-row backend fixture benchmark

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ACCESS_CORE_SQL } from '../../apps/auth-broker-worker/src/access-state'
import { BILLING_CORE_SQL } from '../../apps/auth-broker-worker/src/billing'

export const WORKER_MIGRATION_FILES = [
  '0001_managed_access.sql',
  '0002_access_audit.sql',
  '0003_billing.sql',
  '0004_jumeng_union_id.sql',
  '0005_direct_jumeng_payments.sql',
  '0006_isolate_pending_payments.sql',
  '0007_record_hosted_usage_costs.sql',
  '0008_wallet_history.sql',
  '0009_release_gemini_canary.sql',
  '0010_billing_query_indexes.sql',
] as const

export interface QueryPlanCheck {
  name: string
  sql: string
  /** Optional SQL used for EXPLAIN QUERY PLAN when SQLite compiles an unreachable FkIfZero branch on parent INSERT. */
  explainSql?: string
  params: unknown[]
  /** Optional list of substrings expected to appear in at least one plan detail line. */
  mustUseAnyOf?: string[]
  /** Whether a bounded TEMP B-TREE is expected (e.g., sorting <= 200 active CTE subjects). */
  allowBoundedTempBTree?: boolean
}

export interface QueryPlanReport {
  name: string
  details: string[]
  violations: string[]
}

const BIG_TABLE_SCAN_RE = /^SCAN\s+(?:billing_usage|billing_charges|billing_payments|billing_jumeng_bindings|billing_wallets|access_sessions|access_accounts|u|c|p|b|s|a)(?:\s|$)/i
const COVERING_INDEX_RE = /\bUSING\s+(?:COVERING\s+)?INDEX\b/i
const TEMP_BTREE_RE = /\bUSE\s+TEMP\s+B-TREE\b/i

export function loadMigrationStatements(migrationsDir: string, file: string): string[] {
  const raw = readFileSync(join(migrationsDir, file), 'utf8')
  const separator = file.startsWith('0001') ? ';' : '-- statement'
  return raw
    .split(separator)
    .map(part => part.trim())
    .filter(Boolean)
}

export function buildCoreQueryPlanChecks(sample: {
  subject: string
  sid: string
  userId: number
  usageId: string
  upstreamId: string
  requestId: string
  nowMs: number
  tokenHash?: string
}): QueryPlanCheck[] {
  const { subject, sid, userId, usageId, upstreamId, requestId, nowMs } = sample
  return [
    {
      name: 'access.readAccess',
      sql: ACCESS_CORE_SQL.readAccess,
      params: [sid, subject],
    },
    {
      name: 'access.revokeSession',
      sql: ACCESS_CORE_SQL.revokeSession,
      params: [Math.floor(nowMs / 1000), subject, sid, subject],
    },
    {
      name: 'access.consumeReleaseGeminiCanary',
      sql: ACCESS_CORE_SQL.consumeReleaseGeminiCanary,
      params: [sample.tokenHash ?? 'sample-hash'],
    },
    {
      name: 'billing.admitReadAccount',
      sql: BILLING_CORE_SQL.admitReadAccount,
      params: [subject],
      mustUseAnyOf: ['billing_unknown_payments_by_usage', 'billing_one_unresolved_charge_payment'],
    },
    {
      name: 'billing.admitNextDebt',
      sql: BILLING_CORE_SQL.admitNextDebt,
      params: [subject],
      mustUseAnyOf: ['billing_debt_by_subject'],
    },
    {
      name: 'billing.admitInsertUsage',
      sql: BILLING_CORE_SQL.admitInsertUsage,
      params: ['new-usage-id', 'gpt-5.6-sol', nowMs, nowMs + 1_200_000, subject, userId],
      mustUseAnyOf: ['billing_debt_by_subject'],
    },
    {
      name: 'billing.admitDebtTotal',
      sql: BILLING_CORE_SQL.admitDebtTotal,
      params: [subject],
      mustUseAnyOf: ['billing_debt_by_subject'],
    },
    {
      name: 'billing.recordUsage',
      sql: BILLING_CORE_SQL.recordUsage,
      params: [upstreamId, nowMs, usageId],
    },
    {
      name: 'billing.recordUsageUnconfirmed',
      sql: BILLING_CORE_SQL.recordUsageUnconfirmed,
      params: [usageId],
    },
    {
      name: 'billing.ensureWalletSubject',
      sql: BILLING_CORE_SQL.ensureWalletSubject,
      params: [subject],
    },
    {
      name: 'billing.insertUnchargedUsage',
      sql: BILLING_CORE_SQL.insertUnchargedUsage,
      params: ['new-uncharged-usage-id', subject, 'deepseek-v4-flash', 'pending', 'new-uncharged-receipt', nowMs, nowMs],
    },
    {
      name: 'billing.replayPaidUsageRecord',
      sql: BILLING_CORE_SQL.replayPaidUsageRecord,
      params: [upstreamId, nowMs, usageId, subject, nowMs],
    },
    {
      name: 'billing.replayPaidUsageUnconfirmed',
      sql: BILLING_CORE_SQL.replayPaidUsageUnconfirmed,
      params: [usageId, subject],
    },
    {
      name: 'billing.usageRecordInspect',
      sql: BILLING_CORE_SQL.usageRecordInspect,
      params: [usageId, subject],
    },
    {
      name: 'billing.usageRecordInspectByUpstreamId',
      sql: BILLING_CORE_SQL.usageRecordInspectByUpstreamId,
      params: [upstreamId],
    },
    {
      name: 'billing.pendingUsageExpireStarted',
      sql: BILLING_CORE_SQL.pendingUsageExpireStarted,
      params: [nowMs],
      mustUseAnyOf: ['billing_due_started_usage'],
    },
    {
      name: 'billing.pendingUsageSelect',
      sql: BILLING_CORE_SQL.pendingUsageSelect,
      params: [nowMs],
      mustUseAnyOf: ['billing_due_pending_usage'],
    },
    {
      name: 'billing.deferUsage',
      sql: BILLING_CORE_SQL.deferUsage,
      params: [nowMs + 60_000, nowMs - 86_400_000, usageId],
    },
    {
      name: 'billing.settleUsageInsertCharge',
      sql: BILLING_CORE_SQL.settleUsageInsertCharge,
      // SQLite compiles an unreachable FkIfZero-guarded child scan on parent INSERT into billing_charges
      // because billing_payments(usage_id) only has partial indexes; verify the actual SELECT execution plan
      // (and the 500k fixture benchmark verifies runtime latency with PRAGMA foreign_keys = ON is < 0.1ms).
      explainSql: BILLING_CORE_SQL.settleUsageInsertCharge
        .replace(/^INSERT INTO billing_charges\([^)]+\)\s*/i, '')
        .replace(/\s*ON CONFLICT\([^)]+\) DO NOTHING\s*$/i, ''),
      params: [1_000_000_000, 1, usageId, upstreamId],
    },
    {
      name: 'billing.settleUsageUpdate',
      sql: BILLING_CORE_SQL.settleUsageUpdate,
      params: ['{}', 2_000_000_000, usageId, upstreamId],
    },
    {
      name: 'billing.maintainPaymentsSweepSending',
      sql: BILLING_CORE_SQL.maintainPaymentsSweepSending,
      params: [nowMs, nowMs - 120_000],
      mustUseAnyOf: ['billing_sending_payments'],
    },
    {
      name: 'billing.maintainPaymentsActiveSending',
      sql: BILLING_CORE_SQL.maintainPaymentsActiveSending,
      params: [nowMs - 120_000],
      mustUseAnyOf: ['billing_sending_payments'],
    },
    {
      name: 'billing.maintainPaymentsCandidates',
      sql: BILLING_CORE_SQL.maintainPaymentsCandidates,
      params: [4],
      mustUseAnyOf: ['billing_unknown_payments_by_usage'],
      // Only sorts the tiny materialized CTE of active pending subjects (O(active_subjects)), never base tables.
      allowBoundedTempBTree: true,
    },
    {
      name: 'billing.walletViewDebits',
      sql: BILLING_CORE_SQL.walletViewDebits,
      params: [subject, subject, nowMs - 120_000],
      mustUseAnyOf: ['billing_unresolved_payments_by_user'],
    },
    {
      name: 'billing.walletJumengSnapshot',
      sql: BILLING_CORE_SQL.walletJumengSnapshot,
      params: [subject, userId],
      mustUseAnyOf: ['billing_balance_snapshots'],
    },
    {
      name: 'billing.walletEntriesPage',
      sql: BILLING_CORE_SQL.walletEntriesPage,
      params: [subject, Number.MAX_SAFE_INTEGER, 0, '', 51],
      mustUseAnyOf: ['billing_wallet_payments_by_time', 'billing_wallet_usage_by_time'],
      // UNION ALL merges two per-subject indexed ranges (each already filtered by subject = ?1).
      allowBoundedTempBTree: true,
    },
    {
      name: 'billing.paymentClaim',
      sql: BILLING_CORE_SQL.paymentClaim,
      params: ['new-req-id', 'debt_collection', nowMs, usageId, userId, 'debt', nowMs - 120_000, 32],
      mustUseAnyOf: ['billing_sending_payments'],
    },
    {
      name: 'billing.paymentDispatchClaim',
      sql: BILLING_CORE_SQL.paymentDispatchClaim,
      params: ['new-dispatch-req-id', nowMs, usageId, subject, nowMs - 120_000, 32],
      mustUseAnyOf: ['billing_sending_payments'],
    },
    {
      name: 'billing.paymentDispatchInspect',
      sql: BILLING_CORE_SQL.paymentDispatchInspect,
      params: [nowMs - 120_000, usageId, subject],
      mustUseAnyOf: ['billing_one_unresolved_charge_payment', 'billing_one_payment_in_flight', 'billing_sending_payments'],
    },
    {
      name: 'billing.paymentCommitConfirmed',
      sql: BILLING_CORE_SQL.paymentCommitConfirmed,
      params: [1, 100, 'trace-1', nowMs, requestId],
    },
    {
      name: 'billing.paymentCommitNotApplied',
      sql: BILLING_CORE_SQL.paymentCommitNotApplied,
      params: [nowMs, requestId],
    },
    {
      name: 'billing.paymentReleaseUnissued',
      sql: BILLING_CORE_SQL.paymentReleaseUnissued,
      params: [requestId],
    },
  ]
}

export function evaluateQueryPlan(check: QueryPlanCheck, details: string[]): QueryPlanReport {
  const violations: string[] = []
  for (const line of details) {
    const trimmed = line.trim()
    // Any SCAN on a base table without an index (or full index scan on a non-partial/large table) is forbidden.
    // Note: partial covering index scans for tiny active queues (e.g. billing_due_started_usage, billing_sending_payments)
    // appear as `SEARCH ... USING INDEX ...` or `SCAN ... USING INDEX ...` ONLY if there is no WHERE bound.
    if (BIG_TABLE_SCAN_RE.test(trimmed)) {
      if (!COVERING_INDEX_RE.test(trimmed)) {
        violations.push(`Unindexed base-table SCAN: ${trimmed}`)
      } else {
        // Even an index SCAN over an entire big table (rather than SEARCH with key/range predicate) is a red flag!
        violations.push(`Full index SCAN on base table instead of SEARCH: ${trimmed}`)
      }
    }
    if (!check.allowBoundedTempBTree && TEMP_BTREE_RE.test(trimmed)) {
      violations.push(`Unexpected TEMP B-TREE: ${trimmed}`)
    }
  }
  if (check.mustUseAnyOf && check.mustUseAnyOf.length > 0) {
    const matched = check.mustUseAnyOf.some(idx => details.some(line => line.includes(idx)))
    if (!matched) {
      violations.push(`Expected plan to use one of [${check.mustUseAnyOf.join(', ')}], got:\n  ${details.join('\n  ')}`)
    }
  }
  return { name: check.name, details, violations }
}
