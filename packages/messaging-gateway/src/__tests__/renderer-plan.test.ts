/**
 * Renderer — plan_submitted handling for Telegram + Lark.
 *
 * Covers:
 *   - Telegram + short plan: single sendButtons with inline content
 *   - Telegram + long plan: sendButtons with summary + sendFile attachment
 *   - Telegram without token registry: falls back to plain text
 *   - WhatsApp: keeps the legacy plain-text pointer (no buttons, no file)
 *   - Lark: same rich-card flow as Telegram (buttons + optional file)
 *   - recordPlanMessage callback fires for both Telegram and Lark
 */

import { describe, expect, it, spyOn } from 'bun:test'
import * as lark from '@larksuiteoapi/node-sdk'
import { Renderer, type SessionEvent } from '../renderer'
import { PlanTokenRegistry } from '../plan-tokens'
import { LarkAdapter } from '../adapters/lark'
import {
  DEFAULT_BINDING_CONFIG,
  type AdapterCapabilities,
  type ChannelBinding,
  type PlatformAdapter,
  type PlatformType,
  type SentMessage,
  type InlineButton,
} from '../types'

interface Call {
  kind: 'sendText' | 'sendButtons' | 'sendFile' | 'clearButtons'
  channelId: string
  messageId?: string
  text?: string
  buttons?: InlineButton[]
  fileName?: string
  fileSize?: number
}

function makeAdapter(platform: PlatformType = 'telegram'): PlatformAdapter & { calls: Call[] } {
  const calls: Call[] = []
  let nextId = 100

  // Telegram + Lark both support inline buttons via the same `sendButtons`
  // contract; WhatsApp does not. Markdown flavour is informational here —
  // the renderer doesn't gate on it.
  const supportsButtons = platform === 'telegram' || platform === 'lark'
  const markdownByPlatform: Record<PlatformType, AdapterCapabilities['markdown']> = {
    telegram: 'v2',
    lark: 'lark-post',
    whatsapp: 'whatsapp',
  }
  const caps: AdapterCapabilities = {
    messageEditing: true,
    inlineButtons: supportsButtons,
    maxButtons: 3,
    maxMessageLength: 4096,
    markdown: markdownByPlatform[platform],
    webhookSupport: false,
  }

  return {
    platform,
    capabilities: caps,
    calls,
    async initialize() {},
    async destroy() {},
    isConnected() {
      return true
    },
    onMessage() {},
    onButtonPress() {},
    async sendText(channelId, text) {
      const messageId = String(nextId++)
      calls.push({ kind: 'sendText', channelId, messageId, text })
      return { platform, channelId, messageId } as SentMessage
    },
    async editMessage() {},
    async sendButtons(channelId, text, buttons) {
      const messageId = String(nextId++)
      calls.push({ kind: 'sendButtons', channelId, messageId, text, buttons })
      return { platform, channelId, messageId } as SentMessage
    },
    async sendTyping() {},
    async sendFile(channelId, file, fileName) {
      const messageId = String(nextId++)
      calls.push({ kind: 'sendFile', channelId, messageId, fileName, fileSize: file.length })
      return { platform, channelId, messageId } as SentMessage
    },
    async clearButtons(channelId, messageId) {
      calls.push({ kind: 'clearButtons', channelId, messageId })
    },
  }
}

function makeBinding(platform: PlatformType, id = 'bind-1'): ChannelBinding {
  return {
    id,
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    platform,
    channelId: 'chan-1',
    enabled: true,
    createdAt: Date.now(),
    config: { ...DEFAULT_BINDING_CONFIG },
  }
}

function planEvent(content: string, planPath = '/tmp/plan.md'): SessionEvent {
  return {
    type: 'plan_submitted',
    sessionId: 'sess-1',
    message: {
      id: 'plan-1',
      role: 'plan',
      content,
      timestamp: Date.now(),
      planPath,
    },
  }
}

