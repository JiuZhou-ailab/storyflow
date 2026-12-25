/**
 * MessagingGateway — inline button press access gating. Regression for
 * PR #348 review item "Block #1: Inline buttons completely bypass access
 * control".
 *
 * Telegram inline buttons are visible to every member of a supergroup
 * topic, so without this gate any non-owner can tap `bind:`, `perm:`, or
 * `plan:` callback buttons and bypass the text-side filter. The gate
 * checks workspace-owner status for `bind:` and binding-level access
 * for `perm:`/`plan:`.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ISessionManager } from '@craft-agent/server-core/handlers'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { MessagingGateway } from '../gateway'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { outboundSignal } from '../outbound-request'
import type {
  ButtonPress,
  IncomingMessage,
  MessagingConfig,
  PlatformAdapter,
} from '../types'

let storageDir: string

beforeEach(() => {
  storageDir = mkdtempSync(join(tmpdir(), 'gateway-btn-'))
})

afterEach(() => {
  rmSync(storageDir, { recursive: true, force: true })
})

interface FakeAdapter extends PlatformAdapter {
  fireButton: (press: ButtonPress) => Promise<void>
  fireMessage: (msg: IncomingMessage) => Promise<void>
  sent: string[]
}

function makeFakeAdapter(): FakeAdapter {
  let buttonHandler: ((press: ButtonPress) => Promise<void>) | null = null
  let messageHandler: ((msg: IncomingMessage) => Promise<void>) | null = null
  const sent: string[] = []
  const adapter = {
    platform: 'telegram' as const,
    capabilities: {
      messageEditing: true,
      inlineButtons: true,
      maxButtons: 10,
      maxMessageLength: 4096,
      markdown: 'v2' as const,
      webhookSupport: false,
    },
    initialize: async () => {},
    destroy: async () => {},
    isConnected: () => true,
    onMessage(h: (msg: IncomingMessage) => Promise<void>) {
      messageHandler = h
    },
    onButtonPress(h: (press: ButtonPress) => Promise<void>) {
      buttonHandler = h
    },
    sendText: mock(async (_channelId: string, text: string) => {
      sent.push(text)
      return { platform: 'telegram', channelId: _channelId, messageId: String(sent.length) }
    }),
    editMessage: async () => {},
    sendButtons: async () => ({ platform: 'telegram' as const, channelId: '', messageId: '0' }),
    sendTyping: async () => {},
    sendFile: async () => ({ platform: 'telegram' as const, channelId: '', messageId: '0' }),
  } as unknown as FakeAdapter
  ;(adapter as { sent: string[] }).sent = sent
  ;(adapter as { fireButton: (press: ButtonPress) => Promise<void> }).fireButton = (press) =>
    buttonHandler!(press)
  ;(adapter as { fireMessage: (msg: IncomingMessage) => Promise<void> }).fireMessage = (msg) =>
    messageHandler!(msg)
  return adapter
}

function makeStubSessionManager(): ISessionManager {
  return {
    getSession: async (id: string) => ({ id, name: id } as never),
    sendMessage: mock(async () => {}),
    cancelProcessing: async () => {},
    respondToPermission: mock(() => true),
    acceptPlan: mock(async () => {}),
    setPendingPlanExecution: mock(async () => {}),
    clearPendingPlanExecution: mock(async () => {}),
    setAutomationBinder: () => {},
  } as unknown as ISessionManager
}

interface Harness {
  gateway: MessagingGateway
  adapter: FakeAdapter
  sessionManager: ISessionManager
  workspaceConfig: MessagingConfig
}

async function makeHarness(args: { workspaceConfig: MessagingConfig }): Promise<Harness> {
  const sessionManager = makeStubSessionManager()
  const gateway = new MessagingGateway({
    sessionManager,
    workspaceId: 'ws-test',
    storageDir,
    getWorkspaceConfig: () => args.workspaceConfig,
  })
  const adapter = makeFakeAdapter()
  gateway.registerAdapter(adapter)
  await gateway.start()
  return { gateway, adapter, sessionManager, workspaceConfig: args.workspaceConfig }
}

function buildPress(overrides: Partial<ButtonPress> = {}): ButtonPress {
  return {
    platform: 'telegram',
    channelId: 'chat-1',
    messageId: '1',
    senderId: 'sender-A',
    buttonId: 'bind:sess-A',
    ...overrides,
  }
}

describe('MessagingGateway button-press access gate', () => {
  it('replies to a bind: button when the binding write fails and accepts a retry', async () => {
    const { gateway, adapter } = await makeHarness({ workspaceConfig: { enabled: true, platforms: {} } })
    const path = join(storageDir, 'bindings.json')
    mkdirSync(path)
    const press = buildPress({ threadId: 7 })

    await expect(adapter.fireButton(press)).resolves.toBeUndefined()
    expect(adapter.sendText).toHaveBeenCalledWith('chat-1', 'Could not bind this chat. Please try again later.', { threadId: 7 })
    expect(gateway.getBindingStore().getAll()).toEqual([])

    rmSync(path, { recursive: true })
    await adapter.fireButton(press)
    expect(adapter.sent.at(-1)).toBe('Bound to "sess-A"')
    expect(gateway.getBindingStore().findByChannel('telegram', 'chat-1', 7)?.sessionId).toBe('sess-A')
  })

  it('rejects bind: button press from non-owner on locked-down workspace', async () => {
    const h = await makeHarness({
      workspaceConfig: {
        enabled: true,
        platforms: {
          telegram: {
            enabled: true,
            accessMode: 'owner-only',
            owners: [{ userId: 'owner-1', addedAt: 0 }],
          },
        },
      },
    })
    await h.adapter.fireButton(buildPress({ buttonId: 'bind:sess-A', senderId: 'stranger' }))
    // No "Bound to" reply emitted; only the friendly rejection (or nothing
    // if the cooldown bites). Either way: NO bind side-effect.
    expect(h.adapter.sent.some((s) => s.includes('Bound to'))).toBe(false)
    // The friendly rejection should land at least once.
    expect(h.adapter.sent.some((s) => s.includes('private'))).toBe(true)
  })

  it('allows bind: button press from workspace owner', async () => {
    const h = await makeHarness({
      workspaceConfig: {
        enabled: true,
        platforms: {
          telegram: {
            enabled: true,
            accessMode: 'owner-only',
            owners: [{ userId: 'owner-1', addedAt: 0 }],
          },
        },
      },
    })
    await h.adapter.fireButton(buildPress({ buttonId: 'bind:sess-A', senderId: 'owner-1' }))
    expect(h.adapter.sent.some((s) => s.includes('Bound to'))).toBe(true)
  })

  it('rejects perm: button press from non-binding-allow-list sender', async () => {
    const h = await makeHarness({
      workspaceConfig: {
        enabled: true,
        platforms: { telegram: { enabled: true, accessMode: 'open' } },
      },
    })
    // Bind a session in allow-list mode that excludes Bob.
    h.gateway.getBindingStore().bind(
      'ws-test',
      'sess-A',
      'telegram',
      'chat-1',
      undefined,
      { accessMode: 'allow-list', allowedSenderIds: ['alice'] },
    )

    await h.adapter.fireButton(
      buildPress({
        buttonId: 'perm:allow:request-1',
        channelId: 'chat-1',
        senderId: 'bob',
      }),
    )

    // respondToPermission must NOT have been called.
    expect(h.sessionManager.respondToPermission).not.toHaveBeenCalled()
    expect(h.adapter.sent.some((s) => s.includes('allow-list'))).toBe(true)
  })

  it('allows perm: button press from binding-allow-list sender', async () => {
    const h = await makeHarness({
      workspaceConfig: {
        enabled: true,
        platforms: { telegram: { enabled: true, accessMode: 'open' } },
      },
    })
    h.gateway.getBindingStore().bind(
      'ws-test',
      'sess-A',
      'telegram',
      'chat-1',
      undefined,
      { accessMode: 'allow-list', allowedSenderIds: ['alice'] },
    )
    await h.adapter.fireButton(
      buildPress({
        buttonId: 'perm:allow:request-1',
        channelId: 'chat-1',
        senderId: 'alice',
      }),
    )
    expect(h.sessionManager.respondToPermission).toHaveBeenCalled()
  })

  it('silent-drops bot senders on button press (no reply, no side-effect)', async () => {
    const h = await makeHarness({
      workspaceConfig: {
        enabled: true,
        platforms: {
          telegram: {
            enabled: true,
            accessMode: 'owner-only',
            owners: [{ userId: 'owner-1', addedAt: 0 }],
          },
        },
      },
    })
    await h.adapter.fireButton(
      buildPress({ buttonId: 'bind:sess-A', senderId: 'bot-id', senderIsBot: true }),
    )
    expect(h.adapter.sent.length).toBe(0)
  })

  it('non-owner perm: rejection lands the sender in the pending store', async () => {
    const h = await makeHarness({
      workspaceConfig: {
        enabled: true,
        platforms: { telegram: { enabled: true, accessMode: 'open' } },
      },
    })
    const binding = h.gateway.getBindingStore().bind(
      'ws-test',
      'sess-A',
      'telegram',
      'chat-1',
      undefined,
      { accessMode: 'allow-list', allowedSenderIds: ['alice'] },
    )
    await h.adapter.fireButton(
      buildPress({
        buttonId: 'perm:allow:request-1',
        channelId: 'chat-1',
        senderId: 'bob',
      }),
    )
    const pending = h.gateway.getPendingStore().list('telegram')
    expect(pending).toHaveLength(1)
    expect(pending[0]!.userId).toBe('bob')
    expect(pending[0]!.reason).toBe('not-on-binding-allowlist')
    expect(pending[0]!.bindingId).toBe(binding.id)
  })
})

describe('plan buttons are scoped to the issuing binding', () => {
  async function setupPlan() {
    const h = await makeHarness({ workspaceConfig: { enabled: true, platforms: {} } })
    const store = h.gateway.getBindingStore()
    const binding = store.bind('ws-test', 'sess-A', 'telegram', 'chat-1', undefined, { accessMode: 'open' }, 7)
    const tokens = h.gateway['planTokens']
    const token = tokens.issue(binding.id, binding.sessionId, '/plan.md')
    const press = (action: 'accept' | 'compact', threadId?: number) =>
      h.adapter.fireButton(buildPress({ buttonId: `plan:${action}:${token}`, threadId }))
    return { ...h, store, tokens, token, press }
  }

  it('revokes the token on /unbind before any stale Accept press', async () => {
    const { adapter, store, tokens, token, press, sessionManager } = await setupPlan()
    await adapter.fireMessage({ ...buildPress({ threadId: 7 }), text: '/unbind', timestamp: Date.now(), raw: {} })
    expect(store.findByChannel('telegram', 'chat-1', 7)).toBeUndefined()
    expect(tokens.resolve(token)).toBeNull()
    await press('accept', 7)
    expect(sessionManager.acceptPlan).not.toHaveBeenCalled()
  })

  it('ignores both actions after the topic is rebound to another session', async () => {
    const { store, tokens, token, press, sessionManager } = await setupPlan()
    store.bind('ws-test', 'sess-B', 'telegram', 'chat-1', undefined, { accessMode: 'open' }, 7)
    await press('accept', 7)
    await press('compact', 7)
    expect(sessionManager.acceptPlan).not.toHaveBeenCalled()
    expect(sessionManager.setPendingPlanExecution).not.toHaveBeenCalled()
    expect(tokens.resolve(token)).not.toBeNull()
  })

  it('ignores Accept without a topic and accepts once in the original topic', async () => {
    const { press, sessionManager, tokens, token } = await setupPlan()
    await press('accept')
    expect(sessionManager.acceptPlan).not.toHaveBeenCalled()
    await press('accept', 7)
    expect(sessionManager.acceptPlan).toHaveBeenCalledWith('sess-A', '/plan.md')
    expect(tokens.resolve(token)).toBeNull()
  })

  it.each([true, false])('only claims a compact approval that is still pending (pending=%s)', async pending => {
    const { gateway, press, sessionManager } = await setupPlan()
    sessionManager.getPendingPlanExecution = () => pending
      ? { planPath: '/plan.md', awaitingCompaction: false, executionDispatched: false }
      : null
    sessionManager.markPendingPlanExecutionDispatched = mock(async () => {})
    await press('compact', 7)
    const event = { type: 'info', sessionId: 'sess-A', statusType: 'compaction_complete', message: 'Compacted' }
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'all' }, event)
    await Promise.resolve()
    expect(sessionManager.markPendingPlanExecutionDispatched).toHaveBeenCalledTimes(pending ? 1 : 0)
    expect(sessionManager.acceptPlan).toHaveBeenCalledTimes(pending ? 1 : 0)
  })

  it('ignores automatic compaction and claims only once after the queued command finishes', async () => {
    const { gateway, press, sessionManager } = await setupPlan()
    let awaitingCompaction = true
    sessionManager.getPendingPlanExecution = () => ({ planPath: '/plan.md', awaitingCompaction, executionDispatched: false })
    sessionManager.markPendingPlanExecutionDispatched = mock(async () => {})
    await press('compact', 7)
    const complete = () => gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'all' },
      { type: 'info', sessionId: 'sess-A', statusType: 'compaction_complete', message: 'Compacted' })
    complete()
    expect(sessionManager.markPendingPlanExecutionDispatched).not.toHaveBeenCalled()
    awaitingCompaction = false
    complete()
    complete()
    await Promise.resolve()
    expect(sessionManager.markPendingPlanExecutionDispatched).toHaveBeenCalledTimes(1)
    expect(sessionManager.acceptPlan).toHaveBeenCalledTimes(1)
  })

  it('clears the host intent if the compact command was rejected', async () => {
    const { press, sessionManager } = await setupPlan()
    sessionManager.sendMessage = mock(async () => { throw new Error('rejected') })
    await press('compact', 7)
    expect(sessionManager.clearPendingPlanExecution).toHaveBeenCalledWith('sess-A', '/plan.md')
  })

  it('gives manual recovery instructions without retrying an uncertain approval', async () => {
    const { gateway, press, sessionManager, adapter } = await setupPlan()
    sessionManager.getPendingPlanExecution = () => ({ planPath: '/plan.md', awaitingCompaction: false, executionDispatched: false })
    sessionManager.markPendingPlanExecutionDispatched = mock(async () => {})
    sessionManager.acceptPlan = mock(async () => { throw new Error('lost response') })
    await press('compact', 7)
    await gateway['finishPendingCompactAccept']('sess-A')
    await gateway['finishPendingCompactAccept']('sess-A')
    expect(sessionManager.acceptPlan).toHaveBeenCalledTimes(1)
    expect(adapter.sent.at(-1)).toContain('manually')
  })

  it('preserves Compact without a topic and dispatches it in the original topic', async () => {
    const { press, sessionManager, tokens, token } = await setupPlan()
    await press('compact')
    expect(tokens.resolve(token)).not.toBeNull()
    expect(sessionManager.setPendingPlanExecution).not.toHaveBeenCalled()
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    await press('compact', 7)
    expect(sessionManager.setPendingPlanExecution).toHaveBeenCalledWith('sess-A', '/plan.md')
    expect(sessionManager.sendMessage).toHaveBeenCalledWith('sess-A', '/compact', undefined, undefined, { externalTrigger: 'messaging' }, undefined, expect.any(Function))
    expect(tokens.resolve(token)).toBeNull()
  })
})

describe('MessagingGateway renderer lifecycle', () => {
  for (const action of ['unbind', 'unbindById', 'unbindSession', 'rebind', 'stop']) {
    it(`cancels send backoff on ${action}`, async () => {
      const { gateway, adapter } = await makeHarness({ workspaceConfig: { enabled: true, platforms: {} } })
      const store = gateway.getBindingStore()
      const old = store.bind('ws-test', 'A', 'telegram', 'chat', undefined, { responseMode: 'final_only' })
      let attempts = 0
      adapter.sendText = async () => {
        attempts++
        throw { error_code: 429, parameters: { retry_after: 0.04 } }
      }
      for (const type of ['text_complete', 'complete']) {
        gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'all' }, { sessionId: 'A', type, text: 'old' })
      }
      await Bun.sleep(0)
      expect(attempts).toBe(1)
      if (action === 'stop') await gateway.stop()
      if (action === 'unbind') store.unbind('telegram', 'chat')
      if (action === 'unbindById') store.unbindById(old.id)
      if (action === 'unbindSession') store.unbindSession('A')
      if (action === 'rebind') store.bind('ws-test', 'B', 'telegram', 'chat')
      await Bun.sleep(60)
      expect(attempts).toBe(1)
      await gateway.stop()
    })

    it(`cancels in-flight delivery and drops queued events on ${action}`, async () => {
      const { gateway, adapter } = await makeHarness({ workspaceConfig: { enabled: true, platforms: {} } })
      const store = gateway.getBindingStore()
      const old = store.bind('ws-test', 'A', 'telegram', 'chat', undefined, { responseMode: 'final_only' })
      const emit = (sessionId: string, type: string, text?: string) =>
        gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'all' }, { sessionId, type, text })
      const send = adapter.sendText
      let signal: AbortSignal | undefined
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      adapter.sendText = async (...args) => {
        adapter.sendText = send
        signal = outboundSignal()
        const receipt = await send(...args)
        await gate
        return receipt
      }
      emit('A', 'text_complete', 'x'.repeat(4097))
      emit('A', 'complete')
      emit('A', 'text_complete', 'stale')
      emit('A', 'complete')
      await Bun.sleep(0)
      expect(signal?.aborted).toBe(false)
      if (action === 'stop') await gateway.stop()
      if (action === 'unbind') store.unbind('telegram', 'chat')
      if (action === 'unbindById') store.unbindById(old.id)
      if (action === 'unbindSession') store.unbindSession('A')
      if (action === 'rebind') {
        store.bind('ws-test', 'B', 'telegram', 'chat', undefined, { responseMode: 'final_only' })
        emit('B', 'text_complete', 'new')
        emit('B', 'complete')
      }
      expect(signal?.aborted).toBe(true)
      release()
      await Bun.sleep(0)
      expect(adapter.sent).toEqual(['x'.repeat(4096), ...(action === 'rebind' ? ['new'] : [])])
      await gateway.stop()
    })
  }
})
