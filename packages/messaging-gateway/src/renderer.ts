/**
 * Renderer — converts SessionManager events into chat messages.
 *
 * Three modes selected per binding via `BindingConfig.responseMode`:
 *
 *   - `streaming` (legacy): on Telegram, posts on first `text_delta` and
 *     edits every ~editIntervalMs as tokens arrive; each `text_complete`
 *     finalises the current message, so one agent run with multiple turns
 *     produces multiple messages. On platforms without editing, accumulates
 *     per turn and sends on each `text_complete`.
 *
 *   - `progress` (default): one evolving message per run. Posts
 *     "💭 thinking…" on first activity, edits to "🔧 <tool>…" on each
 *     `tool_start`, back to "💭 thinking…" on `tool_result`, and replaces
 *     the whole bubble with the final text on `complete`. Intermediate
 *     assistant text (`text_complete` with `isIntermediate`) is dropped.
 *     On adapters without `messageEditing`, degrades to a single
 *     send-on-complete (identical to `final_only`).
 *
 *   - `final_only`: silent until `complete`, then sends one message with
 *     the accumulated final text. Nothing is sent for empty completions.
 *
 * Permissions and errors are orthogonal: when the session requests a
 * permission or an error fires, the renderer flushes current mode state
 * and emits the prompt/error as a distinct message regardless of mode.
 */

import { boundedAdapter, isOutboundTimeout, type OutboundAdapter } from './outbound-request'
import { EditRejectedError } from './types'
import type {
  PlatformAdapter,
  ChannelBinding,
  SendOptions,
  SentMessage,
  InlineButton,
  ResponseMode,
} from './types'

/**
 * Build the per-call options bag from a binding. Currently only `threadId`
 * (Telegram supergroup forum topic) flows through. WhatsApp and DMs leave
 * `threadId` undefined, which the adapters' `threadParams()` helper turns
 * into a no-op spread.
 */
function bindingOpts(binding: ChannelBinding): SendOptions {
  return binding.threadId !== undefined ? { threadId: binding.threadId } : {}
}
import type { PlanTokenRegistry } from './plan-tokens'

/** Session event shape (subset of the full SessionEvent from server-core). */
export interface SessionEvent {
  type: string
  sessionId: string
  [key: string]: unknown
}

/** PermissionRequest shape from @craft-agent/core. */
interface PermissionRequest {
  requestId: string
  toolName: string
  command?: string
  description: string
  type?: string
}

interface RenderState {
  pending: Promise<void>
  // --- streaming mode ---------------------------------------------------
  /** Accumulated text for the current response (streaming mode). */
  textBuffer: string
  /** Whether the agent is currently processing. */
  processing: boolean
  /** Streaming: the message ID being edited (Telegram only). */
  streamingMessageId: string | null
  /** Streaming: timer for next edit. */
  editTimer: ReturnType<typeof setTimeout> | null
  /** Streaming: length of text at last edit (to detect new content). */
  lastEditedLength: number
  /** Current effective edit interval (may increase on 429). */
  currentEditIntervalMs: number

  // --- progress / final_only modes -------------------------------------
  /** Progress/final_only: non-intermediate assistant text accumulated this run. */
  finalBuffer: string
  /** Progress: id of the single evolving message for this run (null before first activity). */
  progressMessageId: string | null
  /** Progress: last status label attempted, to avoid redundant edits. */
  progressStatus: string | null
  placeholderTimedOut: boolean
  /** After a preview timeout, buffer until the segment ends. Avoid replaying identical text. */
  timedOutPreview: string | null
}

// Match Telegram startup's network budget. Never wait longer than one
// request for a rate limit, or retry earlier than the platform permits.
const REQUEST_TIMEOUT_MS = 10_000
const MAX_RETRY_AFTER_MS = 10_000
const DEFAULT_EDIT_INTERVAL_MS = 3500
const BACKOFF_RESET_MS = 30_000

const THINKING_LABEL = '💭 thinking…'

/**
 * Max characters rendered inline with the buttons before we spill the full
 * plan into an attached file. Telegram's hard cap is 4096 — leaving margin
 * for the header, buttons, and formatting.
 */
const PLAN_INLINE_LIMIT = 3500

