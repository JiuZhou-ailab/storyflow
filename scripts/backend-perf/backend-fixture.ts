// input: Seed, user count, usage row count, and optional output path for the standard backend SQLite fixture
// output: Populated 1,500-user / 500,000-row SQLite DB, real EXPLAIN QUERY PLAN verification, and P50/P95/P99 microbenchmark report
// pos: Local backend standard fixture generator and benchmark (#321 / #319 Section 2.2 Layer 1)

import { Database } from 'bun:sqlite'
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  WORKER_MIGRATION_FILES,
  buildCoreQueryPlanChecks,
  evaluateQueryPlan,
  loadMigrationStatements,
} from './query-plan-guard'

export interface StandardFixtureOptions {
  outPath: string
  users: number
  usageRows: number
  pendingCharges: number
  unknownPayments: number
  debtCharges: number
  duePendingUsage: number
  dueStartedUsage: number
  paidRatio: number
  seed: number
  benchmarkIterations: number
}

export interface BenchmarkMetric {
  name: string
  iterations: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  planDetails: string[]
  planViolations: string[]
}

export interface StandardFixtureReport {
  config: StandardFixtureOptions
  seedDurationMs: number
  analyzeDurationMs: number
  dbSizeBytes: number
  dbSizeMb: number
  bytesPerUsageRow: number
  rowCounts: Record<string, number>
  allPlansPassed: boolean
  benchmarks: BenchmarkMetric[]
}

const MIGRATIONS_DIR = resolve(import.meta.dir, '../../apps/auth-broker-worker/migrations')

/** Deterministic mulberry32 PRNG for reproducible Zipf/heavy-tail user & cost distributions. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Builds a Zipf-like CDF over `users` users matching heavy-tail Agent invocation patterns. */
function buildZipfSampler(users: number, exponent = 1.05): (u: number) => number {
  const cdf = new Float64Array(users)
  let total = 0
  for (let i = 0; i < users; i++) {
    total += 1 / Math.pow(i + 1, exponent)
    cdf[i] = total
  }
  for (let i = 0; i < users; i++) cdf[i] = cdf[i]! / total
  return (u: number) => {
    let lo = 0
    let hi = users - 1
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (cdf[mid]! < u) lo = mid + 1
      else hi = mid
    }
    return lo
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return Number(sorted[idx]!.toFixed(3))
}

function userSubject(index: number): string {
  return `feishu:perf-user-${String(index + 1).padStart(4, '0')}`
}

function userIdFor(index: number): number {
  return 100_001 + index
}

function sessionSid(index: number): string {
  return `sid-perf-${String(index + 1).padStart(4, '0')}`
}

