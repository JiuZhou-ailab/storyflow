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
import { describe, expect, it, spyOn } from 'bun:test'
import * as lark from '@larksuiteoapi/node-sdk'
import { EditRejectedError } from '../types'
import { parseLarkCredentials, LarkAdapter } from '../adapters/lark/index'
import { boundedAdapter, OutboundTimeout } from '../outbound-request'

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
    const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
    const token = spyOn(lark.defaultHttpInstance, 'post').mockResolvedValue({
      tenant_access_token: 'fake', expire: 3600,
    })
    const calls: string[] = []
    const request = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(async opts => {
      calls.push(String((opts.data as { msg_type?: string } | undefined)?.msg_type))
      return new Promise<never>(() => {})
    })
    const adapter = new LarkAdapter()
    try {
      await adapter.initialize({
        token: JSON.stringify({ appId: 'timeout-card-regression', appSecret: 'fake', domain: 'feishu' }),
      })
      await expect(boundedAdapter(adapter, 20).sendButtons(
        'chat', 'Approval needed', [{ id: 'allow', label: 'Allow' }],
      )).rejects.toBeDefined()
      expect(calls).toEqual(['interactive'])
    } finally {
      await adapter.destroy()
      request.mockRestore()
      token.mockRestore()
      start.mockRestore()
    }
  })

  it('does not fall back after a card connection drops after sending', async () => {
    const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
    const token = spyOn(lark.defaultHttpInstance, 'post').mockResolvedValue({
      tenant_access_token: 'fake', expire: 3600,
    })
    const calls: string[] = []
    const request = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(async opts => {
      calls.push(String((opts.data as { msg_type?: string } | undefined)?.msg_type))
      throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })
    })
    const adapter = new LarkAdapter()
    try {
      await adapter.initialize({
        token: JSON.stringify({ appId: 'disconnect-card-regression', appSecret: 'fake', domain: 'feishu' }),
      })
      await expect(boundedAdapter(adapter, 50).sendButtons(
        'chat', 'Approval needed', [{ id: 'allow', label: 'Allow' }],
      )).rejects.toBeDefined()
      expect(calls).toEqual(['interactive'])
    } finally {
      await adapter.destroy()
      request.mockRestore()
      token.mockRestore()
      start.mockRestore()
    }
  })
})