/**
 * Hook the renderer calls when it wants to remember a plan message id.
 * Passes the full `ChannelBinding` so callers can attribute the message
 * to the exact chat that rendered it — not just the session, which may
 * have multiple Telegram bindings.
 */
export type PlanMessageRecorder = (
  binding: ChannelBinding,
  token: string,
  messageId: string,
) => void

export class Renderer {
  /** Per-binding render state. Keyed by binding.id */
  private states = new Map<string, RenderState>()
  private readonly planTokens: PlanTokenRegistry | undefined
  private readonly recordPlanMessage: PlanMessageRecorder | undefined
  private readonly requestTimeoutMs: number

  constructor(deps?: {
    requestTimeoutMs?: number
    planTokens?: PlanTokenRegistry
    recordPlanMessage?: PlanMessageRecorder
  }) {
    this.requestTimeoutMs = deps?.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
    this.planTokens = deps?.planTokens
    this.recordPlanMessage = deps?.recordPlanMessage
  }

  private getState(bindingId: string): RenderState {
    let state = this.states.get(bindingId)
    if (!state) {
      state = {
        pending: Promise.resolve(),
        textBuffer: '',
        processing: false,
        streamingMessageId: null,
        editTimer: null,
        lastEditedLength: 0,
        currentEditIntervalMs: DEFAULT_EDIT_INTERVAL_MS,
        finalBuffer: '',
        progressMessageId: null,
        progressStatus: null,
        placeholderTimedOut: false,
        timedOutPreview: null,
      }
      this.states.set(bindingId, state)
    }
    return state
  }

  /** Handle an outbound session event for a specific binding. */
  handle(
    event: SessionEvent,
    binding: ChannelBinding,
    adapter: PlatformAdapter,
  ): Promise<void> {
    const state = this.getState(binding.id)
    const task = state.pending.then(() => {
      if (this.states.get(binding.id) === state) {
        return this.render(event, binding, boundedAdapter(adapter, this.requestTimeoutMs))
      }
    })
    // Report failures to the gateway without blocking subsequent events.
    state.pending = task.catch(() => {})
    return task
  }

  private async render(
    event: SessionEvent,
    binding: ChannelBinding,
    adapter: OutboundAdapter,
  ): Promise<void> {
    const state = this.getState(binding.id)
    // Permission / error prompts are mode-agnostic — handle first so they
    // can't be swallowed by mode state.
    if (event.type === 'permission_request') {
      await this.handlePermissionRequest(event, binding, adapter, state)
      return
    }
    if (event.type === 'credential_request') {
      await this.handleCredentialRequest(binding, adapter)
      return
    }
    if (event.type === 'plan_submitted') {
      await this.handlePlanSubmitted(event, binding, adapter)
      return
    }
    if (event.type === 'error' || event.type === 'typed_error') {
      await this.handleError(event, binding, adapter, state)
      return
    }

    const mode = resolveResponseMode(binding.config.responseMode, binding.config.streamResponses)
    switch (mode) {
      case 'streaming':
        return this.handleStreaming(event, binding, adapter)
      case 'progress':
        return this.handleProgress(event, binding, adapter)
      case 'final_only':
        return this.handleFinalOnly(event, binding, adapter)
    }
  }

  // ---------------------------------------------------------------------------
  // Mode: streaming (legacy)
  // ---------------------------------------------------------------------------

