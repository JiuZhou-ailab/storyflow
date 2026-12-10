// input: Staging model-gateway, auth-broker, tool-gateway, and load-test control HTTP requests
// output: Controllable Mock NewAPI, Mock Jumeng, and authoritative conservation ledger
// pos: Runtime-agnostic mock core shared by Cloudflare Durable Object worker and local tests

export interface FaultConfig {
  /** 'instant' (0ms, for fast local tests) or 'realistic' (P50=80ms, P95=300ms, P99=1500ms). */
  newapiLatencyMode: 'instant' | 'realistic'
  newapiFixedDelayMs: number
  newapiErrorRate: number
  newapiErrorStatus: number
  receiptDelayMs: number
  jumengDelayMs: number
  jumengErrorRate: number
  jumengErrorStatus: number
  /** Number of upcoming pointDeduct calls that commit balance but drop HTTP response (simulating unknown). */
  jumengDropDeductRemaining: number
}

export interface SeedUserInput {
  userId: number
  nickName: string
  balance: number
  feishuUuid?: string
}

interface ReceiptRecord {
  requestId: string
  model: string
  isPaid: boolean
  costUnits: number
  expectedDuePoints: number
  readyAt: number
  fetchedCount: number
}

interface DebitRecord {
  requestId: string
  userId: number
  requestedAmount: number
  confirmedAmount: number
  status: 'confirmed' | 'insufficient' | 'dropped_after_commit'
  traceId?: string
  ts: number
}

export interface StagingLedgerSummary {
  totalModelRequests: number
  paidModelRequests: number
  freeModelRequests: number
  totalCostUnits: number
  paidCostUnits: number
  freeCostUnits: number
  expectedDuePoints: number
  receiptsIssued: number
  receiptsFetched: number
  jumengBalanceCalls: number
  jumengDeductCalls: number
  jumengConfirmedPoints: number
  jumengDroppedConfirmedPoints: number
  jumengInsufficientCalls: number
  duplicateDebitAttempts: number
  duplicateDebitRequestIds: string[]
  seededUsers: number
  faultConfig: FaultConfig
}

export interface StagingStateTransport {
  call<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T>
}

export interface StagingMockAuthConfig {
  STAGING_ADMIN_TOKEN?: string
  MOCK_NEWAPI_API_KEY?: string
  MOCK_JUMENG_INTERNAL_KEY?: string
  MOCK_TOOL_API_KEY?: string
}

const SCALE = 1_000_000_000n
const DEFAULT_FAULTS: FaultConfig = {
  newapiLatencyMode: 'instant',
  newapiFixedDelayMs: 0,
  newapiErrorRate: 0,
  newapiErrorStatus: 502,
  receiptDelayMs: 0,
  jumengDelayMs: 0,
  jumengErrorRate: 0,
  jumengErrorStatus: 503,
  jumengDropDeductRemaining: 0,
}

const APPROVED_STAGING_MODELS = [
  { id: 'gpt-5.6-sol', object: 'model' },
  { id: 'gpt-5.5', object: 'model' },
  { id: 'gemini-3.8-flash', object: 'model' },
  { id: 'claude-sonnet-5', object: 'model' },
  { id: 'deepseek-v4-flash', object: 'model' },
]

function isFreeModel(model: string): boolean {
  return model === 'deepseek-v4-flash'
}

function computeDuePoints(costUnits: number, isPaid: boolean): number {
  if (!isPaid) return 0
  const units = BigInt(costUnits)
  if (units < SCALE) return 0
  const half = (units + 1n) / 2n
  return Number((half + SCALE - 1n) / SCALE)
}

function formatCostFromUnits(costUnits: number): string {
  const whole = Math.floor(costUnits / 1_000_000_000)
  const frac = costUnits % 1_000_000_000
  if (frac === 0) return `💎${whole}`
  return `💎${whole}.${String(frac).padStart(9, '0').replace(/0+$/, '')}`
}

function sampleNewapiLatencyMs(faults: FaultConfig): number {
  if (faults.newapiFixedDelayMs > 0) return faults.newapiFixedDelayMs
  if (faults.newapiLatencyMode !== 'realistic') return 0
  const r = Math.random()
  if (r < 0.50) return 30 + Math.round(r * 100) // P50 ~ 80ms
  if (r < 0.95) return 80 + Math.round(((r - 0.50) / 0.45) * 220) // P95 ~ 300ms
  if (r < 0.99) return 300 + Math.round(((r - 0.95) / 0.04) * 1200) // P99 ~ 1.5s
  return 1500 + Math.round(((r - 0.99) / 0.01) * 1000)
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise(resolve => setTimeout(resolve, ms))
}