describe('LarkAdapter — definite card delivery failures', () => {
  const tokenFailures: Array<[string, () => unknown]> = [
    ['connection refused', () => Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })],
    ['DNS failure', () => Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' })],
    ['temporary DNS failure', () => Object.assign(new Error('lookup failed'), { code: 'EAI_AGAIN' })],
    ['server error', () => Object.assign(new Error('server error'), { response: { status: 500 } })],
    ['rate limited', () => Object.assign(new Error('rate limited'), {
      response: { status: 429, headers: { 'Retry-After': '1' } },
    })],
  ]

  for (const [label, makeError] of tokenFailures) {
    it(`falls back once when token lookup fails with ${label}`, async () => {
      const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
      let tokenCalls = 0
      const token = spyOn(lark.defaultHttpInstance, 'post').mockImplementation(async () => {
        tokenCalls++
        if (tokenCalls === 1) throw makeError()
        return { tenant_access_token: 'fake', expire: 3600 } as never
      })
      const calls: string[] = []
      const request = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(async opts => {
        const type = (opts.data as { msg_type?: string } | undefined)?.msg_type ?? ''
        calls.push(type)
        if (type === 'interactive') throw { response: { status: 500 } }
        return { code: 0, data: { message_id: 'text' } } as never
      })
      const adapter = new LarkAdapter()
      try {
        await adapter.initialize({
          token: JSON.stringify({ appId: `token-failure-${label}`, appSecret: 'fake', domain: 'feishu' }),
        })
        await expect(boundedAdapter(adapter, 80).sendButtons(
          'chat', 'Approval needed', [{ id: 'allow', label: 'Allow' }],
        )).rejects.toBeDefined()
        // The SDK never reaches message.create after a token lookup failure,
        // so the only outbound message is the plain-text fallback.
        expect(calls).toEqual(['text'])
      } finally {
        await adapter.destroy()
        request.mockRestore()
        token.mockRestore()
        start.mockRestore()
      }
    })
  }

  it('falls back once when token lookup times out', async () => {
    const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
    let tokenCalls = 0
    const token = spyOn(lark.defaultHttpInstance, 'post').mockImplementation(async () => {
      tokenCalls++
      if (tokenCalls === 1) return new Promise<never>(() => {})
      return { tenant_access_token: 'fake', expire: 3600 } as never
    })
    const calls: string[] = []
    const request = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(async opts => {
      calls.push((opts.data as { msg_type?: string } | undefined)?.msg_type ?? '')
      return { code: 0, data: { message_id: 'text' } } as never
    })
    const adapter = new LarkAdapter()
    try {
      await adapter.initialize({
        token: JSON.stringify({ appId: 'token-failure-timeout', appSecret: 'fake', domain: 'feishu' }),
      })
      await expect(boundedAdapter(adapter, 30).sendButtons(
        'chat', 'Approval needed', [{ id: 'allow', label: 'Allow' }],
      )).rejects.toBeDefined()
      expect(calls).toEqual(['text'])
    } finally {
      await adapter.destroy()
      request.mockRestore()
      token.mockRestore()
      start.mockRestore()
    }
  })

  for (const [label, error] of [
    ['connection refused', Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })],
    ['DNS failure', Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' })],
    ['temporary DNS failure', Object.assign(new Error('lookup failed'), { code: 'EAI_AGAIN' })],
    ['401', { response: { status: 401 } }],
    ['413', { response: { status: 413 } }],
  ] as const) {
    it(`falls back once after a card ${label}`, async () => {
      const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
      const token = spyOn(lark.defaultHttpInstance, 'post').mockResolvedValue({
        tenant_access_token: 'fake', expire: 3600,
      })
      const calls: string[] = []
      const request = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(async opts => {
        const type = (opts.data as { msg_type?: string } | undefined)?.msg_type ?? ''
        calls.push(type)
        if (type === 'interactive') throw error
        return { code: 0, data: { message_id: 'text' } } as never
      })
      const adapter = new LarkAdapter()
      try {
        await adapter.initialize({
          token: JSON.stringify({ appId: `card-failure-${label}`, appSecret: 'fake', domain: 'feishu' }),
        })
        await expect(boundedAdapter(adapter, 80).sendButtons(
          'chat', 'Approval needed', [{ id: 'allow', label: 'Allow' }],
        )).rejects.toBeDefined()
        // A card-only definite failure falls back immediately. The card is
        // never retried, and the plain-text approval is sent exactly once.
        expect(calls).toEqual(['interactive', 'text'])
      } finally {
        await adapter.destroy()
        request.mockRestore()
        token.mockRestore()
        start.mockRestore()
      }
    })
  }

  it('falls back when Retry-After is not a numeric delay', async () => {
    const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
    const token = spyOn(lark.defaultHttpInstance, 'post').mockResolvedValue({
      tenant_access_token: 'fake', expire: 3600,
    })
    const calls: string[] = []
    const request = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(async opts => {
      const type = (opts.data as { msg_type?: string } | undefined)?.msg_type ?? ''
      calls.push(type)
      if (type === 'interactive') {
        throw { response: { status: 429, headers: { 'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT' } } }
      }
      return { code: 0, data: { message_id: 'text' } } as never
    })
    const adapter = new LarkAdapter()
    try {
      await adapter.initialize({
        token: JSON.stringify({ appId: 'card-date-retry-after', appSecret: 'fake', domain: 'feishu' }),
      })
      await expect(boundedAdapter(adapter, 80).sendButtons(
        'chat', 'Approval needed', [{ id: 'allow', label: 'Allow' }],
      )).rejects.toBeDefined()
      expect(calls).toEqual(['interactive', 'text'])
    } finally {
      await adapter.destroy()
      request.mockRestore()
      token.mockRestore()
      start.mockRestore()
    }
  })

  for (const [label, error] of [
    ['408', { response: { status: 408 } }],
    ['500', { response: { status: 500 } }],
  ] as const) {
    it(`does not fall back after a card ${label} result remains unknown`, async () => {
      const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
      const token = spyOn(lark.defaultHttpInstance, 'post').mockResolvedValue({
        tenant_access_token: 'fake', expire: 3600,
      })
      const calls: string[] = []
      const request = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(async opts => {
        const type = (opts.data as { msg_type?: string } | undefined)?.msg_type ?? ''
        calls.push(type)
        throw error
      })
      const adapter = new LarkAdapter()
      try {
        await adapter.initialize({
          token: JSON.stringify({ appId: `card-unknown-${label}`, appSecret: 'fake', domain: 'feishu' }),
        })
        await expect(boundedAdapter(adapter, 80).sendButtons(
          'chat', 'Approval needed', [{ id: 'allow', label: 'Allow' }],
        )).rejects.toBeDefined()
        expect(calls).toEqual(['interactive'])
      } finally {
        await adapter.destroy()
        request.mockRestore()
        token.mockRestore()
        start.mockRestore()
      }
    })
  }

  it('keeps token failure state isolated between concurrent card calls', async () => {
    const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
    let tokenCalls = 0
    const token = spyOn(lark.defaultHttpInstance, 'post').mockImplementation(async () => {
      tokenCalls++
      if (tokenCalls === 1) {
        await Bun.sleep(10)
        throw Object.assign(new Error('token connection failed'), { code: 'ECONNREFUSED' })
      }
      return { tenant_access_token: 'fake', expire: 3600 } as never
    })
    const calls: string[] = []
    const request = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(async opts => {
      const type = (opts.data as { msg_type?: string } | undefined)?.msg_type ?? ''
      calls.push(type)
      if (type === 'interactive') throw { response: { status: 500 } }
      return { code: 0, data: { message_id: 'text' } } as never
    })
    const adapter = new LarkAdapter()
    try {
      await adapter.initialize({
        token: JSON.stringify({ appId: 'concurrent-card-calls', appSecret: 'fake', domain: 'feishu' }),
      })
      const send = () => boundedAdapter(adapter, 100).sendButtons(
        'chat', 'Approval needed', [{ id: 'allow', label: 'Allow' }],
      )
      await Promise.all([expect(send()).rejects.toBeDefined(), expect(send()).rejects.toBeDefined()])
      expect(calls.filter(type => type === 'text')).toHaveLength(1)
    } finally {
      await adapter.destroy()
      request.mockRestore()
      token.mockRestore()
      start.mockRestore()
    }
  })
})