  private async handleStreaming(
    event: SessionEvent,
    binding: ChannelBinding,
    adapter: OutboundAdapter,
  ): Promise<void> {
    const state = this.getState(binding.id)

    switch (event.type) {
      case 'text_delta': {
        const delta = typeof event.delta === 'string' ? event.delta : ''
        if (!delta) break
        state.textBuffer += delta
        state.processing = true

        if (adapter.capabilities.messageEditing && state.timedOutPreview === null) {
          await this.handleStreamingDelta(state, binding, adapter)
        }
        break
      }

      case 'text_complete': {
        const text = (typeof event.text === 'string' ? event.text : state.textBuffer).trim()
        const { streamingMessageId, timedOutPreview } = state
        // Consume this segment before I/O so even an uncertain final delivery
        // cannot be replayed by complete or leak into the next segment.
        this.resetStreamingSegment(state)
        if (!text || text === timedOutPreview) return
        if (streamingMessageId && adapter.capabilities.messageEditing) {
          await this.tryEditMessage(adapter, binding, streamingMessageId, text, state)
        } else {
          await this.sendText(adapter, binding, text)
        }
        break
      }

      case 'complete': {
        const text = state.textBuffer.trim()
        const shouldSend = text && !state.streamingMessageId && text !== state.timedOutPreview
        this.resetRun(state)
        if (shouldSend) await this.sendText(adapter, binding, text)
        break
      }

      case 'tool_start': {
        if (binding.config.showToolActivity) {
          await this.flushStreamingPreview(state, binding, adapter)
        }
        try {
          if (binding.config.showToolActivity) {
            const toolName = typeof event.toolName === 'string' ? event.toolName : 'tool'
            const displayName =
              typeof event.toolDisplayName === 'string' ? event.toolDisplayName : toolName
            await adapter.sendText(binding.channelId, `🔧 ${displayName}...`, bindingOpts(binding))
          } else {
            await adapter.sendTyping(binding.channelId, bindingOpts(binding))
          }
        } catch (err) {
          if (isOutboundTimeout(err)) this.stopStreamingPreview(state, state.timedOutPreview ?? '')
          else if (!binding.config.showToolActivity) return // Typing is best effort.
          throw err
        }
        break
      }
    }
  }

  private async handleStreamingDelta(
    state: RenderState,
    binding: ChannelBinding,
    adapter: OutboundAdapter,
  ): Promise<void> {
    if (!state.streamingMessageId && state.textBuffer.length > 0) {
      try {
        const sent = await adapter.sendText(binding.channelId, state.textBuffer, bindingOpts(binding))
        state.streamingMessageId = sent.messageId
        state.lastEditedLength = state.textBuffer.length
        this.scheduleEdit(state, binding, adapter)
      } catch (err) {
        if (isOutboundTimeout(err)) {
          this.stopStreamingPreview(state, state.textBuffer.trim())
          throw err
        }
        // If posting fails, accumulate and try on complete
      }
      return
    }
    // Subsequent chunks: edit timer handles batched updates
  }

  /** A preview failure must never suppress the prompt that follows it. */
  private async flushStreamingPreview(
    state: RenderState,
    binding: ChannelBinding,
    adapter: OutboundAdapter,
  ): Promise<void> {
    if (!state.streamingMessageId || !state.textBuffer.trim()) return
    this.cancelEditTimer(state)
    try {
      await this.editStreamingPreview(state, binding, adapter, state.streamingMessageId)
      this.resetStreamingSegment(state)
    } catch (err) {
      // Keep the buffered segment and timed-out text for final delivery.
      console.error('Streaming preview edit failed', binding.id, err)
    }
  }

  private async editStreamingPreview(
    state: RenderState,
    binding: ChannelBinding,
    adapter: OutboundAdapter,
    messageId: string,
  ): Promise<void> {
    const text = state.textBuffer.trim()
    try {
      await this.tryEditMessage(adapter, binding, messageId, text, state)
    } catch (err) {
      if (isOutboundTimeout(err)) this.stopStreamingPreview(state, truncateForAdapter(text, adapter))
      throw err
    }
  }

  private scheduleEdit(
    state: RenderState,
    binding: ChannelBinding,
    adapter: OutboundAdapter,
  ): void {
    if (state.editTimer) return

    const intervalMs = Math.max(binding.config.editIntervalMs, state.currentEditIntervalMs)

    const timer = setTimeout(() => {
      // Serialize preview edits with final delivery. A queued text_complete
      // may already have cancelled this timer by the time it runs.
      state.pending = state.pending.then(async () => {
        if (state.editTimer !== timer) return
        state.editTimer = null
        if (!state.streamingMessageId || state.textBuffer.length <= state.lastEditedLength) return
        if (!state.textBuffer.trim()) return
        await this.editStreamingPreview(state, binding, adapter, state.streamingMessageId)
        state.lastEditedLength = state.textBuffer.length
        if (state.processing && this.states.get(binding.id) === state) {
          this.scheduleEdit(state, binding, adapter)
        }
      }).catch(err => {
        console.error('Streaming edit failed', err)
      })
    }, intervalMs)
    state.editTimer = timer
  }

  // ---------------------------------------------------------------------------
  // Mode: progress (new default — single evolving message per run)
  // ---------------------------------------------------------------------------