describe('Renderer — plan_submitted', () => {
  it('Telegram short plan: sends buttons with inline content', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')

    await renderer.handle(planEvent('# Plan\n\nStep 1'), binding, adapter)

    const sendButtons = adapter.calls.find((c) => c.kind === 'sendButtons')
    expect(sendButtons).toBeTruthy()
    expect(sendButtons?.text).toContain('Plan ready for review')
    expect(sendButtons?.text).toContain('Step 1')
    expect(sendButtons?.buttons).toHaveLength(2)
    expect(sendButtons?.buttons?.[0]?.id).toMatch(/^plan:accept:/)
    expect(sendButtons?.buttons?.[1]?.id).toMatch(/^plan:compact:/)

    // No file attachment for short plans
    expect(adapter.calls.some((c) => c.kind === 'sendFile')).toBe(false)
  })

  it('Telegram long plan: sends buttons + attached file', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')

    const longPlan = 'line\n'.repeat(1000) // ~5000 chars, above inline limit
    await renderer.handle(planEvent(longPlan), binding, adapter)

    const sendButtons = adapter.calls.find((c) => c.kind === 'sendButtons')
    const sendFile = adapter.calls.find((c) => c.kind === 'sendFile')

    expect(sendButtons).toBeTruthy()
    expect(sendButtons?.text).toContain('full plan attached')
    expect(sendFile).toBeTruthy()
    expect(sendFile?.fileName).toBe('plan.md')
    expect(sendFile?.fileSize).toBe(Buffer.byteLength(longPlan, 'utf-8'))
  })

  it('Telegram without token registry: falls back to plain text', async () => {
    const renderer = new Renderer() // no planTokens
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')

    await renderer.handle(planEvent('# Plan'), binding, adapter)

    const text = adapter.calls.find((c) => c.kind === 'sendText')
    expect(text?.text).toContain('Open the desktop app')
    expect(adapter.calls.some((c) => c.kind === 'sendButtons')).toBe(false)
  })

  it('WhatsApp: legacy plain-text pointer, no buttons, no file', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('whatsapp')
    const binding = makeBinding('whatsapp')

    await renderer.handle(planEvent('# Plan'), binding, adapter)

    expect(adapter.calls).toHaveLength(1)
    expect(adapter.calls[0]?.kind).toBe('sendText')
    expect(adapter.calls[0]?.text).toContain('Open the desktop app')
  })

  it('Lark short plan: sends buttons with inline content (same rich path as Telegram)', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('lark')
    const binding = makeBinding('lark')

    await renderer.handle(planEvent('# Plan\n\nStep 1'), binding, adapter)

    const sendButtons = adapter.calls.find((c) => c.kind === 'sendButtons')
    expect(sendButtons).toBeTruthy()
    expect(sendButtons?.text).toContain('Plan ready for review')
    expect(sendButtons?.text).toContain('Step 1')
    expect(sendButtons?.buttons).toHaveLength(2)
    expect(sendButtons?.buttons?.[0]?.id).toMatch(/^plan:accept:/)
    expect(sendButtons?.buttons?.[1]?.id).toMatch(/^plan:compact:/)
    expect(adapter.calls.some((c) => c.kind === 'sendFile')).toBe(false)
  })

  for (const [label, status] of [['400', 400], ['401', 401]] as const) {
    it(`Lark plan card ${label} follows card fallback classification`, async () => {
      const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
      const token = spyOn(lark.defaultHttpInstance, 'post').mockResolvedValue({
        tenant_access_token: 'fake', expire: 3600,
      })
      const calls: string[] = []
      let cardAttempts = 0
      const request = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(async opts => {
        const method = String(opts.method).toUpperCase()
        if (method === 'PATCH') {
          calls.push('patch')
          return { code: 0 } as never
        }
        const type = (opts.data as { msg_type?: string } | undefined)?.msg_type ?? ''
        calls.push(type)
        if (type === 'interactive' && ++cardAttempts === 1) throw { response: { status } }
        return { code: 0, data: { message_id: type === 'interactive' ? 'card' : 'text' } } as never
      })
      const adapter = new LarkAdapter()
      const renderer = new Renderer({ planTokens: new PlanTokenRegistry() })
      try {
        await adapter.initialize({
          token: JSON.stringify({ appId: `plan-card-${label}`, appSecret: 'fake', domain: 'feishu' }),
        })
        const result = renderer.handle(planEvent('# Plan\n\nStep 1'), makeBinding('lark'), adapter)
        if (status === 400) await result
        else await expect(result).rejects.toBeDefined()
        expect(calls).toEqual(status === 400
          ? ['interactive', 'interactive', 'patch']
          : ['interactive', 'post', 'text'])
      } finally {
        await adapter.destroy()
        request.mockRestore()
        token.mockRestore()
        start.mockRestore()
      }
    })
  }

  it('Lark long plan: sends buttons + attached file', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('lark')
    const binding = makeBinding('lark')

    const longPlan = 'line\n'.repeat(1000)
    await renderer.handle(planEvent(longPlan), binding, adapter)

    const sendButtons = adapter.calls.find((c) => c.kind === 'sendButtons')
    const sendFile = adapter.calls.find((c) => c.kind === 'sendFile')
    expect(sendButtons).toBeTruthy()
    expect(sendFile).toBeTruthy()
    expect(sendFile?.fileName).toBe('plan.md')
    expect(sendFile?.fileSize).toBe(Buffer.byteLength(longPlan, 'utf-8'))
  })

  it('Lark recordPlanMessage callback fires with the rendering binding, token, messageId', async () => {
    const tokens = new PlanTokenRegistry()
    const recorded: Array<{ bindingId: string; token: string; messageId: string }> = []
    const renderer = new Renderer({
      planTokens: tokens,
      recordPlanMessage: (b, t, m) => {
        recorded.push({ bindingId: b.id, token: t, messageId: m })
      },
    })
    const adapter = makeAdapter('lark')
    const binding = makeBinding('lark')

    await renderer.handle(planEvent('plan'), binding, adapter)

    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.bindingId).toBe(binding.id)
    expect(recorded[0]?.token).toMatch(/^[A-Za-z0-9_-]{8}$/)
    const resolved = tokens.resolve(recorded[0]!.token)
    expect(resolved?.bindingId).toBe(binding.id)
  })

  it('recordPlanMessage callback fires with the rendering binding, token, messageId', async () => {
    const tokens = new PlanTokenRegistry()
    const recorded: Array<{ bindingId: string; sessionId: string; token: string; messageId: string }> = []
    const renderer = new Renderer({
      planTokens: tokens,
      recordPlanMessage: (b, t, m) => {
        recorded.push({ bindingId: b.id, sessionId: b.sessionId, token: t, messageId: m })
      },
    })
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')

    await renderer.handle(planEvent('plan'), binding, adapter)

    expect(recorded).toHaveLength(1)
    const [rec] = recorded
    expect(rec?.bindingId).toBe(binding.id)
    expect(rec?.sessionId).toBe('sess-1')
    expect(rec?.token).toMatch(/^[A-Za-z0-9_-]{8}$/)
    expect(rec?.messageId).toBe('100')

    // Token was actually issued into the registry — including binding attribution.
    const resolved = tokens.resolve(rec!.token)
    expect(resolved?.sessionId).toBe('sess-1')
    expect(resolved?.bindingId).toBe(binding.id)
  })

  it('Telegram with empty plan content: buttons + hint, no file', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')

    await renderer.handle(planEvent(''), binding, adapter)

    const sendButtons = adapter.calls.find((c) => c.kind === 'sendButtons')
    expect(sendButtons).toBeTruthy()
    expect(sendButtons?.text).toContain('Open the desktop app to see the plan')
    expect(adapter.calls.some((c) => c.kind === 'sendFile')).toBe(false)
  })
})

