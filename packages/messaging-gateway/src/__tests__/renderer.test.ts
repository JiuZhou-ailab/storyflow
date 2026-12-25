/**
 * Renderer tests — covers the three response modes.
 *
 *   - `streaming`: legacy behaviour, each text_complete finalises its own
 *     message; backwards-compatibility target.
 *   - `progress`: new default; single evolving message per run, intermediate
 *     text dropped, tool status reflected in-place.
 *   - `final_only`: silent until `complete`; single send with accumulated
 *     final text, no send if buffer is empty.
 *
 * Permissions and errors are mode-agnostic and tested separately.
 */

import { describe, expect, it, beforeEach } from 'bun:test'
import { Renderer, type SessionEvent } from '../renderer'
import {
  DEFAULT_BINDING_CONFIG,
  type AdapterCapabilities,
  type ChannelBinding,
  type PlatformAdapter,
  type SentMessage,
  type BindingConfig,
  type ResponseMode,
} from '../types'

// ---------------------------------------------------------------------------
// Fake adapter
// ---------------------------------------------------------------------------

interface Call {
  kind: 'sendText' | 'editMessage' | 'sendButtons' | 'sendTyping'
  channelId: string
  messageId?: string
  text?: string
}

function makeAdapter(
  capabilities: Partial<AdapterCapabilities> = {},
): PlatformAdapter & { calls: Call[] } {
  const calls: Call[] = []
  let nextId = 1

  const caps: AdapterCapabilities = {
    messageEditing: true,
    inlineButtons: true,
    maxButtons: 3,
    maxMessageLength: 4096,
    markdown: 'v2',
    webhookSupport: false,
    ...capabilities,
  }

  const adapter: PlatformAdapter & { calls: Call[] } = {
    platform: 'telegram',
    capabilities: caps,
    calls,
    async initialize() {},
    async destroy() {},
    isConnected() {
      return true
    },
    onMessage() {},
    onButtonPress() {},
    async sendText(channelId: string, text: string): Promise<SentMessage> {
      const messageId = String(nextId++)
      calls.push({ kind: 'sendText', channelId, text, messageId })
      return { platform: 'telegram', channelId, messageId }
    },
    async editMessage(channelId: string, messageId: string, text: string): Promise<void> {
      calls.push({ kind: 'editMessage', channelId, messageId, text })
    },
    async sendButtons(channelId: string, text: string): Promise<SentMessage> {
      const messageId = String(nextId++)
      calls.push({ kind: 'sendButtons', channelId, text, messageId })
      return { platform: 'telegram', channelId, messageId }
    },
    async sendTyping(channelId: string): Promise<void> {
      calls.push({ kind: 'sendTyping', channelId })
    },
    async sendFile(channelId: string): Promise<SentMessage> {
      const messageId = String(nextId++)
      return { platform: 'telegram', channelId, messageId }
    },
  }

  return adapter
}

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeBinding(overrides: Partial<BindingConfig> = {}): ChannelBinding {
  return {
    id: 'bind-1',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    platform: 'telegram',
    channelId: 'chan-1',
    enabled: true,
    createdAt: Date.now(),
    config: { ...DEFAULT_BINDING_CONFIG, ...overrides },
  }
}

async function play(
  renderer: Renderer,
  binding: ChannelBinding,
  adapter: PlatformAdapter,
  events: SessionEvent[],
): Promise<void> {
  for (const ev of events) {
    await renderer.handle(ev, binding, adapter)
  }
}

const ev = {
  delta: (s: string): SessionEvent => ({ type: 'text_delta', sessionId: 's', delta: s }),
  intermediate: (text: string): SessionEvent => ({
    type: 'text_complete',
    sessionId: 's',
    text,
    isIntermediate: true,
  }),
  final: (text: string): SessionEvent => ({
    type: 'text_complete',
    sessionId: 's',
    text,
    isIntermediate: false,
  }),
  // text_complete without an explicit isIntermediate flag — simulates
  // backends that don't set the field (older events or non-Claude agents).
  completeText: (text: string): SessionEvent => ({
    type: 'text_complete',
    sessionId: 's',
    text,
  }),
  toolStart: (displayName?: string): SessionEvent => ({
    type: 'tool_start',
    sessionId: 's',
    toolName: 'read',
    toolUseId: 'u1',
    toolInput: {},
    toolDisplayName: displayName,
  }),
  toolResult: (): SessionEvent => ({
    type: 'tool_result',
    sessionId: 's',
    toolUseId: 'u1',
    toolName: 'read',
    result: 'ok',
  }),
  complete: (): SessionEvent => ({ type: 'complete', sessionId: 's' }),
}

// ---------------------------------------------------------------------------
// progress mode (default)
// ---------------------------------------------------------------------------