  private async handleProgress(
    event: SessionEvent,
    binding: ChannelBinding,
    adapter: OutboundAdapter,
  ): Promise<void> {
    const state = this.getState(binding.id)

    switch (event.type) {
      case 'text_delta':
        // Tokens are not shown in progress mode — we wait for text_complete.
        return

      case 'text_complete': {
        const isIntermediate = Boolean(event.isIntermediate)
        const text = typeof event.text === 'string' ? event.text : ''
        if (!isIntermediate && text.trim()) {
          // Last assistant text of the run — keep it for the final edit.
          state.finalBuffer = appendFinal(state.finalBuffer, text)
        }
        // Intermediate text is dropped. Make sure the bubble exists and shows
        // thinking status so the user knows the run is alive.
        await this.ensureProgressBubble(state, binding, adapter, THINKING_LABEL)
        return
      }

      case 'tool_start': {
        const toolName = typeof event.toolName === 'string' ? event.toolName : 'tool'
        const displayName =
          typeof event.toolDisplayName === 'string' && event.toolDisplayName.length > 0
            ? event.toolDisplayName
            : toolName
        await this.ensureProgressBubble(state, binding, adapter, `🔧 ${displayName}…`)
        return
      }

      case 'tool_result': {
        // Tool finished — revert the indicator to thinking until the next
        // tool_start or text_complete. Skip if we haven't posted yet (unlikely).
        if (state.progressMessageId) {
          await this.ensureProgressBubble(state, binding, adapter, THINKING_LABEL)
        }
        return
      }

      case 'complete': {
        const finalText = state.finalBuffer.trim()
        try {
          if (!finalText) return
          if (state.progressMessageId && adapter.capabilities.messageEditing) {
            await this.finishProgress(adapter, binding, state.progressMessageId, finalText, state)
          } else {
            await this.sendText(adapter, binding, finalText)
          }
        } finally {
          this.resetRun(state)
        }
        return
      }
    }
  }

  private async finishProgress(
    adapter: OutboundAdapter,
    binding: ChannelBinding,
    messageId: string,
    text: string,
    state: RenderState,
  ): Promise<void> {
    const chunks = splitText(text, adapter.capabilities.maxMessageLength)
    const opts = bindingOpts(binding)
    let start = 1
    for (let attempt = 0; ; attempt++) {
      try {
        await adapter.editMessage(binding.channelId, messageId, chunks[0]!, opts)
        break
      } catch (err) {
        const outcome = classifyEditError(err)
        if (outcome.kind === 'unchanged') break
        if (outcome.kind === 'rate-limited' && attempt === 0) {
          const delay = outcome.retryAfterMs || state.currentEditIntervalMs
          if (!Number.isFinite(delay) || delay > MAX_RETRY_AFTER_MS) throw err
          await new Promise(resolve => setTimeout(resolve, delay))
          if (this.states.get(binding.id) !== state) return
          continue
        }
        // A timeout may have committed the edit. Only replay a confirmed rejection.
        if (outcome.kind !== 'rejected') throw err
        start = 0
        break
      }
    }
    for (const chunk of chunks.slice(start)) {
      if (this.states.get(binding.id) !== state) return
      await adapter.sendText(binding.channelId, chunk, opts)
    }
  }

  /**
   * Post the progress bubble if needed, and edit it to `status` if the
   * status has changed since the last write. Collapses redundant edits so
   * we stay under Telegram's per-chat edit budget.
   */
  private async ensureProgressBubble(
    state: RenderState,
    binding: ChannelBinding,
    adapter: OutboundAdapter,
    status: string,
  ): Promise<void> {
    if (state.placeholderTimedOut) {
      // The original bubble may exist without a receipt. Send distinct tool
      // hints separately and leave the final answer on the fresh-send path.
      if (status === THINKING_LABEL || status === state.progressStatus) return
      state.progressStatus = status
      await adapter.sendText(binding.channelId, status, bindingOpts(binding))
      return
    }
    if (!state.progressMessageId) {
      try {
        const sent = await adapter.sendText(binding.channelId, status, bindingOpts(binding))
        state.progressMessageId = sent.messageId
        state.progressStatus = status
      } catch (err) {
        if (isOutboundTimeout(err)) {
          // Never replay the placeholder. The answer is a distinct send.
          state.placeholderTimedOut = true
          state.progressStatus = status
          throw err
        }
        // If posting fails, we'll try again on the next event.
      }
      return
    }
    if (!adapter.capabilities.messageEditing) return
    if (state.progressStatus === status) return
    // Even a timed-out edit may have replaced the previous tool label.
    state.progressStatus = status
    await this.tryEditMessage(adapter, binding, state.progressMessageId, status, state)
  }

