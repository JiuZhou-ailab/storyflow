import { expect, it, spyOn } from 'bun:test'
import { Bot } from 'grammy'
import * as lark from '@larksuiteoapi/node-sdk'
import { TelegramAdapter } from '../adapters/telegram'
import { LarkAdapter } from '../adapters/lark'
import { boundedAdapter, OutboundTimeout } from '../outbound-request'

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

it('passes the same deadline through Lark authentication and message creation', async () => {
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
    expect(token.mock.calls[0]?.[2]?.signal).toBe(signal)
    await adapter.destroy()
  } finally {
    create.mockRestore()
    token.mockRestore()
    start.mockRestore()
  }
})
