// input: Bundled production Workers directory, migrations dir, and ephemeral staging secrets via CLI args
// output: Live local Miniflare/workerd multi-worker staging HTTP server on loopback ports (Node 22+)
// pos: Local staging harness matching remote Cloudflare Staging (required access + billing + Service Bindings + D1)

import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { Miniflare, type Request as WorkerRequest } from 'miniflare'
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose'
import {
  StagingMockStore,
  createInMemoryStateTransport,
  handleStagingMockRequest,
  type StagingMockAuthConfig,
} from '../../apps/staging-mock-upstream/src/mock-core'
import { WORKER_MIGRATION_FILES, loadMigrationStatements } from './query-plan-guard'

const migrationsDir = process.argv[2]!
const bundlesDir = process.argv[3]!
const configJson = JSON.parse(process.argv[4]!) as {
  adminToken: string
  clientSessionSecret: string
  modelAccessSecret: string
  newApiKey: string
  jumengInternalKey: string
  d1PersistDir?: string
}

const mockStore = new StagingMockStore()
const mockTransport = createInMemoryStateTransport(mockStore)
const mockAuthEnv: StagingMockAuthConfig = {
  STAGING_ADMIN_TOKEN: configJson.adminToken,
  MOCK_NEWAPI_API_KEY: configJson.newApiKey,
  MOCK_JUMENG_INTERNAL_KEY: configJson.jumengInternalKey,
}

const toolKeys = await generateKeyPair('ES256', { extractable: true })
const toolPrivatePem = await exportPKCS8(toolKeys.privateKey)
const toolPublicPem = await exportSPKI(toolKeys.publicKey)

const [brokerScript, modelScript, toolsScript] = await Promise.all([
  readFile(join(bundlesDir, 'broker.js'), 'utf8'),
  readFile(join(bundlesDir, 'model.js'), 'utf8'),
  readFile(join(bundlesDir, 'tools.js'), 'utf8'),
])

const mockOutbound = async (request: WorkerRequest): Promise<Response> => {
  const headers = new Headers()
  for (const [k, v] of request.headers) headers.append(k, v)
  const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer()
  const stdReq = new Request(request.url, { method: request.method, headers, body })
  return handleStagingMockRequest(stdReq, mockAuthEnv, mockTransport)
}