function readBearer(header: string | null): string | null {
  if (!header) return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match?.[1]?.trim() || null
}

function extractGeminiModel(pathname: string): string | null {
  const match = /^\/v1beta\/models\/([A-Za-z0-9._-]+):(?:generateContent|streamGenerateContent)$/.exec(pathname)
  return match?.[1] ?? null
}

export class StagingMockStore {
  faults: FaultConfig = { ...DEFAULT_FAULTS }
  usersById = new Map<number, { userId: number; nickName: string; balance: number; feishuUuid?: string }>()
  usersByFeishu = new Map<string, number>()
  receipts = new Map<string, ReceiptRecord>()
  debits = new Map<string, DebitRecord>()
  duplicateDebitRequestIds: string[] = []
  totalModelRequests = 0
  paidModelRequests = 0
  freeModelRequests = 0
  totalCostUnits = 0
  paidCostUnits = 0
  freeCostUnits = 0
  expectedDuePoints = 0
  receiptsFetched = 0
  jumengBalanceCalls = 0
  jumengDeductCalls = 0
  jumengConfirmedPoints = 0
  jumengDroppedConfirmedPoints = 0
  jumengInsufficientCalls = 0
  private seq = 0

  reset(): void {
    this.faults = { ...DEFAULT_FAULTS }
    this.usersById.clear()
    this.usersByFeishu.clear()
    this.receipts.clear()
    this.debits.clear()
    this.duplicateDebitRequestIds = []
    this.totalModelRequests = 0
    this.paidModelRequests = 0
    this.freeModelRequests = 0
    this.totalCostUnits = 0
    this.paidCostUnits = 0
    this.freeCostUnits = 0
    this.expectedDuePoints = 0
    this.receiptsFetched = 0
    this.jumengBalanceCalls = 0
    this.jumengDeductCalls = 0
    this.jumengConfirmedPoints = 0
    this.jumengDroppedConfirmedPoints = 0
    this.jumengInsufficientCalls = 0
    this.seq = 0
  }

  seedUsers(users: SeedUserInput[]): number {
    for (const user of users) {
      this.usersById.set(user.userId, { ...user })
      if (user.feishuUuid) this.usersByFeishu.set(user.feishuUuid, user.userId)
    }
    return this.usersById.size
  }

  updateFaults(patch: Partial<FaultConfig>): FaultConfig {
    this.faults = { ...this.faults, ...patch }
    return { ...this.faults }
  }

  issueModelReceipt(model: string, nowMs = Date.now(), overrideCostUnits?: number): { requestId: string; costUnits: number } {
    this.seq++
    const requestId = `stg-${nowMs.toString(36)}-${this.seq.toString(36)}`
    const isPaid = !isFreeModel(model)
    const defaultCostUnits = isPaid
      ? ((this.seq % 4) + 1) * 1_000_000_000 + (this.seq % 3 === 0 ? 500_000_000 : 0)
      : 1_000_000_000
    const costUnits = overrideCostUnits ?? defaultCostUnits
    const expectedDuePoints = computeDuePoints(costUnits, isPaid)

    this.totalModelRequests++
    this.totalCostUnits += costUnits
    if (isPaid) {
      this.paidModelRequests++
      this.paidCostUnits += costUnits
      this.expectedDuePoints += expectedDuePoints
    } else {
      this.freeModelRequests++
      this.freeCostUnits += costUnits
    }
    this.receipts.set(requestId, {
      requestId,
      model,
      isPaid,
      costUnits,
      expectedDuePoints,
      readyAt: nowMs + this.faults.receiptDelayMs,
      fetchedCount: 0,
    })
    return { requestId, costUnits }
  }

  fetchReceipt(requestId: string, nowMs = Date.now()): { ready: boolean; receipt?: Record<string, unknown> } {
    const rec = this.receipts.get(requestId)
    if (!rec || nowMs < rec.readyAt) return { ready: false }
    if (rec.fetchedCount === 0) this.receiptsFetched++
    rec.fetchedCount++
    return {
      ready: true,
      receipt: {
        success: true,
        data: {
          request_id: rec.requestId,
          model: rec.model,
          formatted_cost: formatCostFromUnits(rec.costUnits),
          cost_currency: 'JM_POINT',
        },
      },
    }
  }