  // ---------------------------------------------------------------------------
  // Mode: final_only (silent → single send on complete)
  // ---------------------------------------------------------------------------

  private async handleFinalOnly(
    event: SessionEvent,
    binding: ChannelBinding,
    adapter: OutboundAdapter,
  ): Promise<void> {
    const state = this.getState(binding.id)

    switch (event.type) {
      case 'text_complete': {
        // Only keep non-intermediate text. `isIntermediate` is a hint; when
        // absent (older events or non-Claude backends), we include the text
        // because it's the only thing we might ever see.
        const isIntermediate = Boolean(event.isIntermediate)
        const text = typeof event.text === 'string' ? event.text : ''
        if (!isIntermediate && text.trim()) {
          state.finalBuffer = appendFinal(state.finalBuffer, text)
        }
        return
      }

      case 'complete': {
        const finalText = state.finalBuffer.trim()
        this.resetRun(state)
        if (finalText) {
          await this.sendText(adapter, binding, finalText)
        }
        return
      }
    }
    // text_delta, tool_start, tool_result — all deliberately ignored.
  }

  // ---------------------------------------------------------------------------
  // Permissions / errors (shared across modes)
  // ---------------------------------------------------------------------------

  private async handlePermissionRequest(
    event: SessionEvent,
    binding: ChannelBinding,
    adapter: OutboundAdapter,
    state: RenderState,
  ): Promise<void> {
    const request = event.request as PermissionRequest | undefined
    if (!request?.requestId) return

    await this.flushStreamingPreview(state, binding, adapter)

    if (binding.platform === 'whatsapp') {
      await adapter.sendText(
        binding.channelId,
        `⏸ Permission required: ${request.description}
Approve it in the desktop app to continue.`,
        bindingOpts(binding),
      )
      return
    }

    if (binding.config.approvalChannel === 'chat' && adapter.capabilities.inlineButtons) {
      const text = formatPermissionText(request)
      const buttons: InlineButton[] = [
        { id: `perm:allow:${request.requestId}`, label: '✅ Allow' },
        { id: `perm:deny:${request.requestId}`, label: '❌ Deny' },
      ]
      await adapter.sendButtons(binding.channelId, text, buttons, bindingOpts(binding))
    } else {
      await adapter.sendText(
        binding.channelId,
        `⏸ Permission required: ${request.description}
Approve in the desktop app to continue.`,
        bindingOpts(binding),
      )
    }
  }

  private async handleCredentialRequest(
    binding: ChannelBinding,
    adapter: OutboundAdapter,
  ): Promise<void> {
    if (binding.platform !== 'whatsapp') return
    await adapter.sendText(
      binding.channelId,
      '🔐 Credentials are required to continue. Open the desktop app to review and submit them securely.',
      bindingOpts(binding),
    )
  }

