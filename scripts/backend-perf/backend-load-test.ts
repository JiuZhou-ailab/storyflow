// input: Target staging endpoints (or --mode local Miniflare harness) and scenario options (sustained-10x, burst-2x, fault-injection, smoke)
// output: Structured JSON and Markdown 10x load-test + Scenario D conservation reconciliation reports
// pos: End-to-end backend performance validation suite (#321 / #319 Section 2.2 Layer 2)

import { build as esbuild } from 'esbuild'
import { SignJWT } from 'jose'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { StagingLedgerSummary } from '../../apps/staging-mock-upstream/src/mock-core'
import {
  createRemoteStagingD1Runner,
  evaluateConservation,
  queryD1ReconciliationSnapshot,
  type D1SqlRunner,
  type ReconciliationReport,
} from './reconcile-staging'

type ScenarioName = 'sustained-10x' | 'burst-2x' | 'fault-injection' | 'smoke'

interface SimulatedUser {
  index: number
  subject: string
  sid: string
  userId: number
  name: string
  appSessionToken: string
  modelAccessToken: string
}

interface LatencySummary {
  count: number
  p50Ms: number
  p90Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
}

interface LoadTestReport {
  mode: 'local' | 'remote'
  scenario: ScenarioName
  startedAt: string
  finishedAt: string
  durationSeconds: number
  targetRps: number
  achievedModelRps: number
  usersSeeded: number
  paidRatioTarget: number
  counts: {
    modelCallsTotal: number
    modelCallsPaid: number
    modelCallsFree: number
    paidSharePct: number
    freeSharePct: number
    walletCallsTotal: number
    statusCodes: Record<string, number>
    walletUnavailable503: number
    walletUnavailable503RatePct: number
    walletDenied402: number
    networkErrors: number
  }
  latencies: {
    allModelCalls: LatencySummary
    paidModelCalls: LatencySummary
    freeModelCalls: LatencySummary
    walletView: LatencySummary
    walletEntries: LatencySummary
    walletJumeng: LatencySummary
  }
  perUserDistribution: {
    activeUsers: number
    totalModelCalls: number
    meanCallsPerUser: number
    p50CallsPerUser: number
    p90CallsPerUser: number
    p95CallsPerUser: number
    p99CallsPerUser: number
    maxCallsPerUser: number
  }
  faultPhases?: Array<{ name: string; startSec: number; endSec: number; notes: string }>
  drainSummary: {
    cronPasses: number
    remainingPendingUsage: number
    remainingPendingCharges: number
  }
  reconciliation: ReconciliationReport
}

const REPO_ROOT = resolve(import.meta.dir, '../..')

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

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

function summarizeLatencies(values: number[]): LatencySummary {
  if (values.length === 0) return { count: 0, p50Ms: 0, p90Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  const pct = (p: number) => Number(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))]!.toFixed(2))
  return {
    count: sorted.length,
    p50Ms: pct(0.50),
    p90Ms: pct(0.90),
    p95Ms: pct(0.95),
    p99Ms: pct(0.99),
    maxMs: pct(1.0),
  }
}

