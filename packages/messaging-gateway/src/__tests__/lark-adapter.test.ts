/**
 * LarkAdapter tests — focused on pure / unit-testable surface.
 *
 * The full adapter relies on Lark's WSClient (long-polling socket) and a
 * concrete `Client` instance, neither of which can be exercised in a unit
 * test without integration infrastructure. These tests cover the credential
 * parser and confirm the adapter's static contract (capabilities, platform).
 *
 * End-to-end behaviour (event dispatch, send/edit roundtrips) is verified
 * via manual smoke against a real Lark Custom App.
 */
import { describe, expect, it } from 'bun:test'
import { EditRejectedError } from '../types'
import { parseLarkCredentials, LarkAdapter } from '../adapters/lark/index'
import { boundedAdapter } from '../outbound-request'

describe('parseLarkCredentials', () => {
  it('parses a valid JSON-encoded credential blob', () => {
    const creds = parseLarkCredentials(
      JSON.stringify({ appId: 'cli_abc', appSecret: 'secret', domain: 'lark' }),
    )
    expect(creds.appId).toBe('cli_abc')
    expect(creds.appSecret).toBe('secret')
    expect(creds.domain).toBe('lark')
  })

  it('accepts feishu domain', () => {
    const creds = parseLarkCredentials(
      JSON.stringify({ appId: 'cli_abc', appSecret: 'x', domain: 'feishu' }),
    )
    expect(creds.domain).toBe('feishu')
  })

  it('throws on missing token', () => {
    expect(() => parseLarkCredentials(undefined)).toThrow(/missing/i)
    expect(() => parseLarkCredentials('')).toThrow(/missing/i)
  })

  it('throws on non-JSON input', () => {
    expect(() => parseLarkCredentials('not-json')).toThrow(/JSON/i)
  })

  it('throws on missing appId or appSecret', () => {
    expect(() =>
      parseLarkCredentials(JSON.stringify({ appSecret: 'x', domain: 'lark' })),
    ).toThrow(/appId/i)
    expect(() =>
      parseLarkCredentials(JSON.stringify({ appId: 'cli_x', domain: 'lark' })),
    ).toThrow(/appSecret/i)
  })

  it('throws on invalid domain', () => {
    expect(() =>
      parseLarkCredentials(JSON.stringify({ appId: 'cli_x', appSecret: 'x', domain: 'larksuite' })),
    ).toThrow(/domain/i)
  })
})

describe('LarkAdapter — static contract', () => {
  it('declares platform = "lark"', () => {
    const adapter = new LarkAdapter()
    expect(adapter.platform).toBe('lark')
  })

  it('reports Phase 2 capabilities (edits, buttons, lark-post)', () => {
    const adapter = new LarkAdapter()
    expect(adapter.capabilities.messageEditing).toBe(true)
    expect(adapter.capabilities.inlineButtons).toBe(true)
    expect(adapter.capabilities.markdown).toBe('lark-post')
    expect(adapter.capabilities.maxButtons).toBe(10)
    expect(adapter.capabilities.webhookSupport).toBe(false)
  })

  it('starts disconnected before initialize', () => {
    const adapter = new LarkAdapter()
    expect(adapter.isConnected()).toBe(false)
  })
})

describe('LarkAdapter — text edits', () => {
  it('reports an expired edit whether the SDK returns or throws the rejection', async () => {
    for (const update of [
      async () => ({ code: 230003 }),
      async () => { throw { response: { code: 234001 } } },
    ]) {
      const adapter = new LarkAdapter()
      Object.assign(adapter, { client: { im: { message: { update } } } })
      await expect(adapter.editMessage('chat', 'id', 'answer')).rejects.toBeInstanceOf(EditRejectedError)
    }
  })
})

describe('LarkAdapter — card fallback', () => {
  for (const scenario of ['forbidden', 'retry-timeout', 'retry-again'] as const) {
    it(`falls back to text after card ${scenario}`, async () => {
      const adapter = new LarkAdapter()
      const calls: string[] = []
      let cardAttempts = 0
      const failure = scenario === 'forbidden'
        ? { response: { status: 403 } }
        : { response: { status: 429, headers: scenario === 'retry-timeout'
          ? { 'x-ogw-ratelimit-reset': '11' } : { 'x-ogw-ratelimit-reset': '0' } } }
      Object.assign(adapter, {
        client: { im: { message: {
          create: async ({ data }: { data: { msg_type: string } }) => {
            calls.push(data.msg_type)
            if (data.msg_type === 'interactive') {
              cardAttempts++
              if (scenario !== 'retry-again' || cardAttempts <= 2) throw failure
            }
            return { data: { message_id: String(calls.length) } }
          },
          patch: async () => ({}),
        } } },
      })

      await expect(boundedAdapter(adapter, 50).sendButtons(
        'chat', 'Approval needed', [{ id: 'allow', label: 'Allow' }],
      )).rejects.toBeDefined()
      expect(calls).toEqual(scenario === 'retry-again'
        ? ['interactive', 'interactive', 'text']
        : ['interactive', 'text'])
    })
  }

  // Regression: a8840387 treated a timed-out card create as a definite
  // failure and sent a second plain-text approval that could duplicate a card
  // accepted by Feishu before the receipt was lost.
  it('does not send a plain-text fallback after a card create timeout', async () => {
    const adapter = new LarkAdapter()
    const calls: string[] = []
    Object.assign(adapter, {
      // The real SDK observes the AbortSignal. This fake transport does not,
      // so let boundedAdapter supply the deadline for this regression test.
      perRequestTimeout: false,
      client: { im: { message: {
        create: async ({ data }: { data: { msg_type: string } }) => {
          calls.push(data.msg_type)
          if (data.msg_type === 'interactive') return new Promise<never>(() => {})
          return { data: { message_id: 'text' } }
        },
        patch: async () => ({}),
      } } },
    })

    await expect(boundedAdapter(adapter, 20).sendButtons(
      'chat', 'Approval needed', [{ id: 'allow', label: 'Allow' }],
    )).rejects.toBeDefined()
    expect(calls).toEqual(['interactive'])
  })
})