describe('Renderer — progress mode (default)', () => {
  let renderer: Renderer
  beforeEach(() => {
    renderer = new Renderer()
  })

  it('happy path: tool run → evolving bubble → final text edit', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding() // default = progress
    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.final('The answer is 42.'),
      ev.complete(),
    ])

    // Exactly one send (the initial bubble) + edits for status transitions + final.
    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('🔧 Read…')

    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    // tool_result → '💭 thinking…', then complete → final text.
    expect(edits.map((e) => e.text)).toEqual(['💭 thinking…', 'The answer is 42.'])
  })

  it('text-only run: one send + one edit with final', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding()
    await play(renderer, binding, adapter, [
      ev.delta('hello '),
      ev.delta('world'),
      ev.final('hello world'),
      ev.complete(),
    ])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('💭 thinking…')
    expect(edits.length).toBe(1)
    expect(edits[0]!.text).toBe('hello world')
  })

  for (const length of [4096, 4097, 9000]) {
    it(`edits the first chunk and sends the remainder in order (${length})`, async () => {
      const adapter = makeAdapter()
      const text = 'a'.repeat(4096) + 'b'.repeat(Math.min(4096, length - 4096)) + 'c'.repeat(Math.max(0, length - 8192))
      await play(renderer, makeBinding(), adapter, [ev.final(text), ev.complete()])
      const parts = adapter.calls.slice(1)
      expect(parts.map(c => c.kind)).toEqual(['editMessage', ...Array(Math.ceil(length / 4096) - 1).fill('sendText')])
      expect(parts.every(c => c.text!.length <= 4096)).toBe(true)
      expect(parts.map(c => c.text).join('')).toBe(text)
    })
  }

  it('preserves separators and surrogate pairs across chunks', async () => {
    const adapter = makeAdapter({ maxMessageLength: 12 })
    const text = 'a'.repeat(11) + '😀hello world\n\nmore'
    await play(renderer, makeBinding(), adapter, [ev.final(text), ev.complete()])
    expect(adapter.calls[1]!.text).toBe('a'.repeat(11))
    expect(adapter.calls.slice(1).map(c => c.text).join('')).toBe(text)
  })

  it('resends all chunks after a definite rejection, including the topic', async () => {
    const adapter = makeAdapter()
    adapter.editMessage = async () => { throw Object.assign(new Error('Bad Request'), { error_code: 400 }) }
    const topics: (number | undefined)[] = []
    const send = adapter.sendText
    adapter.sendText = async (channel, text, opts) => {
      topics.push(opts?.threadId)
      return send(channel, text, opts)
    }
    const first = 'a'.repeat(4096)
    await play(renderer, { ...makeBinding(), threadId: 42 }, adapter, [ev.final(first + 'b'), ev.complete()])
    expect(adapter.calls.slice(1).map(c => c.text)).toEqual([first, 'b'])
    expect(topics).toEqual([42, 42, 42])
  })

  it('treats unchanged as delivered and sends only the tail', async () => {
    const adapter = makeAdapter()
    adapter.editMessage = async () => { throw new Error('400: Bad Request: message is not modified') }
    await play(renderer, makeBinding(), adapter, [ev.final('a'.repeat(4096) + 'b'), ev.complete()])
    expect(adapter.calls.slice(1).map(c => c.text)).toEqual(['b'])
  })

  for (const responseMode of ['streaming', 'progress'] as const) {
    for (const failure of ['timeout', 'disconnect']) {
      it(`${responseMode}: retries a final edit after ${failure} and sends the tail once`, async () => {
        const renderer = new Renderer({ requestTimeoutMs: 30 })
        const binding = makeBinding({ responseMode })
        const adapter = makeAdapter({ maxMessageLength: 6 })
        const edit = adapter.editMessage
        let attempts = 0
        adapter.editMessage = async (...args) => {
          await edit(...args)
          if (++attempts === 1) {
            if (failure === 'timeout') return new Promise<never>(() => {})
            throw new Error('ECONNRESET')
          }
          if (failure === 'timeout') throw new Error('message is not modified')
        }
        if (responseMode === 'streaming') await renderer.handle(ev.delta('part'), binding, adapter)
        await play(renderer, binding, adapter, [ev.final('abcdefmiddletail'), ev.complete()])
        expect(adapter.calls.slice(1).map(c => [c.kind, c.messageId, c.text])).toEqual([
          ['editMessage', '1', 'abcdef'],
          ['editMessage', '1', 'abcdef'],
          ['sendText', '2', 'middle'],
          ['sendText', '3', 'tail'],
        ])
      })
    }
  }

  it('does not send a duplicate if the retry is rejected after an uncertain edit', async () => {
    const adapter = makeAdapter()
    const edit = adapter.editMessage
    let attempts = 0
    adapter.editMessage = async (...args) => {
      await edit(...args)
      if (++attempts === 1) throw new Error('ECONNRESET')
      throw Object.assign(new Error('rejected'), { status: 400 })
    }
    const binding = makeBinding({ responseMode: 'streaming' })
    await play(renderer, binding, adapter, [ev.delta('answer'), ev.final('answer'), ev.complete()])
    expect(adapter.calls.map(c => c.kind)).toEqual(['sendText', 'editMessage', 'editMessage'])
  })

  it('does not retry a final edit after binding removal', async () => {
    const binding = makeBinding()
    const adapter = makeAdapter()
    const edit = adapter.editMessage
    adapter.editMessage = async (...args) => {
      await edit(...args)
      renderer.removeBinding(binding.id)
      throw new Error('ECONNRESET')
    }
    await play(renderer, binding, adapter, [ev.final('answer'), ev.complete()])
    expect(adapter.calls.map(c => c.kind)).toEqual(['sendText', 'editMessage'])
  })

  it('retries a rate-limited edit on the same bubble', async () => {
    const adapter = makeAdapter()
    const edit = adapter.editMessage
    let attempts = 0
    adapter.editMessage = async (...args) => {
      if (!attempts++) throw { error_code: 429, parameters: { retry_after: 0.01 } }
      return edit(...args)
    }
    await play(renderer, makeBinding(), adapter, [ev.final('answer'), ev.complete()])
    expect(attempts).toBe(2)
    expect(adapter.calls.map(c => [c.kind, c.messageId])).toEqual([['sendText', '1'], ['editMessage', '1']])
  })

  it('stops after a second 429 without sending a replacement or a tail', async () => {
    const adapter = makeAdapter()
    let attempts = 0
    adapter.editMessage = async () => {
      attempts++
      throw Object.assign(new Error('429'), { parameters: { retry_after: 0.01 } })
    }
    const run = play(renderer, makeBinding(), adapter, [ev.final('a'.repeat(4097)), ev.complete()])
    await expect(run).rejects.toThrow('429')
    expect(attempts).toBe(2)
    expect(adapter.calls.length).toBe(1)
  })

  it('does not replay delivered chunks after a continuation fails', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding()
    const send = adapter.sendText
    await renderer.handle(ev.final('a'.repeat(4096) + 'b'), binding, adapter)
    adapter.sendText = async () => { throw new Error('timeout') }
    await expect(renderer.handle(ev.complete(), binding, adapter)).rejects.toThrow('timeout')
    adapter.sendText = send
    await play(renderer, binding, adapter, [ev.final('next'), ev.complete()])
    expect(adapter.calls.map(c => c.text)).toEqual(['💭 thinking…', 'a'.repeat(4096), '💭 thinking…', 'next'])
  })

  it('reports two uncertain edits without sending a replacement or poisoning the next run', async () => {
    const adapter = makeAdapter()
    const edit = adapter.editMessage
    adapter.editMessage = async (...args) => {
      await edit(...args)
      if (args[2] === 'first') throw new Error('timeout')
    }
    const binding = makeBinding()
    await renderer.handle(ev.final('first'), binding, adapter)
    const failed = renderer.handle(ev.complete(), binding, adapter)
    const next = play(renderer, binding, adapter, [ev.final('second'), ev.complete()])
    await expect(failed).rejects.toThrow('timeout')
    await next
    expect(adapter.calls.map(c => c.text)).toEqual(['💭 thinking…', 'first', 'first', '💭 thinking…', 'second'])
  })

  it('waits for a late receipt across runs while other bindings proceed', async () => {
    const adapter = makeAdapter()
    const send = adapter.sendText
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    adapter.sendText = async (...args) => {
      adapter.sendText = send
      const receipt = await send(...args)
      await gate
      return receipt
    }
    const binding = makeBinding()
    const pending = [ev.final('first'), ev.complete(), ev.final('second'), ev.complete()]
      .map(event => renderer.handle(event, binding, adapter))
    await play(renderer, { ...binding, id: 'other' }, adapter, [ev.final('other'), ev.complete()])
    expect(adapter.calls.at(-1)?.text).toBe('other')
    release()
    await Promise.all(pending)
    expect(adapter.calls.filter(c => c.kind === 'editMessage').map(c => [c.messageId, c.text]))
      .toEqual([['2', 'other'], ['1', 'first'], ['3', 'second']])
  })

  it('drops intermediate text — never appears in any message', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding()
    await play(renderer, binding, adapter, [
      ev.intermediate('I am thinking about the question'),
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.final('Final: 42'),
      ev.complete(),
    ])

    const all = adapter.calls
      .filter((c) => c.kind === 'sendText' || c.kind === 'editMessage')
      .map((c) => c.text ?? '')
    expect(all.some((t) => t.includes('I am thinking'))).toBe(false)
    expect(all.some((t) => t.includes('Final: 42'))).toBe(true)
  })

  it('degrades to single send on complete for adapters without edit support', async () => {
    const adapter = makeAdapter({ messageEditing: false })
    const binding = makeBinding()
    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.final('The answer is 42.'),
      ev.complete(),
    ])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    // Bubble is posted (status only, cannot edit) + one final send via complete.
    expect(edits.length).toBe(0)
    expect(sends.map((s) => s.text)).toEqual(['🔧 Read…', 'The answer is 42.'])
  })

  it('collapses redundant status edits (same status twice = one edit total)', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding()
    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.toolResult(), // duplicate → should NOT emit a second edit to thinking
      ev.final('done'),
      ev.complete(),
    ])

    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    // thinking (from first tool_result) + final (from complete) = 2
    expect(edits.length).toBe(2)
    expect(edits[0]!.text).toBe('💭 thinking…')
    expect(edits[1]!.text).toBe('done')
  })
})