  findJumengUser(feishuUuid: string): { userId: number; nickName: string; balance: number } | null {
    const uid = this.usersByFeishu.get(feishuUuid)
    if (uid === undefined) return null
    const user = this.usersById.get(uid)
    return user ? { userId: user.userId, nickName: user.nickName, balance: user.balance } : null
  }

  getJumengBalance(userId: number): number | null {
    this.jumengBalanceCalls++
    const user = this.usersById.get(userId)
    return user ? user.balance : null
  }

  deductJumeng(userId: number, amount: number, requestId: string, nowMs = Date.now()): {
    kind: 'confirmed' | 'insufficient' | 'dropped_after_commit' | 'not_found'
    amount?: number
    balance?: number
    traceId?: string
  } {
    this.jumengDeductCalls++
    if (this.debits.has(requestId)) {
      this.duplicateDebitRequestIds.push(requestId)
    }
    const user = this.usersById.get(userId)
    if (!user) return { kind: 'not_found' }
    if (user.balance <= 0) {
      this.jumengInsufficientCalls++
      this.debits.set(requestId, { requestId, userId, requestedAmount: amount, confirmedAmount: 0, status: 'insufficient', ts: nowMs })
      return { kind: 'insufficient' }
    }
    const deducted = Math.min(amount, user.balance)
    user.balance -= deducted
    const traceId = `stg-trace-${requestId}`
    if (this.faults.jumengDropDeductRemaining > 0) {
      this.faults.jumengDropDeductRemaining--
      this.jumengDroppedConfirmedPoints += deducted
      this.debits.set(requestId, { requestId, userId, requestedAmount: amount, confirmedAmount: deducted, status: 'dropped_after_commit', traceId, ts: nowMs })
      return { kind: 'dropped_after_commit', amount: deducted, balance: user.balance, traceId }
    }
    this.jumengConfirmedPoints += deducted
    this.debits.set(requestId, { requestId, userId, requestedAmount: amount, confirmedAmount: deducted, status: 'confirmed', traceId, ts: nowMs })
    return { kind: 'confirmed', amount: deducted, balance: user.balance, traceId }
  }

  getLedger(): StagingLedgerSummary {
    return {
      totalModelRequests: this.totalModelRequests,
      paidModelRequests: this.paidModelRequests,
      freeModelRequests: this.freeModelRequests,
      totalCostUnits: this.totalCostUnits,
      paidCostUnits: this.paidCostUnits,
      freeCostUnits: this.freeCostUnits,
      expectedDuePoints: this.expectedDuePoints,
      receiptsIssued: this.receipts.size,
      receiptsFetched: this.receiptsFetched,
      jumengBalanceCalls: this.jumengBalanceCalls,
      jumengDeductCalls: this.jumengDeductCalls,
      jumengConfirmedPoints: this.jumengConfirmedPoints,
      jumengDroppedConfirmedPoints: this.jumengDroppedConfirmedPoints,
      jumengInsufficientCalls: this.jumengInsufficientCalls,
      duplicateDebitAttempts: this.duplicateDebitRequestIds.length,
      duplicateDebitRequestIds: [...this.duplicateDebitRequestIds],
      seededUsers: this.usersById.size,
      faultConfig: { ...this.faults },
    }
  }