const mf = new Miniflare({
  unsafeTriggerHandlers: true,
  ...(configJson.d1PersistDir ? { d1Persist: configJson.d1PersistDir } : {}),
  workers: [
    {
      name: 'storyflow-auth-broker-staging',
      modules: true,
      script: brokerScript,
      compatibilityDate: '2026-05-28',
      routes: ['auth.staging.local/*'],
      d1Databases: { ACCESS_DB: 'storyflow-access-staging' },
      queueProducers: { PAYMENT_DISPATCH_QUEUE: 'storyflow-payment-dispatch-staging' },
      queueConsumers: {
        'storyflow-payment-dispatch-staging': {
          maxBatchSize: 4,
          maxBatchTimeout: 0,
          maxRetries: 5,
          retryDelay: 10,
        },
        'storyflow-usage-record-retry-staging': {
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 10,
          retryDelay: 15,
        },
      },
      bindings: {
        STORYFLOW_ACCESS_ENFORCEMENT: 'required',
        PAYMENT_DISPATCH_CONCURRENCY: '32',
        CRAFT_WEBUI_FEISHU_APP_ID: 'staging-feishu-app',
        CRAFT_WEBUI_FEISHU_APP_SECRET: 'staging-feishu-secret',
        CRAFT_WEBUI_FEISHU_ALLOW_ALL_USERS: 'true',
        STORYFLOW_CLIENT_SESSION_JWT_CURRENT_KEY_ID: 'staging-client-session-2026',
        STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET: configJson.clientSessionSecret,
        STORYFLOW_GATEWAY_JWT_CURRENT_KEY_ID: 'staging-model-access-2026',
        STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: configJson.modelAccessSecret,
        STORYFLOW_SKILLS_MARKET_JWT_CURRENT_KEY_ID: 'staging-skills-market-2026',
        STORYFLOW_SKILLS_MARKET_JWT_CURRENT_SECRET: 'staging-skills-market-secret',
        STORYFLOW_TOOL_GATEWAY_JWT_CURRENT_KEY_ID: 'staging-tool-access-2026',
        STORYFLOW_TOOL_GATEWAY_JWT_PRIVATE_KEY: toolPrivatePem,
        STORYFLOW_GATEWAY_JWT_AUDIENCE: 'storyflow-model-gateway-staging',
        STORYFLOW_GATEWAY_JWT_ISSUER: 'storyflow-auth-broker-staging',
        STORYFLOW_TOOL_GATEWAY_JWT_AUDIENCE: 'storyflow-tool-gateway-staging',
        STORYFLOW_TOOL_GATEWAY_JWT_ISSUER: 'storyflow-auth-broker-staging',
        JUMENG_WALLET_BASE_URL: 'https://mock.staging.local',
        JUMENG_WALLET_INTERNAL_KEY: configJson.jumengInternalKey,
        JUMENG_WALLET_DEDUCTION_TYPE: 'storyflow_staging_test',
      },
      outboundService: mockOutbound,
    },
    {
      name: 'storyflow-model-gateway-staging',
      modules: true,
      script: modelScript,
      compatibilityDate: '2026-05-28',
      routes: ['model.staging.local/*'],
      bindings: {
        STORYFLOW_ACCESS_ENFORCEMENT: 'required',
        STORYFLOW_GATEWAY_JWT_CURRENT_KEY_ID: 'staging-model-access-2026',
        STORYFLOW_GATEWAY_JWT_CURRENT_SECRET: configJson.modelAccessSecret,
        STORYFLOW_GATEWAY_JWT_AUDIENCE: 'storyflow-model-gateway-staging',
        STORYFLOW_GATEWAY_JWT_ISSUER: 'storyflow-auth-broker-staging',
        NEWAPI_API_KEY: configJson.newApiKey,
        NEWAPI_UPSTREAM_BASE_URL: 'https://mock.staging.local',
      },
      serviceBindings: {
        ACCESS_AUTHORITY: { name: 'storyflow-auth-broker-staging', entrypoint: 'AccessAuthority' },
        BILLING_AUTHORITY: { name: 'storyflow-auth-broker-staging', entrypoint: 'BillingAuthority' },
      },
      queueProducers: { USAGE_RECORD_RETRY_QUEUE: 'storyflow-usage-record-retry-staging' },
      outboundService: mockOutbound,
    },
    {
      name: 'storyflow-tool-gateway-staging',
      modules: true,
      script: toolsScript,
      compatibilityDate: '2026-05-28',
      routes: ['tools.staging.local/*'],
      bindings: {
        STORYFLOW_ACCESS_ENFORCEMENT: 'required',
        STORYFLOW_TOOL_GATEWAY_JWT_CURRENT_KEY_ID: 'staging-tool-access-2026',
        STORYFLOW_TOOL_GATEWAY_JWT_CURRENT_PUBLIC_KEY: toolPublicPem,
        STORYFLOW_TOOL_GATEWAY_JWT_AUDIENCE: 'storyflow-tool-gateway-staging',
        STORYFLOW_TOOL_GATEWAY_JWT_ISSUER: 'storyflow-auth-broker-staging',
        ANYSEARCH_API_KEY: 'stg-anysearch-key',
        FIRECRAWL_API_KEY: 'stg-firecrawl-key',
        ANYSEARCH_UPSTREAM_URL: 'https://mock.staging.local/mock-tools/anysearch',
        FIRECRAWL_UPSTREAM_URL: 'https://mock.staging.local/mock-tools/firecrawl',
      },
      serviceBindings: {
        ACCESS_AUTHORITY: { name: 'storyflow-auth-broker-staging', entrypoint: 'AccessAuthority' },
      },
      ratelimits: {
        SEARCH_RATE_LIMITER: { namespace_id: '29001', simple: { limit: 60, period: 60 } },
        SCRAPE_RATE_LIMITER: { namespace_id: '29002', simple: { limit: 10, period: 60 } },
      },
      outboundService: mockOutbound,
    },
  ],
})

const db = await mf.getD1Database('ACCESS_DB', 'storyflow-auth-broker-staging')
for (const file of WORKER_MIGRATION_FILES) {
  const stmts = loadMigrationStatements(migrationsDir, file)
  if (stmts.length > 0) {
    await db.batch(stmts.map(sql => db.prepare(sql)))
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks)
}

async function writeWebResponse(res: ServerResponse, webRes: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {}
  webRes.headers.forEach((v, k) => {
    if (k.toLowerCase() === 'transfer-encoding') return
    headers[k] = v
  })
  const buf = Buffer.from(await webRes.arrayBuffer())
  res.writeHead(webRes.status, headers)
  res.end(buf)
}

function toHeaders(req: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || k.toLowerCase() === 'host') continue
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item)
    } else {
      headers.set(k, v)
    }
  }
  return headers
}