// ---------------------------------------------------------------------------
// final_only mode
// ---------------------------------------------------------------------------

describe('Renderer — final_only mode', () => {
  let renderer: Renderer
  beforeEach(() => {
    renderer = new Renderer()
  })

  it('happy path: silent until complete, one send with concatenated final text', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'final_only' as ResponseMode })
    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.final('Part 1.'),
      ev.final('Part 2.'),
      ev.complete(),
    ])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    expect(edits.length).toBe(0)
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('Part 1.\n\nPart 2.')
  })

  it('empty completion: no send at all', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'final_only' as ResponseMode })
    await play(renderer, binding, adapter, [ev.toolStart('Read'), ev.toolResult(), ev.complete()])
    expect(adapter.calls.length).toBe(0)
  })

  it('treats text_complete without isIntermediate as final (backwards compat)', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'final_only' as ResponseMode })
    await play(renderer, binding, adapter, [ev.completeText('legacy-shape-text'), ev.complete()])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('legacy-shape-text')
  })
})

// ---------------------------------------------------------------------------
// streaming mode (legacy — regression guard)
// ---------------------------------------------------------------------------

describe('Renderer — streaming mode (legacy)', () => {
  let renderer: Renderer
  beforeEach(() => {
    renderer = new Renderer()
  })

  it('each text_complete finalises its own message (legacy behaviour)', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'streaming' as ResponseMode })
    await play(renderer, binding, adapter, [
      ev.delta('first'),
      ev.completeText('first'),
      ev.delta('second'),
      ev.completeText('second'),
      ev.complete(),
    ])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    // Two separate messages, one per text_complete cycle.
    expect(sends.length).toBe(2)
    expect(sends[0]!.text).toBe('first')
    expect(sends[1]!.text).toBe('second')
  })
})

// ---------------------------------------------------------------------------
// Legacy config coercion (no responseMode field on BindingConfig)
// ---------------------------------------------------------------------------

describe('Renderer — legacy config coercion', () => {
  it('streamResponses=true with no responseMode → streaming behaviour', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter()
    const binding = makeBinding()
    // Simulate a legacy binding (responseMode field absent).
    ;(binding.config as Partial<BindingConfig>).responseMode = undefined
    binding.config.streamResponses = true

    await play(renderer, binding, adapter, [ev.completeText('hi'), ev.complete()])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('hi')
  })

  it('streamResponses=false with no responseMode → final_only behaviour', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter()
    const binding = makeBinding()
    ;(binding.config as Partial<BindingConfig>).responseMode = undefined
    binding.config.streamResponses = false

    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.final('done'),
      ev.complete(),
    ])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    expect(edits.length).toBe(0)
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('done')
  })
})

// ---------------------------------------------------------------------------
// Permissions and errors (mode-agnostic)
// ---------------------------------------------------------------------------