async function createSimulatedUsers(
  count: number,
  clientSessionSecret: string,
  modelAccessSecret: string,
): Promise<SimulatedUser[]> {
  const now = Math.floor(Date.now() / 1000)
  const sessionKey = new TextEncoder().encode(clientSessionSecret)
  const modelKey = new TextEncoder().encode(modelAccessSecret)
  const users: SimulatedUser[] = []
  for (let i = 0; i < count; i++) {
    const subject = `feishu:stg-user-${String(i + 1).padStart(4, '0')}`
    const sid = `sid-stg-${String(i + 1).padStart(4, '0')}`
    const userId = 200_001 + i
    const name = `Staging User ${i + 1}`
    const [appSessionToken, modelAccessToken] = await Promise.all([
      new SignJWT({
        scope: 'capability:issue',
        sid,
        model_tier: 'pro',
        auth_time: now,
        user_name: name,
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT', kid: 'staging-client-session-2026' })
        .setIssuer('storyflow-auth-broker')
        .setAudience('storyflow-client-auth')
        .setSubject(subject)
        .setIssuedAt(now)
        .setExpirationTime(now + 90 * 24 * 60 * 60)
        .sign(sessionKey),
      new SignJWT({
        scopes: ['model:chat', 'model:video', 'catalog:read'],
        sid,
        model_tier: 'pro',
        user_name: name,
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT', kid: 'staging-model-access-2026' })
        .setIssuer('storyflow-auth-broker-staging')
        .setAudience('storyflow-model-gateway-staging')
        .setSubject(subject)
        .setIssuedAt(now)
        .setExpirationTime(now + 24 * 60 * 60)
        .sign(modelKey),
    ])
    users.push({ index: i, subject, sid, userId, name, appSessionToken, modelAccessToken })
  }
  return users
}

interface LocalHarnessHandle {
  baseUrl: string
  brokerUrl: string
  modelUrl: string
  mockUrl: string
  runD1: D1SqlRunner
  seedD1Users: (users: SimulatedUser[]) => Promise<void>
  triggerCron: (worker: 'model' | 'broker' | 'both') => Promise<void>
  stop: () => Promise<void>
}

async function startLocalStagingHarness(secrets: {
  adminToken: string
  clientSessionSecret: string
  modelAccessSecret: string
  newApiKey: string
  jumengInternalKey: string
}): Promise<LocalHarnessHandle> {
  const workDir = mkdtempSync(join(tmpdir(), 'storyflow-local-staging-'))
  const runnerPath = join(workDir, 'runner.mjs')

  await Promise.all([
    esbuild({
      entryPoints: [join(REPO_ROOT, 'scripts/backend-perf/local-staging-node-runner.ts')],
      outfile: runnerPath,
      bundle: true,
      format: 'esm',
      platform: 'node',
      plugins: [{
        name: 'external-miniflare',
        setup(builder) {
          builder.onResolve({ filter: /^miniflare$/ }, () => ({
            path: import.meta.resolve('miniflare').replace('file://', ''),
            external: true,
          }))
        },
      }],
    }),
    ...[
      ['apps/auth-broker-worker/src/worker.ts', 'broker.js'],
      ['apps/model-gateway-worker/src/index.ts', 'model.js'],
      ['apps/tool-gateway-worker/src/index.ts', 'tools.js'],
    ].map(([entry, name]) => esbuild({
      entryPoints: [join(REPO_ROOT, entry!)],
      outfile: join(workDir, name!),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      external: ['cloudflare:workers'],
    })),
  ])

  const proc = Bun.spawn(
    [
      'node',
      runnerPath,
      join(REPO_ROOT, 'apps/auth-broker-worker/migrations'),
      workDir,
      JSON.stringify(secrets),
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )

  const readyInfo = await new Promise<{ baseUrl: string; brokerUrl: string; modelUrl: string; mockUrl: string }>((resolveReady, rejectReady) => {
    const timeout = setTimeout(() => rejectReady(new Error('Timed out waiting for local Miniflare staging harness')), 30_000)
    const decoder = new TextDecoder()
    let buf = ''
    let stderrBuf = ''

    void (async () => {
      const reader = proc.stderr.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          stderrBuf += decoder.decode(value)
        }
      } catch { /* ignore */ }
    })()

    void (async () => {
      const reader = proc.stdout.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            clearTimeout(timeout)
            rejectReady(new Error(`Local staging harness exited before ready. stderr:\n${stderrBuf}`))
            return
          }
          buf += decoder.decode(value)
          const idx = buf.indexOf('\n')
          if (idx >= 0) {
            const lines = buf.split('\n')
            buf = lines.pop() ?? ''
            for (const line of lines) {
              if (line.startsWith('LOCAL_STAGING_READY ')) {
                clearTimeout(timeout)
                resolveReady(JSON.parse(line.slice('LOCAL_STAGING_READY '.length)))
                return
              }
            }
          }
        }
      } catch (err) {
        clearTimeout(timeout)
        rejectReady(err)
      }
    })()
  })

  return {
    ...readyInfo,
    async runD1(sql: string, params: unknown[] = []) {
      const res = await fetch(`${readyInfo.baseUrl}/__local/d1-query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sql, params }),
      })
      if (!res.ok) throw new Error(`Local D1 query failed (${res.status}): ${await res.text()}`)
      const data = await res.json() as { results: Array<Record<string, unknown>> }
      return data.results
    },
    async seedD1Users(users: SimulatedUser[]) {
      const res = await fetch(`${readyInfo.baseUrl}/__local/d1-seed-users`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ users: users.map(u => ({ subject: u.subject, sid: u.sid, userId: u.userId, name: u.name })) }),
      })
      if (!res.ok) throw new Error(`Local D1 user seed failed (${res.status}): ${await res.text()}`)
    },
    async triggerCron(worker: 'model' | 'broker' | 'both') {
      const res = await fetch(`${readyInfo.baseUrl}/__local/trigger-cron?worker=${worker}`, { method: 'POST' })
      if (!res.ok) throw new Error(`Local cron trigger failed (${res.status}): ${await res.text()}`)
    },
    async stop() {
      proc.kill('SIGTERM')
      await proc.exited.catch(() => {})
      rmSync(workDir, { recursive: true, force: true })
    },
  }
}

async function seedRemoteStagingD1Users(runD1: D1SqlRunner, users: SimulatedUser[]): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000)
  const expSec = nowSec + 90 * 24 * 60 * 60
  const scopes = JSON.stringify(['model:chat', 'model:video', 'catalog:read', 'web:search', 'web:scrape', 'skills:read', 'skills:publish'])
  // Multi-row INSERT batches (25 rows/query -> ~240 fast queries for 1,500 users).
  const CHUNK = 25
  for (let i = 0; i < users.length; i += CHUNK) {
    const slice = users.slice(i, i + CHUNK)
    const accPlaceholders = slice.map(() => '(?, ?, ?)').join(', ')
    const accParams = slice.flatMap(u => [u.subject, scopes, nowSec])
    await runD1(`INSERT INTO access_accounts(subject, scopes, updated_at) VALUES ${accPlaceholders} ON CONFLICT(subject) DO NOTHING`, accParams)

    const sesPlaceholders = slice.map(() => '(?, ?, ?, ?)').join(', ')
    const sesParams = slice.flatMap(u => [u.sid, u.subject, nowSec, expSec])
    await runD1(`INSERT INTO access_sessions(sid, subject, authenticated_at, expires_at) VALUES ${sesPlaceholders} ON CONFLICT(sid) DO NOTHING`, sesParams)

    const walPlaceholders = slice.map(() => '(?)').join(', ')
    await runD1(`INSERT INTO billing_wallets(subject) VALUES ${walPlaceholders} ON CONFLICT(subject) DO NOTHING`, slice.map(u => u.subject))

    const bindPlaceholders = slice.map(() => '(?, ?, ?)').join(', ')
    const bindParams = slice.flatMap(u => [u.subject, u.userId, u.name])
    await runD1(`INSERT INTO billing_jumeng_bindings(subject, user_id, name) VALUES ${bindPlaceholders} ON CONFLICT(subject) DO NOTHING`, bindParams)
  }
}

async function mockControl<T>(mockUrl: string, adminToken: string, path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
  const res = await fetch(`${mockUrl}/__staging${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${adminToken}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error(`Mock control ${method} ${path} failed (${res.status}): ${await res.text()}`)
  return res.json() as Promise<T>
}

export function formatLoadTestReportMarkdown(report: LoadTestReport): string {
  const rec = report.reconciliation
  const lines = [
    `# Storyflow Backend 10x Load Test Report (\`${report.scenario}\`, mode=\`${report.mode}\`)`,
    '',
    `- Window: ${report.startedAt} -> ${report.finishedAt} (**${report.durationSeconds}s**)`,
    `- Users seeded: **${report.usersSeeded.toLocaleString()}** | Active users: **${report.perUserDistribution.activeUsers.toLocaleString()}**`,
    `- Target model rate: **${report.targetRps} req/s** | Achieved model rate: **${report.achievedModelRps} req/s**`,
    `- Model calls: **${report.counts.modelCallsTotal.toLocaleString()}** (paid: **${report.counts.modelCallsPaid.toLocaleString()}** [${report.counts.paidSharePct}%], free: **${report.counts.modelCallsFree.toLocaleString()}** [${report.counts.freeSharePct}%])`,
    `- Concurrent wallet UI requests: **${report.counts.walletCallsTotal.toLocaleString()}**`,
    `- \`503 wallet_unavailable\`: **${report.counts.walletUnavailable503}** (${report.counts.walletUnavailable503RatePct}%) | \`402\`: **${report.counts.walletDenied402}** | Network errors: **${report.counts.networkErrors}**`,
    `- HTTP status codes: ${Object.entries(report.counts.statusCodes).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `\`${k}\`=${v}`).join(', ')}`,
    '',
    '## Latency Summary (ms)',
    '',
    '| Traffic Class | Count | P50 | P90 | P95 | P99 | Max |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| All model calls | ${report.latencies.allModelCalls.count} | ${report.latencies.allModelCalls.p50Ms} | ${report.latencies.allModelCalls.p90Ms} | ${report.latencies.allModelCalls.p95Ms} | ${report.latencies.allModelCalls.p99Ms} | ${report.latencies.allModelCalls.maxMs} |`,
    `| Paid model calls | ${report.latencies.paidModelCalls.count} | ${report.latencies.paidModelCalls.p50Ms} | ${report.latencies.paidModelCalls.p90Ms} | ${report.latencies.paidModelCalls.p95Ms} | ${report.latencies.paidModelCalls.p99Ms} | ${report.latencies.paidModelCalls.maxMs} |`,
    `| Free model calls | ${report.latencies.freeModelCalls.count} | ${report.latencies.freeModelCalls.p50Ms} | ${report.latencies.freeModelCalls.p90Ms} | ${report.latencies.freeModelCalls.p95Ms} | ${report.latencies.freeModelCalls.p99Ms} | ${report.latencies.freeModelCalls.maxMs} |`,
    `| \`GET /wallet\` | ${report.latencies.walletView.count} | ${report.latencies.walletView.p50Ms} | ${report.latencies.walletView.p90Ms} | ${report.latencies.walletView.p95Ms} | ${report.latencies.walletView.p99Ms} | ${report.latencies.walletView.maxMs} |`,
    `| \`GET /wallet/entries\` | ${report.latencies.walletEntries.count} | ${report.latencies.walletEntries.p50Ms} | ${report.latencies.walletEntries.p90Ms} | ${report.latencies.walletEntries.p95Ms} | ${report.latencies.walletEntries.p99Ms} | ${report.latencies.walletEntries.maxMs} |`,
    `| \`GET /wallet/jumeng\` | ${report.latencies.walletJumeng.count} | ${report.latencies.walletJumeng.p50Ms} | ${report.latencies.walletJumeng.p90Ms} | ${report.latencies.walletJumeng.p95Ms} | ${report.latencies.walletJumeng.p99Ms} | ${report.latencies.walletJumeng.maxMs} |`,
    '',
    '## Per-User Invocation Distribution',
    '',
    `- Active users: **${report.perUserDistribution.activeUsers}** | Mean: **${report.perUserDistribution.meanCallsPerUser}** | P50: **${report.perUserDistribution.p50CallsPerUser}** | P90: **${report.perUserDistribution.p90CallsPerUser}** | P95: **${report.perUserDistribution.p95CallsPerUser}** | P99: **${report.perUserDistribution.p99CallsPerUser}** | Max: **${report.perUserDistribution.maxCallsPerUser}**`,
    '',
    `## Scenario D Conservation Reconciliation: **${rec.passed ? 'PASS' : 'FAIL'}**`,
    '',
    '| Check | Status | Expected | Actual | Notes |',
    '| --- | --- | ---: | ---: | --- |',
  ]
  for (const c of rec.checks) {
    lines.push(`| \`${c.name}\` | ${c.passed ? 'PASS' : 'FAIL'} | ${c.expected} | ${c.actual} | ${c.note ?? ''} |`)
  }
  if (report.faultPhases && report.faultPhases.length > 0) {
    lines.push('', '## Fault Injection Phases', '')
    for (const p of report.faultPhases) {
      lines.push(`- **${p.name}** (${p.startSec}s–${p.endSec}s): ${p.notes}`)
    }
  }
  return `${lines.join('\n')}\n`
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'local' },
      scenario: { type: 'string', default: 'sustained-10x' },
      duration: { type: 'string', default: '' },
      rps: { type: 'string', default: '' },
      users: { type: 'string', default: '1500' },
      'paid-ratio': { type: 'string', default: '0.55' },
      'wallet-ratio': { type: 'string', default: '0.20' },
      'newapi-latency': { type: 'string', default: 'instant' },
      'broker-url': { type: 'string', default: '' },
      'model-url': { type: 'string', default: '' },
      'mock-url': { type: 'string', default: '' },
      'staging-d1-id': { type: 'string', default: '' },
      'seed-remote-d1': { type: 'boolean', default: false },
      'drain-timeout-sec': { type: 'string', default: '180' },
      'output-dir': { type: 'string', default: '' },
      seed: { type: 'string', default: '3212026' },
    },
    strict: true,
  })

  const mode = values.mode === 'remote' ? 'remote' : 'local'
  const scenario = values.scenario as ScenarioName
  if (!['sustained-10x', 'burst-2x', 'fault-injection', 'smoke'].includes(scenario)) {
    throw new Error(`Invalid --scenario '${scenario}'`)
  }

  const defaultDurationByScenario: Record<ScenarioName, number> = {
    'sustained-10x': 1800,
    'burst-2x': 300,
    'fault-injection': 120,
    smoke: 10,
  }
  const defaultRpsByScenario: Record<ScenarioName, number> = {
    'sustained-10x': 27.2,
    'burst-2x': 55.0,
    'fault-injection': 27.2,
    smoke: 27.2,
  }

  const durationSec = values.duration ? Number(values.duration) : defaultDurationByScenario[scenario]
  const targetRps = values.rps ? Number(values.rps) : defaultRpsByScenario[scenario]
  const userCount = Number(values.users)
  const paidRatio = Number(values['paid-ratio'])
  const walletRatio = Number(values['wallet-ratio'])
  const newapiLatencyMode = values['newapi-latency'] === 'realistic' ? 'realistic' : 'instant'
  const drainTimeoutSec = Number(values['drain-timeout-sec'])

  const defaultOutDir = join(
    Bun.spawnSync(['git', 'rev-parse', '--git-dir']).stdout.toString().trim() || '.tmp',
    'tmp',
    'backend-perf',
  )
  const outputDir = values['output-dir'] || defaultOutDir
  mkdirSync(outputDir, { recursive: true })

  let brokerUrl = values['broker-url']
  let modelUrl = values['model-url']
  let mockUrl = values['mock-url']
  let adminToken = process.env.STAGING_ADMIN_TOKEN?.trim() || 'local-staging-admin-token'
  let clientSessionSecret = process.env.STAGING_CLIENT_SESSION_SECRET?.trim() || 'local-staging-client-session-secret'
  let modelAccessSecret = process.env.STAGING_MODEL_ACCESS_SECRET?.trim() || 'local-staging-model-access-secret'
  let localHarness: LocalHarnessHandle | undefined
  let runD1: D1SqlRunner

  if (mode === 'local') {
    localHarness = await startLocalStagingHarness({
      adminToken,
      clientSessionSecret,
      modelAccessSecret,
      newApiKey: 'local-staging-newapi-key',
      jumengInternalKey: 'local-staging-jumeng-key',
    })
    brokerUrl = localHarness.brokerUrl
    modelUrl = localHarness.modelUrl
    mockUrl = localHarness.mockUrl
    runD1 = localHarness.runD1
  } else {
    if (!brokerUrl || !modelUrl || !mockUrl) {
      throw new Error('--broker-url, --model-url, and --mock-url are required in --mode remote')
    }
    // Hard safety guard: never allow targeting production *.zjding.com endpoints from the load tester.
    for (const u of [brokerUrl, modelUrl, mockUrl]) {
      if (u.includes('zjding.com') || u.includes('jzapi.duanju.com')) {
        throw new Error(`Refusing to run load test against production endpoint: ${u}`)
      }
    }
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim()
    const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim()
    const d1Id = values['staging-d1-id'] || process.env.STAGING_D1_ID?.trim()
    if (!accountId || !apiToken || !d1Id) {
      throw new Error('CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, and --staging-d1-id are required in --mode remote')
    }
    runD1 = await createRemoteStagingD1Runner({ accountId, apiToken, databaseId: d1Id })
  }

  try {
    // 1. Create simulated users and seed Mock Upstream + Staging D1
    const users = await createSimulatedUsers(userCount, clientSessionSecret, modelAccessSecret)
    await mockControl(mockUrl, adminToken, '/reset', 'POST')
    await mockControl(mockUrl, adminToken, '/fault', 'POST', { newapiLatencyMode })

    const SEED_BATCH = 500
    for (let i = 0; i < users.length; i += SEED_BATCH) {
      await mockControl(mockUrl, adminToken, '/seed', 'POST', {
        users: users.slice(i, i + SEED_BATCH).map(u => ({
          userId: u.userId,
          nickName: u.name,
          balance: 100_000,
          feishuUuid: `union-${u.index + 1}`,
        })),
      })
    }
    if (localHarness) {
      await localHarness.seedD1Users(users)
    } else if (values['seed-remote-d1']) {
      await seedRemoteStagingD1Users(runD1, users)
    }

    const sinceMs = Date.now()
    const startedAtIso = new Date(sinceMs).toISOString()

    // 2. Drive realistic open-loop traffic (Zipf user distribution + multi-turn Agent Loop bursts + concurrent wallet UI reads)
    const rng = mulberry32(Number(values.seed))
    const sampleZipf = buildZipfSampler(users.length)

    const statusCodes: Record<string, number> = {}
    const allModelLatencies: number[] = []
    const paidModelLatencies: number[] = []
    const freeModelLatencies: number[] = []
    const walletViewLatencies: number[] = []
    const walletEntriesLatencies: number[] = []
    const walletJumengLatencies: number[] = []
    const perUserCounts = new Map<string, number>()

    let modelCallsPaid = 0
    let modelCallsFree = 0
    let walletCallsTotal = 0
    let walletUnavailable503 = 0
    let walletDenied402 = 0
    let networkErrors = 0
    let inFlight = 0
    const MAX_IN_FLIGHT = 150

    const paidRoutes = [
      { path: '/v1/responses', body: { model: 'gpt-5.6-sol', input: 'perf probe' } },
      { path: '/v1/messages', body: { model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'perf' }] } },
      { path: '/v1beta/models/gemini-3.8-flash:generateContent', body: { contents: [{ role: 'user', parts: [{ text: 'perf' }] }] } },
    ] as const

    // Multi-turn Agent Loop state: keep a small rolling pool of active loop users that fire 2-5 consecutive turns.
    const activeLoopQueue: Array<{ userIdx: number; remainingTurns: number; isPaid: boolean }> = []
    function pickNextModelCall(): { user: SimulatedUser; isPaid: boolean } {
      if (activeLoopQueue.length > 0 && rng() < 0.45) {
        const idx = Math.floor(rng() * activeLoopQueue.length)
        const loop = activeLoopQueue[idx]!
        loop.remainingTurns--
        if (loop.remainingTurns <= 0) activeLoopQueue.splice(idx, 1)
        return { user: users[loop.userIdx]!, isPaid: loop.isPaid }
      }
      const userIdx = sampleZipf(rng())
      const isPaid = rng() < paidRatio
      const turns = 2 + Math.floor(rng() * 4) // 2..5 turn Agent loop
      if (activeLoopQueue.length < 120) {
        activeLoopQueue.push({ userIdx, remainingTurns: turns - 1, isPaid })
      }
      return { user: users[userIdx]!, isPaid }
    }

    const activePromises = new Set<Promise<void>>()
    const launchTask = (fn: () => Promise<void>) => {
      if (inFlight >= MAX_IN_FLIGHT) return
      inFlight++
      const p = fn().finally(() => {
        inFlight--
        activePromises.delete(p)
      })
      activePromises.add(p)
    }

    const fireModelCall = () => launchTask(async () => {
      const { user, isPaid } = pickNextModelCall()
      const t0 = performance.now()
      try {
        let res: Response
        if (isPaid) {
          modelCallsPaid++
          const route = paidRoutes[Math.floor(rng() * paidRoutes.length)]!
          const isGemini = route.path.startsWith('/v1beta/')
          const isAnthropic = route.path === '/v1/messages'
          res = await fetch(`${modelUrl}${route.path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(isGemini ? { 'x-goog-api-key': user.modelAccessToken }
                : isAnthropic ? { 'x-api-key': user.modelAccessToken }
                  : { Authorization: `Bearer ${user.modelAccessToken}` }),
            },
            body: JSON.stringify(route.body),
            signal: AbortSignal.timeout(15_000),
          })
        } else {
          modelCallsFree++
          res = await fetch(`${modelUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              Authorization: `Bearer ${user.modelAccessToken}`,
            },
            body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'perf' }] }),
            signal: AbortSignal.timeout(15_000),
          })
        }
        const elapsed = performance.now() - t0
        const bodyText = await res.text()
        const codeKey = String(res.status)
        statusCodes[codeKey] = (statusCodes[codeKey] ?? 0) + 1
        if (res.status === 503 && bodyText.includes('wallet_unavailable')) walletUnavailable503++
        if (res.status === 402) walletDenied402++
        allModelLatencies.push(elapsed)
        if (isPaid) paidModelLatencies.push(elapsed)
        else freeModelLatencies.push(elapsed)
        perUserCounts.set(user.subject, (perUserCounts.get(user.subject) ?? 0) + 1)
      } catch {
        networkErrors++
      }
    })

    const fireWalletCall = () => launchTask(async () => {
      walletCallsTotal++
      const user = users[sampleZipf(rng())] ?? users[0]!
      const roll = rng()
      const endpoint = roll < 0.50 ? 'wallet' : roll < 0.85 ? 'wallet/entries' : 'wallet/jumeng'
      const t0 = performance.now()
      try {
        const res = await fetch(`${brokerUrl}/api/client-auth/${endpoint}`, {
          headers: { Authorization: `Bearer ${user.appSessionToken}` },
          signal: AbortSignal.timeout(15_000),
        })
        const elapsed = performance.now() - t0
        const body = await res.text()
        if (endpoint === 'wallet') walletViewLatencies.push(elapsed)
        else if (endpoint === 'wallet/jumeng') walletJumengLatencies.push(elapsed)
        else {
          walletEntriesLatencies.push(elapsed)
          // Follow page 2 cursor when available to exercise paginated wallet queries too.
          if (res.ok) {
            try {
              const parsed = JSON.parse(body) as { nextCursor?: string | null }
              if (parsed.nextCursor) {
                const t1 = performance.now()
                const page2 = await fetch(`${brokerUrl}/api/client-auth/wallet/entries?cursor=${encodeURIComponent(parsed.nextCursor)}`, {
                  headers: { Authorization: `Bearer ${user.appSessionToken}` },
                  signal: AbortSignal.timeout(15_000),
                })
                await page2.text()
                walletEntriesLatencies.push(performance.now() - t1)
              }
            } catch { /* ignore */ }
          }
        }
      } catch {
        networkErrors++
      }
    })

    // Scenario C fault-injection timeline
    const faultPhases: Array<{ name: string; startSec: number; endSec: number; notes: string }> = []
    const runStartMs = Date.now()
    const runEndMs = runStartMs + durationSec * 1000
    let appliedPhase = -1

    // Background periodic cron driver in local mode (runs every 5s during test so settlement/payment overlap with live traffic!)
    let cronTimer: ReturnType<typeof setInterval> | undefined
    let cronPasses = 0
    if (localHarness) {
      cronTimer = setInterval(() => {
        cronPasses++
        void localHarness!.triggerCron('both').catch(() => {})
      }, 5_000)
    }

    // Open-loop arrival loop using real wall-clock delta so timer jitter does not under-deliver targetRps
    const TICK_MS = 50
    let lastTickMs = runStartMs
    let carryModel = 0
    let carryWallet = 0
    while (Date.now() < runEndMs) {
      const tickStart = Date.now()
      const deltaSec = Math.max(0, (tickStart - lastTickMs) / 1000)
      lastTickMs = tickStart
      const elapsedSec = (tickStart - runStartMs) / 1000

      if (scenario === 'fault-injection') {
        const q = durationSec / 4
        if (elapsedSec >= 0 && elapsedSec < q && appliedPhase < 0) {
          appliedPhase = 0
          faultPhases.push({ name: 'baseline', startSec: 0, endSec: Math.round(q), notes: 'Normal staging upstream' })
        } else if (elapsedSec >= q && elapsedSec < 2 * q && appliedPhase < 1) {
          appliedPhase = 1
          await mockControl(mockUrl, adminToken, '/fault', 'POST', { jumengDelayMs: 400, jumengDropDeductRemaining: 2 })
          faultPhases.push({ name: 'jumeng_slow_and_drop_debit', startSec: Math.round(q), endSec: Math.round(2 * q), notes: 'Jumeng +400ms latency & 2 dropped post-commit debit replies (unknown isolation)' })
        } else if (elapsedSec >= 2 * q && elapsedSec < 3 * q && appliedPhase < 2) {
          appliedPhase = 2
          await mockControl(mockUrl, adminToken, '/fault', 'POST', { jumengDelayMs: 0, jumengErrorRate: 1, jumengErrorStatus: 503 })
          faultPhases.push({ name: 'jumeng_503_outage', startSec: Math.round(2 * q), endSec: Math.round(3 * q), notes: 'Jumeng 100% 503 outage (paid fails closed 503; free continues 200)' })
        } else if (elapsedSec >= 3 * q && appliedPhase < 3) {
          appliedPhase = 3
          await mockControl(mockUrl, adminToken, '/fault', 'POST', { jumengErrorRate: 0, receiptDelayMs: 1500 })
          faultPhases.push({ name: 'receipt_delay_and_recovery', startSec: Math.round(3 * q), endSec: Math.round(durationSec), notes: 'Jumeng recovered; NewAPI receipts delayed 1.5s then drained' })
        }
      }

      carryModel += targetRps * deltaSec
      while (carryModel >= 1) {
        carryModel -= 1
        fireModelCall()
      }
      carryWallet += targetRps * walletRatio * deltaSec
      while (carryWallet >= 1) {
        carryWallet -= 1
        fireWalletCall()
      }

      const waitMs = Math.max(0, TICK_MS - (Date.now() - tickStart))
      if (waitMs > 0) await new Promise(resolveWait => setTimeout(resolveWait, waitMs))
    }

    if (cronTimer) clearInterval(cronTimer)
    await Promise.allSettled([...activePromises])
    const actualDurationSec = Math.max(0.1, (Date.now() - runStartMs) / 1000)

    // Reset faults before draining receipts & payments for Scenario D conservation reconciliation
    await mockControl(mockUrl, adminToken, '/fault', 'POST', {
      newapiLatencyMode: 'instant',
      newapiFixedDelayMs: 0,
      newapiErrorRate: 0,
      receiptDelayMs: 0,
      jumengDelayMs: 0,
      jumengErrorRate: 0,
      jumengDropDeductRemaining: 0,
    })

    // Drain settlement & payment queues up to drainTimeoutSec
    const drainDeadline = Date.now() + drainTimeoutSec * 1000
    let remainingPendingUsage = 0
    let remainingPendingCharges = 0
    while (Date.now() < drainDeadline) {
      if (localHarness) {
        // Ensure deferred pending usages are eligible immediately during drain
        await runD1("UPDATE billing_usage SET next_attempt_at = 0 WHERE created_at >= ? AND status = 'pending'", [sinceMs])
        cronPasses++
        await localHarness.triggerCron('model')
        await localHarness.triggerCron('broker')
      }
      const snap = await queryD1ReconciliationSnapshot(runD1, sinceMs)
      remainingPendingUsage = snap.pendingUsageRows + snap.startedUsageRows
      remainingPendingCharges = snap.chargesPendingRemainingPoints
      const drainDone = remainingPendingUsage === 0
        && (remainingPendingCharges === 0 || (snap.paymentsUnknownCount > 0 && remainingPendingCharges <= snap.paymentsUnknownRequestedPoints))
      if (drainDone) break
      if (!localHarness) {
        await new Promise(resolveWait => setTimeout(resolveWait, 5_000))
      }
    }

    const ledger = await mockControl<StagingLedgerSummary>(mockUrl, adminToken, '/ledger', 'GET')
    const d1Snap = await queryD1ReconciliationSnapshot(runD1, sinceMs)
    const reconciliation = evaluateConservation(ledger, d1Snap, sinceMs, {
      requireFullDrain: remainingPendingUsage === 0,
    })

    const userCallValues = [...perUserCounts.values()].sort((a, b) => a - b)
    const pctInt = (arr: number[], p: number) => arr.length === 0 ? 0 : arr[Math.min(arr.length - 1, Math.max(0, Math.ceil(arr.length * p) - 1))]!
    const totalModelCalls = modelCallsPaid + modelCallsFree
    const report: LoadTestReport = {
      mode,
      scenario,
      startedAt: startedAtIso,
      finishedAt: new Date().toISOString(),
      durationSeconds: Number(actualDurationSec.toFixed(2)),
      targetRps,
      achievedModelRps: Number((totalModelCalls / actualDurationSec).toFixed(2)),
      usersSeeded: users.length,
      paidRatioTarget: paidRatio,
      counts: {
        modelCallsTotal: totalModelCalls,
        modelCallsPaid,
        modelCallsFree,
        paidSharePct: totalModelCalls ? Number(((modelCallsPaid / totalModelCalls) * 100).toFixed(2)) : 0,
        freeSharePct: totalModelCalls ? Number(((modelCallsFree / totalModelCalls) * 100).toFixed(2)) : 0,
        walletCallsTotal,
        statusCodes,
        walletUnavailable503,
        walletUnavailable503RatePct: totalModelCalls ? Number(((walletUnavailable503 / totalModelCalls) * 100).toFixed(4)) : 0,
        walletDenied402,
        networkErrors,
      },
      latencies: {
        allModelCalls: summarizeLatencies(allModelLatencies),
        paidModelCalls: summarizeLatencies(paidModelLatencies),
        freeModelCalls: summarizeLatencies(freeModelLatencies),
        walletView: summarizeLatencies(walletViewLatencies),
        walletEntries: summarizeLatencies(walletEntriesLatencies),
        walletJumeng: summarizeLatencies(walletJumengLatencies),
      },
      perUserDistribution: {
        activeUsers: userCallValues.length,
        totalModelCalls,
        meanCallsPerUser: userCallValues.length ? Number((totalModelCalls / userCallValues.length).toFixed(2)) : 0,
        p50CallsPerUser: pctInt(userCallValues, 0.50),
        p90CallsPerUser: pctInt(userCallValues, 0.90),
        p95CallsPerUser: pctInt(userCallValues, 0.95),
        p99CallsPerUser: pctInt(userCallValues, 0.99),
        maxCallsPerUser: pctInt(userCallValues, 1.0),
      },
      ...(faultPhases.length > 0 ? { faultPhases } : {}),
      drainSummary: {
        cronPasses,
        remainingPendingUsage,
        remainingPendingCharges,
      },
      reconciliation,
    }

    const markdown = formatLoadTestReportMarkdown(report)
    const stamp = `${scenario}-${mode}`
    const jsonPath = join(outputDir, `load-test-${stamp}.json`)
    const mdPath = join(outputDir, `load-test-${stamp}.md`)
    writeFileSync(jsonPath, JSON.stringify(report, null, 2))
    writeFileSync(mdPath, markdown)
    console.log(markdown)
    console.log(`Reports saved:\n- ${jsonPath}\n- ${mdPath}`)

    if (!reconciliation.passed) {
      console.error('Scenario D conservation reconciliation FAILED')
      process.exitCode = 1
    }
  } finally {
    if (localHarness) await localHarness.stop()
  }
}