export function buildAndBenchmarkStandardFixture(options: StandardFixtureOptions): StandardFixtureReport {
  mkdirSync(dirname(options.outPath), { recursive: true })
  rmSync(options.outPath, { force: true })
  rmSync(`${options.outPath}-wal`, { force: true })
  rmSync(`${options.outPath}-shm`, { force: true })

  const db = new Database(options.outPath)
  try {
    // Speed up bulk fixture loading; foreign_keys stays ON to guarantee schema integrity!
    db.exec('PRAGMA foreign_keys = ON;')
    db.exec('PRAGMA synchronous = OFF;')
    db.exec('PRAGMA journal_mode = MEMORY;')
    db.exec('PRAGMA temp_store = MEMORY;')
    db.exec('PRAGMA cache_size = -131072;')

    for (const file of WORKER_MIGRATION_FILES) {
      for (const stmt of loadMigrationStatements(MIGRATIONS_DIR, file)) {
        db.exec(stmt)
      }
    }

    const seedStart = performance.now()
    const rng = mulberry32(options.seed)
    const sampleUser = buildZipfSampler(options.users)
    const nowMs = 1_765_350_000_000
    const nowSec = Math.floor(nowMs / 1000)
    const expiresSec = nowSec + 90 * 24 * 60 * 60
    const defaultScopes = JSON.stringify(['model:chat', 'model:video', 'catalog:read', 'web:search', 'web:scrape', 'skills:read', 'skills:publish'])

    const insertAccount = db.query('INSERT INTO access_accounts(subject, scopes, updated_at) VALUES (?, ?, ?)')
    const insertSession = db.query('INSERT INTO access_sessions(sid, subject, authenticated_at, expires_at) VALUES (?, ?, ?, ?)')
    const insertWallet = db.query('INSERT INTO billing_wallets(subject) VALUES (?)')
    const insertBinding = db.query('INSERT INTO billing_jumeng_bindings(subject, user_id, name) VALUES (?, ?, ?)')
    const insertUsage = db.query(`INSERT INTO billing_usage(id, subject, model, status, upstream_id, created_at, next_attempt_at, receipt, charge_user, cost_units)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const insertCharge = db.query(`INSERT INTO billing_charges(usage_id, subject, receipt_units, due_points, paid_points, status)
      VALUES (?, ?, ?, ?, ?, ?)`)
    const insertPayment = db.query(`INSERT INTO billing_payments(request_id, usage_id, subject, user_id, kind, requested_points, status, confirmed_points, provider_balance, trace_id, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)

    db.exec('BEGIN;')
    for (let i = 0; i < options.users; i++) {
      const sub = userSubject(i)
      const uid = userIdFor(i)
      insertAccount.run(sub, defaultScopes, nowSec)
      insertSession.run(sessionSid(i), sub, nowSec, expiresSec)
      insertWallet.run(sub)
      insertBinding.run(sub, uid, `Perf User ${i + 1}`)
    }

    const paidModels = ['gpt-5.6-sol', 'gemini-3.8-flash', 'claude-sonnet-5'] as const
    const freeModel = 'deepseek-v4-flash'
    const windowMs = 30 * 24 * 60 * 60 * 1000

    // Reserve tail indices for exact edge-case cohorts:
    // - dueStartedUsage: status='started'
    // - duePendingUsage: status='pending'
    // - pendingCharges: settled usage with pending charge (no payment yet)
    // - unknownPayments: settled usage with pending charge + 1 unknown payment
    // - debtCharges: settled usage with debt charge (partially paid)
    const reservedCount = options.dueStartedUsage + options.duePendingUsage + options.pendingCharges + options.unknownPayments + options.debtCharges
    const historicalCount = Math.max(0, options.usageRows - reservedCount)

    // Pre-build a realistic ~290-byte receipt template to avoid per-row JSON overhead while matching prod DB footprint.
    const makeReceipt = (reqId: string, model: string, cost: string) =>
      `{"success":true,"data":{"request_id":"${reqId}","model":"${model}","prompt_tokens":1840,"completion_tokens":420,"formatted_cost":"💎${cost}","cost_currency":"JM_POINT","channel_id":12,"use_time":4}}`

    for (let i = 0; i < historicalCount; i++) {
      const uIdx = sampleUser(rng())
      const sub = userSubject(uIdx)
      const uid = userIdFor(uIdx)
      const isPaid = rng() < options.paidRatio
      const model = isPaid ? paidModels[i % paidModels.length]! : freeModel
      const ts = nowMs - Math.floor(((historicalCount - i) / Math.max(1, historicalCount)) * windowMs)
      const usageId = `u-${i}`
      const reqId = `req-${i}`
      const costPoints = isPaid ? 1 + (i % 5) : 1
      const costUnits = costPoints * 1_000_000_000
      const receipt = makeReceipt(reqId, model, String(costPoints))

      insertUsage.run(usageId, sub, model, 'settled', reqId, ts, ts, receipt, isPaid ? 1 : 0, costUnits)
      if (isPaid) {
        const halfUnits = Math.floor((costUnits + 1) / 2)
        const duePoints = Math.ceil(halfUnits / 1_000_000_000)
        insertCharge.run(usageId, sub, halfUnits, duePoints, duePoints, 'settled')
        insertPayment.run(
          `pay-${i}`,
          usageId,
          sub,
          uid,
          'model_usage',
          duePoints,
          'confirmed',
          duePoints,
          5000 - (i % 4000),
          `trace-${i}`,
          ts + 5000,
          ts + 5200,
        )
      }
    }

    let seq = historicalCount
    // 1) Pending charges awaiting maintainPayments (spread across distinct active users)
    for (let i = 0; i < options.pendingCharges; i++, seq++) {
      const uIdx = i % options.users
      const sub = userSubject(uIdx)
      const usageId = `u-pending-charge-${i}`
      const reqId = `req-pending-charge-${i}`
      const ts = nowMs - 60_000 + i
      insertUsage.run(usageId, sub, 'gpt-5.6-sol', 'settled', reqId, ts, ts, makeReceipt(reqId, 'gpt-5.6-sol', '4'), 1, 4_000_000_000)
      insertCharge.run(usageId, sub, 2_000_000_000, 2, 0, 'pending')
    }

    // 2) Unknown payments (isolated charges)
    for (let i = 0; i < options.unknownPayments; i++, seq++) {
      const uIdx = (options.pendingCharges + i) % options.users
      const sub = userSubject(uIdx)
      const uid = userIdFor(uIdx)
      const usageId = `u-unknown-${i}`
      const reqId = `req-unknown-${i}`
      const ts = nowMs - 180_000 + i
      insertUsage.run(usageId, sub, 'gpt-5.6-sol', 'settled', reqId, ts, ts, makeReceipt(reqId, 'gpt-5.6-sol', '4'), 1, 4_000_000_000)
      insertCharge.run(usageId, sub, 2_000_000_000, 2, 0, 'pending')
      insertPayment.run(`pay-unknown-${i}`, usageId, sub, uid, 'model_usage', 2, 'unknown', null, null, null, ts + 1000, ts + 121_000)
    }

    // 3) Debt charges (partially paid)
    for (let i = 0; i < options.debtCharges; i++, seq++) {
      const uIdx = i % Math.min(options.users, Math.max(1, options.debtCharges))
      const sub = userSubject(uIdx)
      const uid = userIdFor(uIdx)
      const usageId = `u-debt-${i}`
      const reqId = `req-debt-${i}`
      const ts = nowMs - 120_000 + i
      insertUsage.run(usageId, sub, 'gpt-5.6-sol', 'settled', reqId, ts, ts, makeReceipt(reqId, 'gpt-5.6-sol', '6'), 1, 6_000_000_000)
      insertCharge.run(usageId, sub, 3_000_000_000, 3, 1, 'debt')
      insertPayment.run(`pay-debt-${i}`, usageId, sub, uid, 'model_usage', 3, 'confirmed', 1, 0, `trace-debt-${i}`, ts + 1000, ts + 1100)
    }

    // 4) Due pending usages awaiting NewAPI receipt polling
    for (let i = 0; i < options.duePendingUsage; i++, seq++) {
      const uIdx = i % options.users
      const sub = userSubject(uIdx)
      const usageId = `u-due-pending-${i}`
      const reqId = `req-due-pending-${i}`
      insertUsage.run(usageId, sub, 'gpt-5.6-sol', 'pending', reqId, nowMs - 30_000, nowMs - 1_000, null, 1, null)
    }

    // 5) Due started usages awaiting late-header expiration
    for (let i = 0; i < options.dueStartedUsage; i++, seq++) {
      const uIdx = i % options.users
      const sub = userSubject(uIdx)
      const usageId = `u-due-started-${i}`
      insertUsage.run(usageId, sub, 'gpt-5.6-sol', 'started', null, nowMs - 1_500_000, nowMs - 1_000, null, 1, null)
    }

    db.exec('COMMIT;')
    const seedDurationMs = Math.round(performance.now() - seedStart)

    const analyzeStart = performance.now()
    db.exec('ANALYZE;')
    const analyzeDurationMs = Math.round(performance.now() - analyzeStart)

    // Verify EXPLAIN QUERY PLAN and microbenchmark every core SQL statement on the real seeded DB.
    // Pick user 0 (heaviest Zipf user + has a debt row) so every query hits realistic hot-user cardinality!
    const checks = buildCoreQueryPlanChecks({
      subject: userSubject(0),
      sid: sessionSid(0),
      userId: userIdFor(0),
      usageId: options.duePendingUsage > 0 ? 'u-due-pending-0' : 'u-0',
      upstreamId: options.duePendingUsage > 0 ? 'req-due-pending-0' : 'req-0',
      requestId: 'pay-0',
      nowMs,
    })

    const benchmarks: BenchmarkMetric[] = []
    let allPlansPassed = true

    for (const check of checks) {
      const planRows = db.query(`EXPLAIN QUERY PLAN ${check.explainSql ?? check.sql}`).all(...(check.params as [])) as Array<{ detail: string }>
      const details = planRows.map(r => r.detail)
      const planReport = evaluateQueryPlan(check, details)
      if (planReport.violations.length > 0) allPlansPassed = false

      // Benchmark read-only SELECTs directly; wrap mutating statements in ROLLBACK transactions to measure real write-plan cost without mutating fixture!
      const isReadOnly = /^\s*(?:SELECT|WITH)\b/i.test(check.sql)
      const stmt = db.query(check.sql)
      const timings: number[] = []
      const iterations = options.benchmarkIterations
      // Warmup
      if (isReadOnly) {
        stmt.all(...(check.params as []))
      } else {
        db.exec('BEGIN;')
        stmt.run(...(check.params as []))
        db.exec('ROLLBACK;')
      }
      for (let iter = 0; iter < iterations; iter++) {
        const t0 = performance.now()
        if (isReadOnly) {
          stmt.all(...(check.params as []))
        } else {
          db.exec('BEGIN;')
          stmt.run(...(check.params as []))
          db.exec('ROLLBACK;')
        }
        timings.push(performance.now() - t0)
      }
      timings.sort((a, b) => a - b)
      benchmarks.push({
        name: check.name,
        iterations,
        p50Ms: percentile(timings, 0.50),
        p95Ms: percentile(timings, 0.95),
        p99Ms: percentile(timings, 0.99),
        maxMs: percentile(timings, 1.0),
        planDetails: details,
        planViolations: planReport.violations,
      })
    }

    const rowCounts: Record<string, number> = {}
    for (const table of ['access_accounts', 'access_sessions', 'billing_wallets', 'billing_jumeng_bindings', 'billing_usage', 'billing_charges', 'billing_payments']) {
      rowCounts[table] = (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
    }

    db.close()
    const dbSizeBytes = statSync(options.outPath).size
    const dbSizeMb = Number((dbSizeBytes / (1024 * 1024)).toFixed(2))
    const bytesPerUsageRow = Math.round(dbSizeBytes / Math.max(1, rowCounts.billing_usage ?? 1))

    return {
      config: options,
      seedDurationMs,
      analyzeDurationMs,
      dbSizeBytes,
      dbSizeMb,
      bytesPerUsageRow,
      rowCounts,
      allPlansPassed,
      benchmarks,
    }
  } catch (error) {
    db.close()
    throw error
  }
}

export function formatFixtureReportMarkdown(report: StandardFixtureReport): string {
  const lines = [
    '# Backend Standard Fixture & EXPLAIN QUERY PLAN Report',
    '',
    `- Users: **${report.config.users.toLocaleString()}** | Usage rows: **${report.rowCounts.billing_usage?.toLocaleString()}** | Charges: **${report.rowCounts.billing_charges?.toLocaleString()}** | Payments: **${report.rowCounts.billing_payments?.toLocaleString()}**`,
    `- Edge cohorts: pending charges=${report.config.pendingCharges}, unknown payments=${report.config.unknownPayments}, debt charges=${report.config.debtCharges}, due pending usage=${report.config.duePendingUsage}, due started usage=${report.config.dueStartedUsage}`,
    `- Seed time: **${report.seedDurationMs} ms** | ANALYZE: **${report.analyzeDurationMs} ms** | DB size: **${report.dbSizeMb} MB** (${(report.bytesPerUsageRow / 1024).toFixed(2)} KB/call)`,
    `- All EXPLAIN QUERY PLAN guards passed (0 big-table SCAN): **${report.allPlansPassed ? 'PASS' : 'FAIL'}**`,
    '',
    '| Query | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | Plan Status |',
    '| --- | ---: | ---: | ---: | ---: | --- |',
  ]
  for (const b of report.benchmarks) {
    const status = b.planViolations.length === 0 ? 'PASS' : `FAIL (${b.planViolations.join('; ')})`
    lines.push(`| \`${b.name}\` | ${b.p50Ms} | ${b.p95Ms} | ${b.p99Ms} | ${b.maxMs} | ${status} |`)
  }
  return `${lines.join('\n')}\n`
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: '' },
      'report-json': { type: 'string', default: '' },
      'report-md': { type: 'string', default: '' },
      users: { type: 'string', default: '1500' },
      'usage-rows': { type: 'string', default: '500000' },
      'pending-charges': { type: 'string', default: '200' },
      'unknown-payments': { type: 'string', default: '50' },
      'debt-charges': { type: 'string', default: '30' },
      'due-pending-usage': { type: 'string', default: '100' },
      'due-started-usage': { type: 'string', default: '20' },
      'paid-ratio': { type: 'string', default: '0.75' },
      seed: { type: 'string', default: '3212026' },
      iterations: { type: 'string', default: '100' },
      'keep-db': { type: 'boolean', default: false },
    },
    strict: true,
  })

  const defaultDir = join(
    Bun.spawnSync(['git', 'rev-parse', '--git-dir']).stdout.toString().trim() || '.tmp',
    'tmp',
    'backend-perf',
  )
  const outPath = values.out || join(defaultDir, 'standard-fixture.sqlite')
  const report = buildAndBenchmarkStandardFixture({
    outPath,
    users: Number(values.users),
    usageRows: Number(values['usage-rows']),
    pendingCharges: Number(values['pending-charges']),
    unknownPayments: Number(values['unknown-payments']),
    debtCharges: Number(values['debt-charges']),
    duePendingUsage: Number(values['due-pending-usage']),
    dueStartedUsage: Number(values['due-started-usage']),
    paidRatio: Number(values['paid-ratio']),
    seed: Number(values.seed),
    benchmarkIterations: Number(values.iterations),
  })

  const markdown = formatFixtureReportMarkdown(report)
  console.log(markdown)
  if (values['report-json']) {
    mkdirSync(dirname(values['report-json']), { recursive: true })
    writeFileSync(values['report-json'], JSON.stringify(report, null, 2))
  }
  if (values['report-md']) {
    mkdirSync(dirname(values['report-md']), { recursive: true })
    writeFileSync(values['report-md'], markdown)
  }
  if (!values['keep-db'] && !values.out) {
    rmSync(outPath, { force: true })
  }
  if (!report.allPlansPassed) {
    process.exit(1)
  }
}