describe('Renderer — permissions and errors', () => {
  it('permission_request sends buttons in chat channel', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter()
    const binding = makeBinding({ approvalChannel: 'chat' })
    await renderer.handle(
      {
        type: 'permission_request',
        sessionId: 's',
        request: {
          requestId: 'r1',
          toolName: 'bash',
          description: 'run tests',
        },
      } as SessionEvent,
      binding,
      adapter,
    )
    const buttons = adapter.calls.filter((c) => c.kind === 'sendButtons')
    expect(buttons.length).toBe(1)
  })

  it('error event emits ❌ message and resets state', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter()
    const binding = makeBinding()
    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      { type: 'error', sessionId: 's', error: 'boom' } as SessionEvent,
      ev.complete(), // should be a no-op after reset
    ])
    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    // First send: the progress bubble. Second send: the error message.
    expect(sends.length).toBe(2)
    expect(sends[1]!.text).toContain('❌')
    expect(sends[1]!.text).toContain('boom')
  })
})


describe('Renderer — WhatsApp desktop-only approvals', () => {
  it('permission_request on WhatsApp sends an informational desktop-only message', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter({ inlineButtons: false, messageEditing: false, markdown: 'whatsapp' })
    ;(adapter as any).platform = 'whatsapp'
    const binding = {
      ...makeBinding({ approvalChannel: 'chat' }),
      platform: 'whatsapp' as const,
      channelId: 'wa-1',
    }

    await renderer.handle(
      {
        type: 'permission_request',
        sessionId: 's',
        request: {
          requestId: 'r1',
          toolName: 'bash',
          description: 'run tests',
        },
      } as SessionEvent,
      binding,
      adapter,
    )

    expect(adapter.calls.filter((c) => c.kind === 'sendButtons')).toHaveLength(0)
    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    expect(sends).toHaveLength(1)
    expect(sends[0]!.text).toContain('desktop app')
  })

  it('plan_submitted on WhatsApp sends an informational desktop-only message', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter({ inlineButtons: false, messageEditing: false, markdown: 'whatsapp' })
    ;(adapter as any).platform = 'whatsapp'
    const binding = {
      ...makeBinding(),
      platform: 'whatsapp' as const,
      channelId: 'wa-1',
    }

    await renderer.handle(
      {
        type: 'plan_submitted',
        sessionId: 's',
        message: { id: 'm1', role: 'assistant', content: 'Plan ready' } as any,
      } as SessionEvent,
      binding,
      adapter,
    )

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    expect(sends).toHaveLength(1)
    expect(sends[0]!.text).toContain('plan is ready')
    expect(sends[0]!.text).toContain('desktop app')
  })
})