  handleInternal(path: string, method: 'GET' | 'POST', body?: unknown): unknown {
    if (path === '/reset' && method === 'POST') { this.reset(); return { ok: true } }
    if (path === '/seed' && method === 'POST') {
      const total = this.seedUsers((body as { users?: SeedUserInput[] })?.users ?? [])
      return { ok: true, seededUsers: total }
    }
    if (path === '/fault' && method === 'POST') return { ok: true, faultConfig: this.updateFaults(body as Partial<FaultConfig>) }
    if (path === '/fault' && method === 'GET') return { ...this.faults }
    if (path === '/ledger' && method === 'GET') return this.getLedger()
    if (path === '/issue-receipt' && method === 'POST') {
      const input = body as { model: string; costUnits?: number }
      return { ...this.issueModelReceipt(input.model, Date.now(), input.costUnits), faultConfig: { ...this.faults } }
    }
    if (path === '/fetch-receipt' && method === 'POST') {
      return this.fetchReceipt((body as { requestId: string }).requestId, Date.now())
    }
    if (path === '/jumeng/find' && method === 'POST') {
      return { user: this.findJumengUser((body as { feishuUuid: string }).feishuUuid), faultConfig: { ...this.faults } }
    }
    if (path === '/jumeng/balance' && method === 'POST') {
      return { balance: this.getJumengBalance((body as { userId: number }).userId), faultConfig: { ...this.faults } }
    }
    if (path === '/jumeng/deduct' && method === 'POST') {
      const input = body as { userId: number; amount: number; requestId: string }
      return { result: this.deductJumeng(input.userId, input.amount, input.requestId, Date.now()), faultConfig: { ...this.faults } }
    }
    return null
  }
}

export function createInMemoryStateTransport(store: StagingMockStore): StagingStateTransport {
  return {
    async call<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
      const result = store.handleInternal(path, method, body)
      if (result === null) throw new Error(`Unknown staging state path: ${method} ${path}`)
      return result as T
    },
  }
}

