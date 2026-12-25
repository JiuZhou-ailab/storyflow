import { expect, it, spyOn } from 'bun:test'
import { Bot } from 'grammy'
import * as lark from '@larksuiteoapi/node-sdk'
import { TelegramAdapter } from '../adapters/telegram'
import { LarkAdapter } from '../adapters/lark'
import { boundedAdapter, classifyError, OutboundTimeout } from '../outbound-request'

it('aborts the fetch started by grammY when an edit times out', async () => {
  let aborted = false
  const bot = new Bot('test', {
    client: {
      fetch: async (_: unknown, init?: RequestInit) => new Promise<never>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true
          reject(new Error('aborted'))
        })
      }),
    },
  })
  const adapter = new TelegramAdapter()
  Object.assign(adapter, { bot })
  await expect(boundedAdapter(adapter, 50).editMessage('1', '2', 'answer'))
    .rejects.toBeInstanceOf(OutboundTimeout)
  expect(aborted).toBe(true)
})

it('uses Feishu x-ogw-ratelimit-reset for bounded retry waits', () => {
  for (const [seconds, expected] of [[1, 1000], [5, 5000], [12, 12000]] as const) {
    const outcome = classifyError({
      response: { status: 429, headers: { 'x-ogw-ratelimit-reset': String(seconds) } },
    })
    expect(outcome).toEqual({ kind: 'rate-limited', retryAfterMs: expected })
  }
})

it('aborts only the timed-out Lark HTTP request', async () => {
  const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
  const token = spyOn(lark.defaultHttpInstance, 'post').mockResolvedValue({
    tenant_access_token: 'fake', expire: 3600,
  })
  const create = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(() => new Promise<never>(() => {}))
  try {
    const adapter = new LarkAdapter()
    await adapter.initialize({
      token: JSON.stringify({ appId: 'test-deadline', appSecret: 'fake', domain: 'feishu' }),
    })
    await expect(boundedAdapter(adapter, 50).sendText('chat', 'answer')).rejects.toBeInstanceOf(OutboundTimeout)
    const signal = create.mock.calls[0]?.[0].signal
    expect(signal?.aborted).toBe(true)
    expect(token.mock.calls[0]?.[2]?.signal?.aborted).toBe(false)
    await adapter.destroy()
  } finally {
    create.mockRestore()
    token.mockRestore()
    start.mockRestore()
  }
})

for (const patch of ['slow', 'timeout', 'failure']) {
  it(`budgets Lark token, create, patch (${patch}), upload and file message separately`, async () => {
    const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
    // The SDK's Axios interceptor returns the response body, not AxiosResponse.
    const transport: {
      post: (url: string) => Promise<unknown>
      request: (opts: { method?: string; url?: string }) => Promise<unknown>
    } = lark.defaultHttpInstance
    const token = spyOn(transport, 'post').mockImplementation(async () => {
      await Bun.sleep(70)
      return { tenant_access_token: 'fake', expire: 3600 }
    })
    const calls: string[] = []
    const http = spyOn(transport, 'request').mockImplementation(async opts => {
      const method = String(opts.method).toLowerCase()
      calls.push(method)
      if (method === 'patch') {
        if (patch === 'timeout') return new Promise<never>(() => {})
        if (patch === 'failure') throw new Error('patch failed')
      }
      await Bun.sleep(70)
      if (opts.url?.endsWith('/files')) return { code: 0, data: { file_key: 'file' } }
      return { code: 0, data: { message_id: 'msg' } }
    })
    const adapter = new LarkAdapter()
    try {
      await adapter.initialize({
        token: JSON.stringify({ appId: 'test-' + patch, appSecret: 'fake', domain: 'feishu' }),
      })
      const outbound = boundedAdapter(adapter, 120)
      const card = await outbound.sendButtons('chat', 'plan', [{ id: 'accept', label: 'Accept' }])
      expect(card.messageId).toBe('msg')
      const file = await outbound.sendFile('chat', Buffer.from('plan'), 'plan.md')
      expect(file.messageId).toBe('msg')
      expect(token).toHaveBeenCalledTimes(1)
      expect(calls).toEqual(['post', 'patch', 'post', 'post'])
    } finally {
      await adapter.destroy()
      http.mockRestore()
      token.mockRestore()
      start.mockRestore()
    }
  })
}