describe('Renderer — outbound deadlines', () => {
  const permission = {
    type: 'permission_request',
    sessionId: 's',
    request: { requestId: 'r1', toolName: 'bash', description: 'run tests' },
  }

  for (const blocked of ['placeholder', 'edit', 'continuation', 'rate limit']) {
    it(`delivers approval and next answer after a stuck ${blocked}`, async () => {
      const renderer = new Renderer({ requestTimeoutMs: 30 })
      const binding = makeBinding({ approvalChannel: 'chat' })
      const adapter = makeAdapter({ maxMessageLength: 6 })
      const { sendText, editMessage } = adapter
      const never = new Promise<never>(() => {})
      const limited = Object.assign(new Error('429'), { parameters: { retry_after: 86400 } })
      adapter.sendText = async (...args) => {
        const sent = await sendText(...args)
        if (blocked === 'placeholder' && sent.messageId === '1') return never
        if (blocked === 'continuation' && args[1] === 'middle') return never
        return sent
      }
      adapter.editMessage = async (...args) => {
        await editMessage(...args)
        if (args[2] !== 'abcdef') return
        if (blocked === 'edit') return never
        if (blocked === 'rate limit') throw limited
      }
      const results = await Promise.allSettled([
        ev.final('abcdefmiddletail'), ev.complete(), permission, ev.final('next'), ev.complete(),
      ].map(event => renderer.handle(event, binding, adapter)))
      const failed = results.filter(r => r.status === 'rejected')
      expect(failed).toHaveLength(1)
      expect(failed[0]!.reason.message).toContain(blocked === 'rate limit' ? '429' : 'timed out')
      expect(adapter.calls.slice(-3).map(c => c.kind)).toEqual(['sendButtons', 'sendText', 'editMessage'])
      expect(adapter.calls.at(-1)?.text).toBe('next')
      expect(adapter.calls.at(-1)?.messageId).toBe(adapter.calls.at(-2)?.messageId)
      expect(adapter.calls.slice(0, -3).map(c => c.text)).toEqual([
        '💭 thinking…', 'abcdef',
        ...(blocked === 'edit' ? ['abcdef'] : []),
        ...(['placeholder', 'continuation'].includes(blocked) ? ['middle'] : []),
        ...(blocked === 'placeholder' ? ['tail'] : []),
      ])
    }, 1500)
  }

  it('ignores a placeholder receipt released while the next bubble is active', async () => {
    const renderer = new Renderer({ requestTimeoutMs: 30 })
    const binding = makeBinding()
    const adapter = makeAdapter()
    const send = adapter.sendText
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    adapter.sendText = async (...args) => {
      adapter.sendText = send
      const receipt = await send(...args)
      await gate
      return receipt
    }
    await expect(renderer.handle(ev.toolStart(), binding, adapter)).rejects.toThrow('timed out')
    await play(renderer, binding, adapter, [ev.final('first'), ev.complete(), ev.final('second')])
    release()
    await Bun.sleep(1)
    await renderer.handle(ev.complete(), binding, adapter)
    expect(adapter.calls.map(c => [c.kind, c.messageId])).toEqual([
      ['sendText', '1'], ['sendText', '2'], ['sendText', '3'], ['editMessage', '3'],
    ])
    expect(adapter.calls.at(-1)?.text).toBe('second')
  })

  it('sends the full streaming answer after a first delta timeout and ignores its late receipt', async () => {
    const renderer = new Renderer({ requestTimeoutMs: 30 })
    const binding = makeBinding({ responseMode: 'streaming' })
    const adapter = makeAdapter()
    const send = adapter.sendText
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    adapter.sendText = async (...args) => {
      adapter.sendText = send
      const receipt = await send(...args)
      await gate
      return receipt
    }
    await expect(renderer.handle(ev.delta('half'), binding, adapter)).rejects.toThrow('timed out')
    await play(renderer, binding, adapter, [ev.delta(' more'), ev.final('half more!'), ev.delta('next')])
    release()
    await Bun.sleep(1)
    await play(renderer, binding, adapter, [ev.final('next answer'), ev.complete()])
    expect(adapter.calls.map(c => [c.kind, c.messageId, c.text])).toEqual([
      ['sendText', '1', 'half'], ['sendText', '2', 'half more!'],
      ['sendText', '3', 'next'], ['editMessage', '3', 'next answer'],
    ])
  })

  for (const prompt of ['buttons', 'text', 'tool']) {
    it(`delivers ${prompt} after a streaming preview edit timeout and sends later segments once`, async () => {
      const renderer = new Renderer({ requestTimeoutMs: 30 })
      const binding = makeBinding({ responseMode: 'streaming', showToolActivity: true, approvalChannel: 'chat' })
      const adapter = makeAdapter({ inlineButtons: prompt !== 'text' })
      const edit = adapter.editMessage
      adapter.editMessage = async (...args) => {
        adapter.editMessage = edit
        await edit(...args)
        return new Promise<never>(() => {})
      }
      await play(renderer, binding, adapter, [ev.delta('par'), ev.delta('t')])
      await renderer.handle(prompt === 'tool' ? ev.toolStart('Read') : permission, binding, adapter)
      expect(adapter.calls.map(c => c.kind)).toEqual([
        'sendText', 'editMessage', prompt === 'buttons' ? 'sendButtons' : 'sendText',
      ])
      expect(adapter.calls[2]?.text).toContain(prompt === 'tool' ? 'Read' : 'run tests')
      await play(renderer, binding, adapter, [
        ev.delta(' more'), ev.final('part more!'), ev.delta('next'), ev.final('next answer'), ev.complete(),
      ])
      expect(adapter.calls.slice(3).map(c => [c.kind, c.messageId, c.text])).toEqual([
        ['editMessage', '1', 'part more!'], ['sendText', '3', 'next'], ['editMessage', '3', 'next answer'],
      ])
    })
  }

  for (const responseMode of ['streaming', 'progress'] as const) {
    it(`delivers a new tool hint after a ${responseMode} preview send timeout`, async () => {
      const renderer = new Renderer({ requestTimeoutMs: 30 })
      const binding = makeBinding({ responseMode, showToolActivity: true })
      const adapter = makeAdapter()
      const send = adapter.sendText
      adapter.sendText = async (...args) => {
        adapter.sendText = send
        await send(...args)
        return new Promise<never>(() => {})
      }
      const first = responseMode === 'streaming' ? ev.delta('part') : ev.intermediate('part')
      await expect(renderer.handle(first, binding, adapter)).rejects.toThrow('timed out')
      await play(renderer, binding, adapter, [ev.toolStart('Read'), ev.final('answer'), ev.complete()])
      expect(adapter.calls[1]?.text).toContain('Read')
      expect(adapter.calls.filter(c => c.text === 'answer')).toHaveLength(1)
    })
  }

  it('reports the approval send failure even after a preview timeout', async () => {
    const renderer = new Renderer()
    const binding = makeBinding({ responseMode: 'streaming', approvalChannel: 'chat' })
    const adapter = makeAdapter()
    const edit = adapter.editMessage
    adapter.editMessage = async () => {
      adapter.editMessage = edit
      throw new Error('edit timed out')
    }
    adapter.sendButtons = async () => { throw new Error('approval failed') }
    await renderer.handle(ev.delta('part'), binding, adapter)
    await expect(renderer.handle(permission, binding, adapter)).rejects.toThrow('approval failed')
    await play(renderer, binding, adapter, [ev.final('part'), ev.complete()])
    expect(adapter.calls.map(c => [c.messageId, c.text])).toEqual([['1', 'part'], ['1', 'part']])
  })

  it('shows a repeated tool after a progress status edit timeout', async () => {
    const renderer = new Renderer()
    const binding = makeBinding({ responseMode: 'progress' })
    const adapter = makeAdapter()
    const edit = adapter.editMessage
    adapter.editMessage = async (...args) => {
      adapter.editMessage = edit
      await edit(...args)
      throw new Error('edit timed out')
    }
    await renderer.handle(ev.toolStart('Read'), binding, adapter)
    await expect(renderer.handle(ev.toolResult(), binding, adapter)).rejects.toThrow('timed out')
    await play(renderer, binding, adapter, [ev.toolStart('Read'), ev.final('answer'), ev.complete()])
    expect(adapter.calls.map(c => c.text)).toEqual([
      '🔧 Read…', '💭 thinking…', '🔧 Read…', '💭 thinking…', 'answer',
    ])
  })

  for (const blocked of ['tool', 'typing']) {
    it(`sends the full streaming answer once after a mid-stream ${blocked} timeout`, async () => {
      const renderer = new Renderer({ requestTimeoutMs: 30 })
      const binding = makeBinding({ responseMode: 'streaming', showToolActivity: blocked !== 'typing' })
      const adapter = makeAdapter()
      const never = new Promise<never>(() => {})
      if (blocked === 'tool') {
        const send = adapter.sendText
        adapter.sendText = async (...args) => {
          adapter.sendText = send
          await send(...args)
          return never
        }
      } else {
        adapter.sendTyping = () => never
      }
      await expect(renderer.handle(ev.toolStart(), binding, adapter)).rejects.toThrow('timed out')
      await play(renderer, binding, adapter, [ev.delta(' more'), ev.final('full answer'), ev.complete()])
      expect(adapter.calls.filter(c => c.text === 'full answer').map(c => c.kind)).toEqual(['sendText'])
      expect(adapter.calls.some(c => c.text === ' more')).toBe(false)
    })
  }

  it('edits the same message after a scheduled preview timeout without delivery', async () => {
    const renderer = new Renderer({ requestTimeoutMs: 30 })
    const binding = makeBinding({ responseMode: 'streaming' })
    const adapter = makeAdapter()
    const edit = adapter.editMessage
    let started!: () => void
    const editing = new Promise<void>(resolve => { started = resolve })
    adapter.editMessage = async (...args) => {
      adapter.editMessage = edit
      expect(args.slice(1, 3)).toEqual(['1', 'ab'])
      started()
      return new Promise<never>(() => {})
    }
    await play(renderer, binding, adapter, [ev.delta('a'), ev.delta('b')])
    await editing
    await play(renderer, binding, adapter, [ev.final('ab'), ev.complete()])
    expect(adapter.calls.map(c => [c.kind, c.messageId, c.text])).toEqual([
      ['sendText', '1', 'a'], ['editMessage', '1', 'ab'],
    ])
  }, 6000)

  for (const operation of ['send', 'edit']) {
    it(`bounds attempts for a timed-out final streaming ${operation} and delivers the next segment`, async () => {
      const renderer = new Renderer({ requestTimeoutMs: 30 })
      const binding = makeBinding({ responseMode: 'streaming' })
      const adapter = makeAdapter()
      if (operation === 'edit') await renderer.handle(ev.delta('part'), binding, adapter)
      const { sendText, editMessage } = adapter
      adapter.sendText = async (...args) => {
        const sent = await sendText(...args)
        return args[1] === 'first' ? new Promise<never>(() => {}) : sent
      }
      adapter.editMessage = async (...args) => {
        await editMessage(...args)
        return new Promise<never>(() => {})
      }
      await expect(renderer.handle(ev.final('first'), binding, adapter)).rejects.toThrow('timed out')
      await play(renderer, binding, adapter, [ev.final('second'), ev.complete()])
      expect(adapter.calls.map(c => c.text)).toEqual(operation === 'edit'
        ? ['part', 'first', 'first', 'second'] : ['first', 'second'])
    })
  }

  for (const responseMode of ['streaming', 'final_only'] as const) {
    it(`does not replay a timed-out ${responseMode} send on completion or the next run`, async () => {
      const renderer = new Renderer({ requestTimeoutMs: 30 })
      const binding = makeBinding({ responseMode })
      const adapter = makeAdapter()
      const send = adapter.sendText
      adapter.sendText = async (...args) => {
        adapter.sendText = send
        await send(...args)
        return new Promise<never>(() => {})
      }
      const first = responseMode === 'streaming'
        ? [ev.delta('old'), ev.final('old'), ev.complete()]
        : [ev.final('old'), ev.complete()]
      const results = await Promise.allSettled(first.map(event => renderer.handle(event, binding, adapter)))
      expect(results.filter(r => r.status === 'rejected')).toHaveLength(1)
      await play(renderer, binding, adapter, [ev.final('new'), ev.complete()])
      expect(adapter.calls.map(c => c.text)).toEqual(['old', 'new'])
    })
  }

  it('gives every chunk a fresh deadline', async () => {
    const renderer = new Renderer({ requestTimeoutMs: 100 })
    const adapter = makeAdapter({ maxMessageLength: 2 })
    const send = adapter.sendText
    adapter.sendText = async (...args) => {
      await Bun.sleep(40)
      return send(...args)
    }
    await play(renderer, makeBinding(), adapter, [ev.final('abcdefgh'), ev.complete()])
    expect(adapter.calls.slice(1).map(c => c.text)).toEqual(['ab', 'cd', 'ef', 'gh'])
  })
})