  private async handlePlanSubmitted(
    event: SessionEvent,
    binding: ChannelBinding,
    adapter: OutboundAdapter,
  ): Promise<void> {
    // WhatsApp: no interactive buttons yet — keep the generic pointer.
    if (binding.platform === 'whatsapp') {
      await adapter.sendText(
        binding.channelId,
        '📝 A plan is ready for review. Open the desktop app to inspect and approve it.',
        bindingOpts(binding),
      )
      return
    }

    // Telegram + Lark both support inline buttons through the same
    // `sendButtons` contract; either gets the rich plan card. Anything else
    // is treated like WhatsApp above and gated out earlier.
    if (binding.platform !== 'telegram' && binding.platform !== 'lark') return

    // Token registry is optional for backwards compatibility; without it we
    // degrade to the generic pointer so the bot still sees *something*.
    if (!this.planTokens) {
      await adapter.sendText(
        binding.channelId,
        '📝 A plan is ready for review. Open the desktop app to inspect and approve it.',
        bindingOpts(binding),
      )
      return
    }

    const planMessage = event.message as
      | { planPath?: string; content?: string }
      | undefined
    const planPath = planMessage?.planPath ?? ''
    const planContent = planMessage?.content ?? ''

    const token = this.planTokens.issue(binding.id, binding.sessionId, planPath)
    const buttons: InlineButton[] = [
      { id: `plan:accept:${token}`, label: '✅ Accept plan' },
      { id: `plan:compact:${token}`, label: '♻️ Accept & compact' },
    ]

    const header = '📝 *Plan ready for review*'
    const fitsInline = planContent.length > 0 && planContent.length <= PLAN_INLINE_LIMIT

    const bodyText = fitsInline
      ? `${header}\n\n${planContent}`
      : planContent.length === 0
        ? `${header}\n\nOpen the desktop app to see the plan, or use the buttons below to accept.`
        : `${header}\n\n${firstLines(planContent, 15)}\n\n…full plan attached below.`

    try {
      const sent = await adapter.sendButtons(binding.channelId, bodyText, buttons, bindingOpts(binding))
      this.recordPlanMessage?.(binding, token, sent.messageId)

      if (!fitsInline && planContent.length > 0) {
        await adapter.sendFile(
          binding.channelId,
          Buffer.from(planContent, 'utf-8'),
          'plan.md',
          'Full plan',
          bindingOpts(binding),
        )
      }
    } catch (err) {
      if (isOutboundTimeout(err)) throw err
      // Fall back to a plain text notice so the user at least knows.
      await adapter.sendText(
        binding.channelId,
        `📝 A plan is ready for review (couldn't render inline: ${
          err instanceof Error ? err.message : 'unknown error'
        }). Open the desktop app to approve it.`,
        bindingOpts(binding),
      )
    }
  }

  private async handleError(
    event: SessionEvent,
    binding: ChannelBinding,
    adapter: OutboundAdapter,
    state: RenderState,
  ): Promise<void> {
    const errorMsg = extractErrorMessage(event.error)
    this.resetRun(state)
    await adapter.sendText(binding.channelId, `❌ ${errorMsg}`, bindingOpts(binding))
  }

  // ---------------------------------------------------------------------------
  // Adapter helpers
  // ---------------------------------------------------------------------------

  private async tryEditMessage(
    adapter: OutboundAdapter,
    binding: ChannelBinding,
    messageId: string,
    text: string,
    state: RenderState,
  ): Promise<void> {
    const truncated = truncateForAdapter(text, adapter)

    try {
      // editMessage on Telegram is keyed by (chat_id, message_id) and ignores
      // message_thread_id, but we pass it for caller uniformity.
      await adapter.editMessage(binding.channelId, messageId, truncated, bindingOpts(binding))
      state.currentEditIntervalMs = DEFAULT_EDIT_INTERVAL_MS
    } catch (err: unknown) {
      if (isOutboundTimeout(err)) throw err
      const is429 =
        err instanceof Error &&
        (err.message.includes('429') || err.message.includes('Too Many Requests'))
      if (is429) {
        state.currentEditIntervalMs = Math.min(state.currentEditIntervalMs * 2, 15_000)
        setTimeout(() => {
          state.currentEditIntervalMs = DEFAULT_EDIT_INTERVAL_MS
        }, BACKOFF_RESET_MS)
      }
      // Other errors: silently skip — text_complete / complete will retry.
    }
  }

  private cancelEditTimer(state: RenderState): void {
    if (state.editTimer) {
      clearTimeout(state.editTimer)
      state.editTimer = null
    }
  }

  private stopStreamingPreview(state: RenderState, text: string): void {
    this.cancelEditTimer(state)
    state.streamingMessageId = null
    state.timedOutPreview = text
  }

  private resetStreamingSegment(state: RenderState): void {
    this.cancelEditTimer(state)
    state.textBuffer = ''
    state.streamingMessageId = null
    state.lastEditedLength = 0
    state.timedOutPreview = null
  }

  /** Reset per-run state (called on `complete`, `error`, etc.). */
  private resetRun(state: RenderState): void {
    this.resetStreamingSegment(state)
    state.processing = false
    state.finalBuffer = ''
    state.progressMessageId = null
    state.progressStatus = null
    state.placeholderTimedOut = false
  }