export async function handleStagingMockRequest(
  request: Request,
  env: StagingMockAuthConfig,
  transport: StagingStateTransport,
): Promise<Response> {
  const url = new URL(request.url)

  if (url.pathname === '/health' || url.pathname === '/ready') {
    return Response.json({ status: 'ok', service: 'storyflow-staging-mock-upstream' })
  }

  if (url.pathname.startsWith('/__staging/')) {
    const adminToken = env.STAGING_ADMIN_TOKEN?.trim()
    if (!adminToken) return Response.json({ error: 'STAGING_ADMIN_TOKEN is not configured' }, { status: 503 })
    if (readBearer(request.headers.get('authorization')) !== adminToken) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const sub = url.pathname.slice('/__staging'.length)
    if (sub === '/reset' && request.method === 'POST') return Response.json(await transport.call('/reset', 'POST'))
    if (sub === '/seed' && request.method === 'POST') return Response.json(await transport.call('/seed', 'POST', await request.json()))
    if (sub === '/fault' && request.method === 'POST') return Response.json(await transport.call('/fault', 'POST', await request.json()))
    if (sub === '/ledger' && request.method === 'GET') return Response.json(await transport.call('/ledger', 'GET'))
    return Response.json({ error: 'Unknown staging control endpoint' }, { status: 404 })
  }

  if (
    url.pathname === '/user/internal/getUserBalanceByMobile'
    || url.pathname === '/storyboard/internal/pointBalance'
    || url.pathname === '/storyboard/internal/pointDeduct'
  ) {
    const expectedKey = env.MOCK_JUMENG_INTERNAL_KEY?.trim()
    if (expectedKey && request.headers.get('x-internal-key') !== expectedKey) {
      return Response.json({ code: 401, msg: 'invalid internal key' }, { status: 401 })
    }
    const faults = await transport.call<FaultConfig>('/fault', 'GET')
    if (faults.jumengDelayMs > 0) await sleep(faults.jumengDelayMs)
    if (faults.jumengErrorRate > 0 && Math.random() < faults.jumengErrorRate) {
      return Response.json({ code: 500, msg: 'simulated jumeng outage' }, { status: faults.jumengErrorStatus || 503 })
    }

    const body = await request.json() as Record<string, unknown>
    if (url.pathname === '/user/internal/getUserBalanceByMobile') {
      const { user } = await transport.call<{ user: { userId: number; nickName: string; balance: number } | null }>(
        '/jumeng/find', 'POST', { feishuUuid: String(body.feishuUuid ?? '') },
      )
      if (!user) return Response.json({ code: 1, msg: '用户不存在' })
      return Response.json({ code: '0', result: { userId: user.userId, nickName: user.nickName, balance: user.balance } })
    }
    if (url.pathname === '/storyboard/internal/pointBalance') {
      const userId = Number(body.userId)
      const { balance } = await transport.call<{ balance: number | null }>('/jumeng/balance', 'POST', { userId })
      if (balance === null) return Response.json({ code: 500, msg: 'user not found' }, { status: 404 })
      return Response.json({ code: '0', result: { userId, balance } })
    }
    const userId = Number(body.userId)
    const amount = Number(body.amount)
    const requestId = String(body.requestId ?? '')
    const { result } = await transport.call<{
      result: { kind: 'confirmed' | 'insufficient' | 'dropped_after_commit' | 'not_found'; amount?: number; balance?: number; traceId?: string }
    }>('/jumeng/deduct', 'POST', { userId, amount, requestId })
    if (result.kind === 'not_found') return Response.json({ code: 500, msg: 'user not found' }, { status: 404 })
    if (result.kind === 'insufficient') return Response.json({ code: '500', msg: 'point balance is insufficient' })
    if (result.kind === 'dropped_after_commit') {
      return Response.json({ code: 502, msg: 'simulated dropped reply after commit' }, { status: 502 })
    }
    return Response.json({
      code: '0',
      result: { userId, amount: result.amount, balance: result.balance, operation: 'deduct' },
      traceId: result.traceId,
    })
  }

  const expectedNewApiKey = env.MOCK_NEWAPI_API_KEY?.trim()
  const geminiModel = extractGeminiModel(url.pathname)
  const providedNewApiKey = geminiModel
    ? request.headers.get('x-goog-api-key') ?? readBearer(request.headers.get('authorization'))
    : url.pathname === '/v1/messages'
      ? request.headers.get('x-api-key') ?? readBearer(request.headers.get('authorization'))
      : readBearer(request.headers.get('authorization'))
  if (expectedNewApiKey && providedNewApiKey !== expectedNewApiKey) {
    return Response.json({ error: 'Invalid mock NewAPI key' }, { status: 401 })
  }

  if (url.pathname === '/v1/models' && request.method === 'GET') {
    return Response.json({ object: 'list', data: APPROVED_STAGING_MODELS })
  }

  if (url.pathname.startsWith('/v1/chat/completions/usage/') && request.method === 'GET') {
    const requestId = url.pathname.slice('/v1/chat/completions/usage/'.length)
    const reply = await transport.call<{ ready: boolean; receipt?: Record<string, unknown> }>('/fetch-receipt', 'POST', { requestId })
    if (!reply.ready || !reply.receipt) return Response.json({ success: false, message: 'receipt not ready' }, { status: 404 })
    return Response.json(reply.receipt)
  }

  if (
    request.method === 'POST'
    && (url.pathname === '/v1/responses' || url.pathname === '/v1/chat/completions' || url.pathname === '/v1/messages' || geminiModel)
  ) {
    const faults = await transport.call<FaultConfig>('/fault', 'GET')
    const latencyMs = sampleNewapiLatencyMs(faults)
    if (latencyMs > 0) await sleep(latencyMs)
    if (faults.newapiErrorRate > 0 && Math.random() < faults.newapiErrorRate) {
      return Response.json({ error: { message: 'simulated upstream error', code: 'upstream_overloaded' } }, { status: faults.newapiErrorStatus || 502 })
    }
    let model = geminiModel ?? 'gpt-5.6-sol'
    if (!geminiModel) {
      try {
        const body = await request.json() as { model?: unknown }
        if (typeof body.model === 'string' && body.model.trim()) model = body.model.trim()
      } catch {
        // Ignore malformed body in mock
      }
    }
    const { requestId } = await transport.call<{ requestId: string; costUnits: number }>('/issue-receipt', 'POST', { model })
    const headers = {
      'x-oneapi-request-id': requestId,
      'cf-ray': `${requestId}-NRT`,
    }
    if (geminiModel) {
      return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] } }] }, { headers })
    }
    if (url.pathname === '/v1/messages') {
      return Response.json({ id: requestId, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'OK' }] }, { headers })
    }
    if (url.pathname === '/v1/chat/completions') {
      return Response.json({
        id: requestId,
        object: 'chat.completion',
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      }, { headers })
    }
    return Response.json({
      id: requestId,
      object: 'response',
      model,
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }],
    }, { headers })
  }

  if (url.pathname === '/mock-tools/anysearch' && request.method === 'POST') {
    return Response.json({ result: { content: [{ type: 'text', text: 'Staging mock search result' }] } })
  }
  if (url.pathname === '/mock-tools/firecrawl' && request.method === 'POST') {
    return Response.json({ success: true, data: { markdown: '# Staging Mock Scrape', metadata: { title: 'Staging' } } })
  }

  return Response.json({ error: 'Unknown staging mock route' }, { status: 404 })
}