describe('Renderer delivery outcomes', () => {
  const rejected = Object.assign(new Error('bad request'), { status: 400 })
  for (const responseMode of ['streaming', 'progress', 'final_only'] as const) {
    for (const failure of ['rejection', 'disconnect', 'persistent rejection']) {
      it(`${responseMode}: bounds final sends after ${failure} and consumes the run`, async () => {
        const renderer = new Renderer()
        const binding = makeBinding({ responseMode })
        const adapter = makeAdapter({ messageEditing: false })
        const send = adapter.sendText
        let attempts = 0
        adapter.sendText = async (...args) => {
          if (args[1] === 'answer') {
            attempts++
            if (failure === 'disconnect') throw new Error('ECONNRESET')
            if (attempts === 1 || failure === 'persistent rejection') throw rejected
          }
          return send(...args)
        }
        const results = await Promise.allSettled([ev.final('answer'), ev.complete()]
          .map(event => renderer.handle(event, binding, adapter)))
        expect(results.some(result => result.status === 'rejected')).toBe(failure !== 'rejection')
        expect(attempts).toBe(failure === 'disconnect' ? 1 : 2)
        await play(renderer, binding, adapter, [ev.final('next'), ev.complete()])
        expect(adapter.calls.filter(call => call.text !== '💭 thinking…').map(call => call.text))
          .toEqual(failure === 'rejection' ? ['answer', 'next'] : ['next'])
      })
    }
  }

  it('recovers when preview and final sends are both rejected', async () => {
    const adapter = makeAdapter()
    const send = adapter.sendText
    const attempts: string[] = []
    adapter.sendText = async (...args) => {
      attempts.push(args[1])
      if (args[1] === 'half' || attempts.filter(text => text === 'full').length === 1) throw rejected
      return send(...args)
    }
    await play(new Renderer(), makeBinding({ responseMode: 'streaming' }), adapter,
      [ev.delta('half'), ev.final('full'), ev.complete(), ev.final('next')])
    expect(attempts).toEqual(['half', 'half', 'full', 'full', 'next'])
    expect(adapter.calls.map(call => call.text)).toEqual(['full', 'next'])
  })

  it('re-edits identical final text after an approval preview timed out without delivery', async () => {
    const adapter = makeAdapter()
    const edit = adapter.editMessage
    adapter.editMessage = async () => {
      adapter.editMessage = edit
      throw new Error('timeout')
    }
    await play(new Renderer(), makeBinding({ responseMode: 'streaming', approvalChannel: 'chat' }), adapter,
      [ev.delta('a'), ev.delta('b'), { type: 'permission_request', sessionId: 's',
        request: { requestId: 'r', toolName: 'read' } }, ev.final('ab'), ev.complete()])
    expect(adapter.calls.map(call => call.kind)).toEqual(['sendText', 'sendButtons', 'editMessage'])
    expect(adapter.calls.at(-1)).toMatchObject({ messageId: '1', text: 'ab' })
  })

  for (const type of ['permission_request', 'error']) {
    it(`drops queued status edits before ${type}`, async () => {
      const renderer = new Renderer()
      const binding = makeBinding({ approvalChannel: 'chat' })
      const adapter = makeAdapter()
      const events = Array.from({ length: 10 }, (_, i) => [ev.toolStart(String(i)), ev.toolResult()]).flat()
      events.push({ type, sessionId: 's', request: { requestId: 'r', toolName: 'read' }, error: 'oops' })
      await Promise.all(events.map(event => renderer.handle(event, binding, adapter)))
      expect(adapter.calls.map(call => call.kind)).toEqual(['sendText', type === 'error' ? 'sendText' : 'sendButtons'])
    })
  }
})

