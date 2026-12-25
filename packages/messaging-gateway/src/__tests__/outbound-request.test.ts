import { expect, it, spyOn } from 'bun:test'
import { Bot } from 'grammy'
import * as lark from '@larksuiteoapi/node-sdk'
import { TelegramAdapter } from '../adapters/telegram'
import { LarkAdapter } from '../adapters/lark'
import { boundedAdapter, classifyError, OutboundTimeout } from '../outbound-request'
import { Renderer } from '../renderer'
import { DEFAULT_BINDING_CONFIG } from '../types'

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
      return { code: 0, data: { message_id: 'msg' } } as never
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

function larkRateLimit(seconds: number): Error {
  return Object.assign(new Error('rate limited'), {
    response: {
      status: 429,
      headers: { 'x-ogw-ratelimit-reset': String(seconds) },
    },
  })
}

// Regression: a8840387 only checked classifyError. These cases exercise the
// SDK client, LarkAdapter, and simulated Feishu transport together.
it('waits on Feishu rate-limit windows for Lark sends', async () => {
  for (const seconds of [1, 5, 12]) {
    const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
    const token = spyOn(lark.defaultHttpInstance, 'post').mockResolvedValue({
      tenant_access_token: 'fake', expire: 3600,
    })
    let calls = 0
    const request = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(async () => {
      calls++
      if (calls === 1) throw larkRateLimit(seconds)
      return { code: 0, data: { message_id: 'msg' } } as never
    })
    const adapter = new LarkAdapter()
    try {
      await adapter.initialize({
        token: JSON.stringify({ appId: `test-send-${seconds}`, appSecret: 'fake', domain: 'feishu' }),
      })
      const began = performance.now()
      const send = boundedAdapter(adapter, 10_000).sendText('chat', 'answer')
      if (seconds > 10) {
        await expect(send).rejects.toBeDefined()
        expect(calls).toBe(1)
      } else {
        await send
        expect(performance.now() - began).toBeGreaterThanOrEqual(seconds * 1000 - 100)
        expect(calls).toBe(2)
      }
    } finally {
      await adapter.destroy()
      request.mockRestore()
      token.mockRestore()
      start.mockRestore()
    }
  }
}, 20_000)

// Regression: a8840387 did not run the Feishu header through final edit
// delivery. Renderer owns the one allowed edit retry, so this covers that
// path with the real LarkAdapter and SDK-shaped 429 response.
it('waits on Feishu rate-limit windows for Lark final edits', async () => {
  for (const seconds of [1, 5, 12]) {
    const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
    const token = spyOn(lark.defaultHttpInstance, 'post').mockResolvedValue({
      tenant_access_token: 'fake', expire: 3600,
    })
    let calls = 0
    const request = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(async () => {
      calls++
      if (calls === 2) throw larkRateLimit(seconds)
      return (calls === 1
        ? { code: 0, data: { message_id: 'msg' } }
        : { code: 0 }) as never
    })
    const adapter = new LarkAdapter()
    try {
      await adapter.initialize({
        token: JSON.stringify({ appId: `test-edit-${seconds}`, appSecret: 'fake', domain: 'feishu' }),
      })
      const renderer = new Renderer()
      const binding = {
        id: `bind-${seconds}`,
        workspaceId: 'ws',
        sessionId: 'session',
        platform: 'lark' as const,
        channelId: 'chat',
        enabled: true,
        createdAt: Date.now(),
        config: { ...DEFAULT_BINDING_CONFIG, responseMode: 'streaming' as const },
      }
      await renderer.handle({ type: 'text_delta', sessionId: 'session', delta: 'answer' }, binding, adapter)
      const began = performance.now()
      const edit = renderer.handle({
        type: 'text_complete', sessionId: 'session', text: 'answer', isIntermediate: false,
      }, binding, adapter)
      if (seconds > 10) {
        await expect(edit).rejects.toBeDefined()
        expect(calls).toBe(2)
      } else {
        await edit
        expect(performance.now() - began).toBeGreaterThanOrEqual(seconds * 1000 - 100)
        expect(calls).toBe(3)
      }
    } finally {
      await adapter.destroy()
      request.mockRestore()
      token.mockRestore()
      start.mockRestore()
    }
  }
}, 20_000)