  /** Send text, splitting if it exceeds platform limits. */
  private async sendText(
    adapter: OutboundAdapter,
    binding: ChannelBinding,
    text: string,
  ): Promise<SentMessage | undefined> {
    const maxLen = adapter.capabilities.maxMessageLength
    const opts = bindingOpts(binding)
    if (text.length <= maxLen) {
      return adapter.sendText(binding.channelId, text, opts)
    }

    const chunks = splitText(text, maxLen)
    let last: SentMessage | undefined
    for (const chunk of chunks) {
      last = await adapter.sendText(binding.channelId, chunk, opts)
    }
    return last
  }

  /** Clean up state for a removed binding. */
  removeBinding(bindingId: string): void {
    const state = this.states.get(bindingId)
    if (state) {
      this.cancelEditTimer(state)
      this.states.delete(bindingId)
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function classifyEditError(err: unknown):
  | { kind: 'unchanged' | 'rejected' | 'unknown' }
  | { kind: 'rate-limited'; retryAfterMs: number } {
  if (isOutboundTimeout(err)) return { kind: 'unknown' }
  const error = err as {
    error_code?: number
    status?: number
    response?: { status?: number }
    parameters?: { retry_after?: number }
    description?: string
    message?: string
  } | null
  const code = error?.error_code ?? error?.status ?? error?.response?.status
  const description = error?.description ?? error?.message ?? ''
  if (/message is not modified/i.test(description)) return { kind: 'unchanged' }
  if (code === 429 || /\b429\b|too many requests/i.test(description)) {
    const seconds = error?.parameters?.retry_after ?? Number(/retry after (\d+)/i.exec(description)?.[1] ?? 0)
    return { kind: 'rate-limited', retryAfterMs: seconds * 1000 }
  }
  if (
    err instanceof EditRejectedError ||
    code === 400 || code === 403 || code === 404 ||
    /message to edit not found|message can't be edited/i.test(description)
  ) return { kind: 'rejected' }
  return { kind: 'unknown' }
}

function resolveResponseMode(
  responseMode: ResponseMode | undefined,
  streamResponses: boolean | undefined,
): ResponseMode {
  if (responseMode) return responseMode
  // Legacy configs (pre-responseMode field): honour explicit streamResponses.
  return streamResponses === false ? 'final_only' : 'streaming'
}

function appendFinal(existing: string, next: string): string {
  if (!existing) return next
  return existing.endsWith('\n') ? existing + next : existing + '\n\n' + next
}

function truncateForAdapter(text: string, adapter: OutboundAdapter): string {
  const maxLen = adapter.capabilities.maxMessageLength
  if (text.length <= maxLen) return text
  return text.slice(0, maxLen - 4) + ' ...'
}

function splitText(text: string, maxLen: number): string[] {
  const chunks: string[] = []
  let remaining = text

  while (remaining.length > maxLen) {
    let splitAt = remaining.lastIndexOf('\n\n', maxLen)
    if (splitAt <= 0) splitAt = remaining.lastIndexOf('\n', maxLen)
    if (splitAt <= 0) splitAt = remaining.lastIndexOf(' ', maxLen)
    if (splitAt <= 0 || !remaining.slice(0, splitAt).trim()) splitAt = maxLen

    if (splitAt > 1 && /[\uD800-\uDBFF]/.test(remaining[splitAt - 1]!)) splitAt--
    chunks.push(remaining.slice(0, splitAt))
    remaining = remaining.slice(splitAt)
  }

  if (remaining) chunks.push(remaining)

  return chunks
}

function extractErrorMessage(err: unknown): string {
  if (typeof err === 'string') return err
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message
    if (typeof msg === 'string') return msg
  }
  return 'An error occurred'
}

function formatPermissionText(request: PermissionRequest): string {
  const lines = ['⚡ Permission required']
  lines.push(`Tool: ${request.toolName}`)
  if (request.command) lines.push(`Command: ${request.command}`)
  if (request.description) lines.push(request.description)
  return lines.join('\n')
}

function firstLines(text: string, n: number): string {
  const lines = text.split('\n')
  if (lines.length <= n) return text
  return lines.slice(0, n).join('\n')
}
