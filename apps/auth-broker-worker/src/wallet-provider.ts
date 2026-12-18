import { writeBackendMetric, type BackendMetricOutcome, type MetricsEnv } from '../../../packages/shared/src/backend-metrics'

export const WALLET_TIMEOUT_MS = 10_000

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface WalletProviderEnv extends MetricsEnv {
  JUMENG_WALLET_BASE_URL?: string
  JUMENG_WALLET_INTERNAL_KEY?: string
  JUMENG_WALLET_DEDUCTION_TYPE?: string
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

function codeIs(body: Record<string, unknown>, code: number): boolean {
  return body.code === code || body.code === String(code)
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function classifyProviderError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'timeout'
    return error.message.slice(0, 64)
  }
  return 'unknown_error'
}

export class JumengBalanceError extends Error {
  readonly reason: 'jumeng_timeout' | 'jumeng_http' | 'jumeng_invalid_response' | 'other'

  constructor(error: unknown, readonly httpStatus: number) {
    super('Jumeng balance unavailable', { cause: error })
    const name = object(error)?.name
    if (name === 'TimeoutError' || name === 'AbortError') {
      this.reason = 'jumeng_timeout'
    } else if (Number.isInteger(httpStatus) && httpStatus >= 300 && httpStatus <= 599) {
      this.reason = 'jumeng_http'
    } else if (error instanceof SyntaxError || (httpStatus >= 200 && httpStatus < 300)) {
      this.reason = 'jumeng_invalid_response'
    } else {
      this.reason = 'other'
    }
  }
}

export function walletProvider(env: WalletProviderEnv, fetchImpl: FetchLike = fetch) {
  const key = env.JUMENG_WALLET_INTERNAL_KEY?.trim()
  const deductionType = env.JUMENG_WALLET_DEDUCTION_TYPE?.trim()
  let url: URL
  try { url = new URL(env.JUMENG_WALLET_BASE_URL ?? '') } catch { return null }
  if (!key || !deductionType
    || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null
  const base = url.toString().replace(/\/+$/, '')

  function emitJumengMetric(
    op: 'findUser' | 'pointBalance' | 'pointDeduct',
    startedAt: number,
    outcome: BackendMetricOutcome,
    httpStatus: number,
    details: { subject?: string; errorCode?: string; points?: number; requestedPoints?: number } = {},
  ): void {
    const durationMs = Math.max(0, Date.now() - startedAt)
    writeBackendMetric(env.METRICS, {
      event: 'jumeng_api',
      service: 'auth-broker',
      outcome,
      subject: details.subject,
      modelOrOp: op,
      routeOrKind: op,
      errorCode: details.errorCode,
      stageOrUpstreamStatus: httpStatus ? String(httpStatus) : '',
      totalMs: durationMs,
      httpStatus,
      providerMs: durationMs,
      points: details.points,
      secondaryCountOrFlag: details.requestedPoints,
    })
  }

  async function post(path: string, payload: Record<string, string | number>): Promise<{ body: Record<string, unknown>; status: number }> {
    const response = await fetchImpl(base + path, {
      method: 'POST',
      headers: { 'x-internal-key': key!, 'content-type': 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(WALLET_TIMEOUT_MS),
      body: JSON.stringify(payload),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Object.assign(new Error('Jumeng wallet unavailable'), { httpStatus: response.status })
    }
    const body = object(await response.json())
    if (!body) throw Object.assign(new Error('Jumeng wallet unavailable'), { httpStatus: response.status })
    return { body, status: response.status }
  }

  return {
    async findUser(feishuUnionId: string, subject?: string) {
      const startedAt = Date.now()
      let status = 0
      try {
        const reply = await post('/user/internal/getUserBalanceByMobile', { feishuUuid: feishuUnionId })
        status = reply.status
        const body = reply.body
        if (codeIs(body, 1) && body.msg === '用户不存在') {
          emitJumengMetric('findUser', startedAt, 'not_found', status, { subject })
          return null
        }
        const result = object(body.result) ?? body
        const account = object(result.item) ?? result
        if ((body.code !== undefined && !codeIs(body, 0)) || !integer(account.userId) || account.userId <= 0
          || typeof account.nickName !== 'string' || !integer(account.balance) || account.balance < 0) {
          throw Object.assign(new Error('Unverified Jumeng account'), { httpStatus: status })
        }
        emitJumengMetric('findUser', startedAt, 'ok', status, { subject })
        return { userId: account.userId, name: account.nickName }
      } catch (error) {
        const httpStatus = typeof (error as { httpStatus?: unknown })?.httpStatus === 'number'
          ? (error as { httpStatus: number }).httpStatus : status
        emitJumengMetric('findUser', startedAt, 'unavailable', httpStatus, { subject, errorCode: classifyProviderError(error) })
        throw error
      }
    },
    async balance(userId: number, subject?: string) {
      const startedAt = Date.now()
      let status = 0
      try {
        const reply = await post('/storyboard/internal/pointBalance', { userId })
        status = reply.status
        const body = reply.body
        const result = object(body.result)
        if (!codeIs(body, 0) || !result || result.userId !== userId || !integer(result.balance) || result.balance < 0) {
          throw Object.assign(new Error('Unverified Jumeng balance'), { httpStatus: status })
        }
        emitJumengMetric('pointBalance', startedAt, 'ok', status, { subject })
        return result.balance
      } catch (error) {
        const httpStatus = typeof (error as { httpStatus?: unknown })?.httpStatus === 'number'
          ? (error as { httpStatus: number }).httpStatus : status
        const failure = new JumengBalanceError(error, httpStatus)
        emitJumengMetric('pointBalance', startedAt, 'unavailable', httpStatus, { subject, errorCode: failure.reason })
        throw failure
      }
    },
    async deduct(userId: number, amount: number, requestId: string, subject?: string) {
      const startedAt = Date.now()
      let status = 0
      try {
        const reply = await post('/storyboard/internal/pointDeduct', { userId, amount, requestId, deductionType: deductionType! })
        status = reply.status
        const body = reply.body
        if (codeIs(body, 500) && body.msg === 'point balance is insufficient') {
          emitJumengMetric('pointDeduct', startedAt, 'insufficient', status, { subject, requestedPoints: amount })
          return { status: 'insufficient' as const }
        }
        const result = object(body.result)
        // 剧梦 2026-12-16 起扣点成功的正文不再带 traceId，成功只按业务字段判定。正文有 traceId 才记；
        // 响应头里的编号可能被多笔共用，不写入唯一的 trace_id 列。缺回执号时按我方 requestId 对账，绝不重放。
        const traceId = nonEmptyString(body.traceId)
        if (!codeIs(body, 0) || !result || result.operation !== 'deduct' || !integer(result.amount)
          || result.amount <= 0 || result.amount > amount || (result.userId !== undefined && result.userId !== userId)) {
          throw Object.assign(new Error('Unverified Jumeng debit'), { httpStatus: status })
        }
        const balance = integer(result.balance) && result.balance >= 0 ? result.balance : null
        emitJumengMetric('pointDeduct', startedAt, 'ok', status, { subject, points: result.amount, requestedPoints: amount })
        return { status: 'confirmed' as const, amount: result.amount, balance, traceId }
      } catch (error) {
        const httpStatus = typeof (error as { httpStatus?: unknown })?.httpStatus === 'number'
          ? (error as { httpStatus: number }).httpStatus : status
        emitJumengMetric('pointDeduct', startedAt, 'unavailable', httpStatus, { subject, requestedPoints: amount, errorCode: classifyProviderError(error) })
        throw error
      }
    },
  }
}