const server = createServer(async (req, res) => {
  try {
    const rawUrl = req.url || '/'
    const url = new URL(rawUrl, 'http://127.0.0.1')
    const method = req.method || 'GET'
    const bodyBuf = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req)

    // Local control endpoints for seeding D1, triggering crons, and querying D1 reconciliation snapshots
    if (url.pathname === '/__local/d1-query' && method === 'POST') {
      const payload = JSON.parse(bodyBuf?.toString('utf8') || '{}') as { sql: string; params?: unknown[] }
      const stmt = db.prepare(payload.sql)
      const bound = payload.params && payload.params.length > 0 ? stmt.bind(...payload.params) : stmt
      const result = await bound.all()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ results: result.results, meta: result.meta }))
      return
    }
    if (url.pathname === '/__local/d1-seed-users' && method === 'POST') {
      const payload = JSON.parse(bodyBuf?.toString('utf8') || '{}') as {
        users: Array<{ subject: string; sid: string; userId: number; name: string }>
      }
      const nowSec = Math.floor(Date.now() / 1000)
      const expSec = nowSec + 90 * 24 * 60 * 60
      const scopes = JSON.stringify(['model:chat', 'model:video', 'catalog:read', 'web:search', 'web:scrape', 'skills:read', 'skills:publish'])
      const BATCH = 100
      for (let i = 0; i < payload.users.length; i += BATCH) {
        const slice = payload.users.slice(i, i + BATCH)
        const stmts = []
        for (const u of slice) {
          stmts.push(db.prepare('INSERT INTO access_accounts(subject, scopes, updated_at) VALUES (?, ?, ?) ON CONFLICT(subject) DO NOTHING').bind(u.subject, scopes, nowSec))
          stmts.push(db.prepare('INSERT INTO access_sessions(sid, subject, authenticated_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(sid) DO NOTHING').bind(u.sid, u.subject, nowSec, expSec))
          stmts.push(db.prepare('INSERT INTO billing_wallets(subject) VALUES (?) ON CONFLICT(subject) DO NOTHING').bind(u.subject))
          stmts.push(db.prepare('INSERT INTO billing_jumeng_bindings(subject, user_id, name) VALUES (?, ?, ?) ON CONFLICT(subject) DO NOTHING').bind(u.subject, u.userId, u.name))
        }
        await db.batch(stmts)
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, seeded: payload.users.length }))
      return
    }
    if (url.pathname === '/__local/trigger-cron' && method === 'POST') {
      const target = url.searchParams.get('worker') || 'both'
      const results: Record<string, number> = {}
      if (target === 'model' || target === 'both') {
        const r = await mf.dispatchFetch('https://model.staging.local/cdn-cgi/handler/scheduled')
        results.model = r.status
      }
      if (target === 'broker' || target === 'both') {
        const r = await mf.dispatchFetch('https://auth.staging.local/cdn-cgi/handler/scheduled')
        results.broker = r.status
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, results }))
      return
    }

    // Route prefixes: /broker/* -> auth-broker-staging, /model/* -> model-gateway-staging, /mock/* -> mock-upstream
    if (url.pathname.startsWith('/broker/')) {
      const targetPath = url.pathname.slice('/broker'.length) + url.search
      const mfRes = await mf.dispatchFetch(`https://auth.staging.local${targetPath}`, {
        method,
        headers: toHeaders(req),
        ...(bodyBuf ? { body: bodyBuf } : {}),
      })
      await writeWebResponse(res, mfRes as unknown as Response)
      return
    }
    if (url.pathname.startsWith('/model/')) {
      const targetPath = url.pathname.slice('/model'.length) + url.search
      const mfRes = await mf.dispatchFetch(`https://model.staging.local${targetPath}`, {
        method,
        headers: toHeaders(req),
        ...(bodyBuf ? { body: bodyBuf } : {}),
      })
      await writeWebResponse(res, mfRes as unknown as Response)
      return
    }
    if (url.pathname.startsWith('/mock/')) {
      const targetPath = url.pathname.slice('/mock'.length) + url.search
      const stdReq = new Request(`https://mock.staging.local${targetPath}`, {
        method,
        headers: toHeaders(req),
        ...(bodyBuf ? { body: bodyBuf } : {}),
      })
      const mockRes = await handleStagingMockRequest(stdReq, mockAuthEnv, mockTransport)
      await writeWebResponse(res, mockRes)
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Unknown local staging route' }))
  } catch (error) {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
  }
})

await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
const address = server.address() as { port: number }
console.log(`LOCAL_STAGING_READY ${JSON.stringify({
  port: address.port,
  baseUrl: `http://127.0.0.1:${address.port}`,
  brokerUrl: `http://127.0.0.1:${address.port}/broker`,
  modelUrl: `http://127.0.0.1:${address.port}/model`,
  mockUrl: `http://127.0.0.1:${address.port}/mock`,
})}`)

const shutdown = async () => {
  server.close()
  await mf.dispose()
  process.exit(0)
}
process.on('SIGINT', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