it('does not run a pending streaming edit after binding removal', async () => {
  const renderer = new Renderer()
  const binding = makeBinding({ responseMode: 'streaming' })
  const adapter = makeAdapter()
  await play(renderer, binding, adapter, [ev.delta('old'), ev.delta(' tail')])
  renderer.removeBinding(binding.id)
  await play(renderer, binding, adapter, [ev.final('new'), ev.complete()])
  await Bun.sleep(3650)
  expect(adapter.calls.map(call => call.text)).toEqual(['old', 'new'])
}, 6000)

it('retains the preview ID when typing times out after the whole answer', async () => {
  const renderer = new Renderer()
  const binding = makeBinding({ responseMode: 'streaming', showToolActivity: false })
  const adapter = makeAdapter()
  adapter.sendTyping = async () => { throw new Error('typing timed out') }
  await renderer.handle(ev.delta('answer'), binding, adapter)
  await expect(renderer.handle(ev.toolStart(), binding, adapter)).rejects.toThrow('timed out')
  await play(renderer, binding, adapter, [ev.final('answer'), ev.complete()])
  expect(adapter.calls.map(c => [c.kind, c.messageId])).toEqual([['sendText', '1'], ['editMessage', '1']])
})

describe('Renderer send backoff and confirmed previews', () => {
  const limited = Object.assign(new Error('429'), { error_code: 429, parameters: { retry_after: 0.02 } })
  const rejected = Object.assign(new Error('bad request'), { status: 400 })
  const forbidden = Object.assign(new Error('forbidden'), { status: 403 })

  for (const responseMode of ['streaming', 'progress'] as const) {
    for (const [label, error] of [
      ['ECONNREFUSED', Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })],
      ['ENOTFOUND', Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' })],
      ['EAI_AGAIN', Object.assign(new Error('lookup failed'), { code: 'EAI_AGAIN' })],
      ['401', { response: { status: 401 } }],
      ['413', { response: { status: 413 } }],
    ] as const) {
      it(`${responseMode}: retries a final edit after ${label} without duplicating the answer`, async () => {
        const renderer = new Renderer()
        const adapter = makeAdapter()
        const edit = adapter.editMessage
        let attempts = 0
        adapter.editMessage = async (...args) => {
          await edit(...args)
          if (args[2] === 'complete answer' && ++attempts === 1) throw error
        }
        const binding = makeBinding({ responseMode })
        if (responseMode === 'streaming') {
          await renderer.handle(ev.delta('half'), binding, adapter)
        } else {
          await renderer.handle(ev.toolStart('Read'), binding, adapter)
        }
        await play(renderer, binding, adapter, [ev.final('complete answer'), ev.complete()])
        expect(adapter.calls.filter(call => call.kind === 'sendText')).toHaveLength(1)
        expect(adapter.calls.filter(call => call.kind === 'editMessage' && call.text === 'complete answer'))
          .toHaveLength(2)
      })
    }
  }

  for (const responseMode of ['streaming', 'progress', 'final_only'] as const) {
    it(`${responseMode}: waits for retry_after and retries only the failed chunk`, async () => {
      const adapter = makeAdapter({ messageEditing: false, maxMessageLength: 4 })
      const send = adapter.sendText
      const attempts: string[] = []
      const start = performance.now()
      adapter.sendText = async (...args) => {
        if (args[1] === '💭 thinking…') return send(...args)
        attempts.push(args[1])
        if (attempts.length === 1 || attempts.length === 3) throw limited
        return send(...args)
      }
      await play(new Renderer(), makeBinding({ responseMode }), adapter, [ev.final('headtail'), ev.complete()])
      expect(performance.now() - start).toBeGreaterThanOrEqual(35)
      expect(attempts).toEqual(['head', 'head', 'tail', 'tail'])
      expect(adapter.calls.slice(-2).map(c => c.text)).toEqual(['head', 'tail'])
    })
  }

  for (const responseMode of ['streaming', 'progress'] as const) {
    it(`${responseMode}: retries the answer independently after repeated preview rate limits`, async () => {
      const renderer = new Renderer()
      const binding = makeBinding({ responseMode })
      const adapter = makeAdapter()
      const send = adapter.sendText
      let attempts = 0
      adapter.sendText = async (...args) => {
        if (++attempts <= 3) throw limited
        return send(...args)
      }
      const streaming = responseMode === 'streaming'
      await expect(renderer.handle(streaming ? ev.delta('a') : ev.final('answer'), binding, adapter))
        .rejects.toBe(limited)
      if (streaming) await renderer.handle(ev.final('answer'), binding, adapter)
      await renderer.handle(ev.complete(), binding, adapter)
      expect(attempts).toBe(4)
      expect(adapter.calls.map(c => c.text)).toEqual(['answer'])
    })
  }

  it('uses the confirmed timer edit when the final edit is rejected', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'streaming', editIntervalMs: 3500 })
    const edit = adapter.editMessage
    adapter.editMessage = async (...args) => {
      adapter.editMessage = async () => { throw rejected }
      await edit(...args)
    }
    await play(renderer, binding, adapter, [ev.delta('a'), ev.delta('b')])
    await Bun.sleep(3650)
    await play(renderer, binding, adapter, [ev.final('ab'), ev.complete()])
    expect(adapter.calls.map(c => c.kind)).toEqual(['sendText', 'editMessage'])
  }, 6000)

  for (const errors of [[limited, limited], [limited, rejected], [rejected, limited], [forbidden],
    [Object.assign(new Error('429'), { parameters: { retry_after: 11 } })]]) {
    it(`reports ${errors.map(e => e.message).join(' then ')} within one send retry budget`, async () => {
      const adapter = makeAdapter()
      let attempts = 0
      adapter.sendText = async () => { throw errors[attempts++] }
      await expect(new Renderer().handle(ev.final('answer'), makeBinding({ responseMode: 'streaming' }), adapter))
        .rejects.toBe(errors.at(-1))
      expect(attempts).toBe(errors.length)
    })
  }

  it('cancels a pending send retry when the binding is removed', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'streaming' })
    let attempts = 0
    adapter.sendText = async () => { attempts++; throw limited }
    const result = renderer.handle(ev.final('answer'), binding, adapter)
    await Bun.sleep(2)
    renderer.removeBinding(binding.id)
    await expect(result).rejects.toThrow()
    expect(attempts).toBe(1)
  })

  it('stops previews on 403 but allows the final answer and the next segment', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'streaming' })
    const send = adapter.sendText
    adapter.sendText = async () => { adapter.sendText = send; throw forbidden }
    await expect(renderer.handle(ev.delta('a'), binding, adapter)).rejects.toBe(forbidden)
    await play(renderer, binding, adapter, [ev.delta('b'), ev.delta('c'), ev.final('abc'), ev.delta('next'), ev.complete()])
    expect(adapter.calls.map(c => c.text)).toEqual(['abc', 'next'])
  })

  for (const message of ['WhatsApp worker is not running', 'Not connected', 'Connection Closed']) {
    it(`WhatsApp send failure: ${message}`, async () => {
      const adapter = makeAdapter()
      const send = adapter.sendText
      adapter.sendText = async () => { adapter.sendText = send; throw new Error(message) }
      const binding = { ...makeBinding({ responseMode: 'streaming' }), platform: 'whatsapp' as const }
      const result = new Renderer().handle(ev.final('answer'), binding, adapter)
      if (message === 'Connection Closed') {
        await expect(result).rejects.toThrow(message)
        expect(adapter.calls).toHaveLength(0)
      } else {
        await result
        expect(adapter.calls.map(c => c.text)).toEqual(['answer'])
      }
    })
  }

  it('sends just the tail after a rejected final edit of the confirmed first chunk', async () => {
    const adapter = makeAdapter({ maxMessageLength: 4 })
    adapter.editMessage = async () => { throw rejected }
    await play(new Renderer(), makeBinding({ responseMode: 'streaming' }), adapter,
      [ev.delta('head'), ev.final('headtail'), ev.complete()])
    expect(adapter.calls.map(c => c.text)).toEqual(['head', 'tail'])
  })

  it('compares confirmed first chunks after trimming surrounding whitespace', async () => {
    const adapter = makeAdapter({ maxMessageLength: 4 })
    adapter.editMessage = async () => { throw rejected }
    await play(new Renderer(), makeBinding({ responseMode: 'streaming' }), adapter,
      [ev.delta('head '), ev.final('head TAIL'), ev.complete()])
    expect(adapter.calls.map(c => c.text)).toEqual(['head ', ' TAI', 'L'])
  })

  it('does not duplicate a newline-terminated confirmed first chunk', async () => {
    const adapter = makeAdapter({ maxMessageLength: 8 })
    adapter.editMessage = async () => { throw rejected }
    await play(new Renderer(), makeBinding({ responseMode: 'streaming' }), adapter,
      [ev.delta('ANSWER\n'), ev.final('ANSWER\nTAIL'), ev.complete()])
    expect(adapter.calls.map(c => c.text)).toEqual(['ANSWER\n', '\nTAIL'])
  })

  // Regression: a8840387 had no coverage for an uncertain edit followed by a
  // rejection after the confirmed first chunk. The tail must still be sent
  // without duplicating HEAD1234.
  it('sends each tail after an uncertain then rejected final edit of a confirmed chunk', async () => {
    const adapter = makeAdapter({ maxMessageLength: 8 })
    const rejectedEdit = Object.assign(new Error('bad request'), { status: 400 })
    let attempts = 0
    adapter.editMessage = async () => {
      attempts++
      if (attempts === 1) throw new Error('ECONNRESET')
      throw rejectedEdit
    }
    await play(new Renderer(), makeBinding({ responseMode: 'streaming' }), adapter, [
      ev.delta('HEAD1234'),
      ev.final('HEAD1234MIDD5678TAIL'),
      ev.complete(),
    ])
    expect(adapter.calls.map(c => c.text)).toEqual(['HEAD1234', 'MIDD5678', 'TAIL'])
    expect(attempts).toBe(2)
  })

  it('keeps the previous confirmed text when a preview edit times out', async () => {
    const adapter = makeAdapter()
    let attempts = 0
    adapter.editMessage = async () => { throw attempts++ ? rejected : new Error('timeout') }
    await play(new Renderer(), makeBinding({ responseMode: 'streaming', showToolActivity: true }), adapter,
      [ev.delta('a'), ev.delta('b'), ev.toolStart(), ev.final('ab'), ev.complete()])
    expect(adapter.calls.at(-1)?.text).toBe('ab')
    expect(attempts).toBe(2)
  })

  it('consumes a confirmed tool preview once, preserving identical text in a new segment', async () => {
    const adapter = makeAdapter()
    await play(new Renderer(), makeBinding({ responseMode: 'streaming', showToolActivity: true }), adapter,
      [ev.delta('a'), ev.delta('b'), ev.toolStart(), ev.final('ab'), ev.final('ab'), ev.complete()])
    expect(adapter.calls.filter(c => c.text === 'ab').map(c => c.kind)).toEqual(['editMessage', 'sendText'])
  })
})