type CardMatrixCase = {
  label: string
  error?: unknown
  tokenFailure?: unknown
}

const cardMatrixCases: CardMatrixCase[] = [
  { label: '400', error: { response: { status: 400 } } },
  { label: '401', error: { response: { status: 401 } } },
  { label: '403', error: { response: { status: 403 } } },
  { label: '404', error: { response: { status: 404 } } },
  { label: '408', error: { response: { status: 408 } } },
  { label: '413', error: { response: { status: 413 } } },
  { label: '429-window', error: { response: { status: 429, headers: { 'Retry-After': '0' } } } },
  { label: '429-over-limit', error: { response: { status: 429, headers: { 'Retry-After': '11' } } } },
  { label: '429-date', error: { response: { status: 429, headers: { 'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT' } } } },
  { label: '500', error: { response: { status: 500 } } },
  { label: 'ECONNREFUSED', error: Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }) },
  { label: 'ENOTFOUND', error: Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' }) },
  { label: 'EAI_AGAIN', error: Object.assign(new Error('lookup failed'), { code: 'EAI_AGAIN' }) },
  { label: 'ECONNRESET', error: Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }) },
  { label: 'timeout', error: new OutboundTimeout('card create timed out') },
  { label: 'token failure', tokenFailure: Object.assign(new Error('token refused'), { code: 'ECONNREFUSED' }) },
]

function expectedCardMatrixCalls(testCase: CardMatrixCase, cardAlwaysFails: boolean): string[] {
  if (testCase.tokenFailure) return ['text']
  if (testCase.label === '400' || testCase.label === '404' || testCase.label === '429-window') {
    return cardAlwaysFails ? ['interactive', 'interactive', 'text'] : ['interactive', 'interactive', 'patch']
  }
  if (['401', '403', '413', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', '429-over-limit', '429-date']
    .includes(testCase.label)) return ['interactive', 'text']
  return ['interactive']
}

let cardMatrixRun = 0
for (const testCase of cardMatrixCases) {
  for (const cardAlwaysFails of [false, true]) {
    it(`card matrix ${testCase.label}, ${cardAlwaysFails ? 'card always fails' : 'next card succeeds'}`, async () => {
      const start = spyOn(lark.WSClient.prototype, 'start').mockResolvedValue(undefined)
      let tokenCalls = 0
      const token = spyOn(lark.defaultHttpInstance, 'post').mockImplementation(async () => {
        tokenCalls++
        if (testCase.tokenFailure && tokenCalls === 1) throw testCase.tokenFailure
        return { tenant_access_token: 'fake', expire: 3600 } as never
      })
      let cardAttempts = 0
      const calls: string[] = []
      const request = spyOn(lark.defaultHttpInstance, 'request').mockImplementation(async opts => {
        const method = String(opts.method).toUpperCase()
        if (method === 'PATCH') {
          calls.push('patch')
          return { code: 0 } as never
        }
        const type = (opts.data as { msg_type?: string } | undefined)?.msg_type ?? ''
        calls.push(type)
        if (type === 'interactive') {
          cardAttempts++
          const shouldFail = Boolean(testCase.error)
            && (cardAlwaysFails || cardAttempts === 1)
          if (shouldFail) throw testCase.error
          return { code: 0, data: { message_id: 'card' } } as never
        }
        return { code: 0, data: { message_id: 'text' } } as never
      })
      const adapter = new LarkAdapter()
      try {
        const appId = `card-matrix-${cardMatrixRun++}`
        await adapter.initialize({
          token: JSON.stringify({ appId, appSecret: 'fake', domain: 'feishu' }),
        })
        const result = boundedAdapter(adapter, 120).sendButtons(
          'chat', 'Approval needed', [{ id: 'allow', label: 'Allow' }],
        )
        if (testCase.label === '400' || testCase.label === '404' || testCase.label === '429-window') {
          if (cardAlwaysFails) await expect(result).rejects.toBeDefined()
          else await result
        } else {
          await expect(result).rejects.toBeDefined()
        }
        expect(calls).toEqual(expectedCardMatrixCalls(testCase, cardAlwaysFails))
        const cardDelivered = calls.includes('patch')
        const textDelivered = calls.includes('text')
        expect(Number(cardDelivered) + Number(textDelivered)).toBeLessThanOrEqual(1)
        if (testCase.tokenFailure || ['401', '403', '413', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN',
          '429-over-limit', '429-date'].includes(testCase.label)) {
          expect(cardDelivered || textDelivered).toBe(true)
        }
      } finally {
        await adapter.destroy()
        request.mockRestore()
        token.mockRestore()
        start.mockRestore()
      }
    })
  }
}