it('sends plan.md independently without replaying a timed-out card', async () => {
  const renderer = new Renderer({ planTokens: new PlanTokenRegistry(), requestTimeoutMs: 30 })
  const adapter = makeAdapter()
  const send = adapter.sendButtons
  adapter.sendButtons = async (...args) => {
    await send(...args)
    return new Promise<never>(() => {})
  }
  await expect(renderer.handle(planEvent('x'.repeat(4000)), makeBinding('telegram'), adapter))
    .rejects.toThrow('timed out')
  expect(adapter.calls.map(call => call.kind)).toEqual(['sendButtons', 'sendFile', 'sendText'])
  expect(adapter.calls[2]?.text).toContain('desktop app')
  expect(adapter.calls[1]).toMatchObject({ fileName: 'plan.md', fileSize: 4000 })
})

it('backs off independently for the plan card and its attachment', async () => {
  const adapter = makeAdapter()
  const renderer = new Renderer({ planTokens: new PlanTokenRegistry() })
  const limited = { error_code: 429, parameters: { retry_after: 0.001 } }
  const card = adapter.sendButtons
  const file = adapter.sendFile
  adapter.sendButtons = async () => { adapter.sendButtons = card; throw limited }
  adapter.sendFile = async () => { adapter.sendFile = file; throw limited }
  await renderer.handle(planEvent('line\n'.repeat(900)), makeBinding('telegram'), adapter)
  expect(adapter.calls.map(c => c.kind)).toEqual(['sendButtons', 'sendFile'])
})

// Regression: a8840387 had no plan-specific check that a failed Lark card
// still exposes the plan body through the adapter's plain-text fallback.
it('keeps the plan body in the plain-text fallback after a Lark card rejection', async () => {
  const adapter = new LarkAdapter()
  const calls: Array<{ msgType: string; content: string }> = []
  Object.assign(adapter, {
    client: { im: { message: {
      create: async ({ data }: { data: { msg_type: string; content: string } }) => {
        calls.push({ msgType: data.msg_type, content: data.content })
        if (data.msg_type === 'interactive') throw { response: { status: 403 } }
        return { data: { message_id: String(calls.length) } }
      },
      patch: async () => ({}),
    } } },
  })
  const renderer = new Renderer({ planTokens: new PlanTokenRegistry() })

  await expect(renderer.handle(
    planEvent('# Plan\n\nStep 1'),
    makeBinding('lark'),
    adapter,
  )).rejects.toBeDefined()

  expect(calls.some(call => call.msgType !== 'interactive' && call.content.includes('Step 1'))).toBe(true)
})
