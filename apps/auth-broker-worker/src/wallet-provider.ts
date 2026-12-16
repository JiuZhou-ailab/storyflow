export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface WalletProviderEnv {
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

export function walletProvider(env: WalletProviderEnv, fetchImpl: FetchLike = fetch) {
  const key = env.JUMENG_WALLET_INTERNAL_KEY?.trim()
  const deductionType = env.JUMENG_WALLET_DEDUCTION_TYPE?.trim()
  let url: URL
  try { url = new URL(env.JUMENG_WALLET_BASE_URL ?? '') } catch { return null }
  if (!key || !deductionType
    || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null
  const base = url.toString().replace(/\/+$/, '')

  async function post(path: string, payload: Record<string, string | number>) {
    const response = await fetchImpl(base + path, {
      method: 'POST',
      headers: { 'x-internal-key': key!, 'content-type': 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(6500),
      body: JSON.stringify(payload),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Jumeng wallet unavailable')
    }
    const body = object(await response.json())
    if (!body) throw new Error('Jumeng wallet unavailable')
    return body
  }

  return {
    async findUser(feishuUnionId: string) {
      const body = await post('/user/internal/getUserBalanceByMobile', { feishuUuid: feishuUnionId })
      if (codeIs(body, 1) && body.msg === '用户不存在') return null
      const result = object(body.result) ?? body
      const account = object(result.item) ?? result
      if ((body.code !== undefined && !codeIs(body, 0)) || !integer(account.userId) || account.userId <= 0
        || typeof account.nickName !== 'string' || !integer(account.balance) || account.balance < 0) {
        throw new Error('Unverified Jumeng account')
      }
      return { userId: account.userId, name: account.nickName }
    },
    async balance(userId: number) {
      const body = await post('/storyboard/internal/pointBalance', { userId })
      const result = object(body.result)
      if (!codeIs(body, 0) || !result || result.userId !== userId || !integer(result.balance) || result.balance < 0) {
        throw new Error('Unverified Jumeng balance')
      }
      return result.balance
    },
    async deduct(userId: number, amount: number, requestId: string) {
      const body = await post('/storyboard/internal/pointDeduct', { userId, amount, requestId, deductionType: deductionType! })
      if (codeIs(body, 500) && body.msg === 'point balance is insufficient') return { status: 'insufficient' as const }
      const result = object(body.result)
      // 剧梦 2026-12-16 起扣点成功的正文不再带 traceId，成功只按业务字段判定。正文有 traceId 才记；
      // 响应头里的编号可能被多笔共用，不写入唯一的 trace_id 列。缺回执号时按我方 requestId 对账，绝不重放。
      const traceId = nonEmptyString(body.traceId)
      if (!codeIs(body, 0) || !result || result.operation !== 'deduct' || !integer(result.amount)
        || result.amount <= 0 || result.amount > amount || (result.userId !== undefined && result.userId !== userId)) {
        throw new Error('Unverified Jumeng debit')
      }
      const balance = integer(result.balance) && result.balance >= 0 ? result.balance : null
      return { status: 'confirmed' as const, amount: result.amount, balance, traceId }
    },
  }
}
