// input: Draft edits, sends and rewinds, all keyed by conversation
// output: The conversation's unsent draft, cleared or replaced exactly once per confirmed action
// pos: App-level draft owner; panels and composers come and go while a send or rewind is pending

import type { DraftAttachmentRef, SessionDraft } from '@craft-agent/shared/config'
import type { ContentBadge, FileAttachment, Message } from '../../shared/types'
import { sameDraftFile, seedDraftFiles, toDraftRef, type ComposerSnapshot, type DraftFile } from './drafts'
import { coerceInputText } from './input-text'

const SAVE_DELAY_MS = 500

interface DraftRevision {
  readonly text: number
  readonly attachments: number
}

/** The draft as it stood when it was handed to a send. */
export interface DraftClaim {
  readonly sessionId: string
  /** `composer` sends text and attachments; `text` is the note that travels with a plan approval. */
  readonly scope: 'composer' | 'text'
  readonly revision: DraftRevision
  /** The text and attachments handed to the send, used to preserve later additions. */
  readonly text: string
  readonly attachments: readonly DraftFile[]
  readonly editContext?: ContentBadge
}

/** What to settle once the Host has the message. Sends that omit `draft` never touch one. */
export interface SendReceipt {
  draft?: DraftClaim
  onAccepted?: () => void
}

/** A mounted panel showing the draft. */
export interface DraftView {
  getAttachments: () => DraftFile[]
  /** Replaces the given parts; it never merges into what is on screen. */
  show: (draft: Partial<ComposerSnapshot>) => void
}

/** A rewind started by this window, whose caller restores the message into the draft. */
export interface PendingRewind {
  /** Set when the Host's event reports that the transcript was cut. */
  truncated?: { draftText?: string }
  settled?: boolean
}

// Only the still-visible prefix is eligible for removal. Null means the user
// touched it, even if the replacement happens to start with the same text.
class PendingTextEdits {
  private readonly bySession = new Map<string, { claim: DraftClaim; prefix: string | null }[]>()

  get(sessionId: string) {
    return this.bySession.get(sessionId) ?? []
  }

  clear(sessionId?: string) {
    if (sessionId === undefined) this.bySession.clear()
    else this.bySession.delete(sessionId)
  }

  start(claim: DraftClaim) {
    const edits = this.get(claim.sessionId)
    edits.push({ claim, prefix: claim.text })
    this.bySession.set(claim.sessionId, edits)
  }

  finish(claim: DraftClaim) {
    const edits = this.get(claim.sessionId)
    const index = edits.findIndex(edit => edit.claim === claim)
    if (index === -1) return
    const [edit] = edits.splice(index, 1)
    if (!edits.length) this.bySession.delete(claim.sessionId)
    return edit
  }
}

export class SessionDrafts {
  private drafts = new Map<string, SessionDraft>()
  // A refused EditPopover prefix belongs to the next composer send, never to the saved user text.
  private editContexts = new Map<string, ContentBadge>()
  private revisions = new Map<string, DraftRevision>()
  private saves = new Map<string, ReturnType<typeof setTimeout>>()
  private views = new Map<string, Set<DraftView>>()
  private readonly textEdits = new PendingTextEdits()
  private readonly composing = new Map<string, Set<DraftClaim>>()
  private claims = new Set<DraftClaim>()
  private compacting = new Map<string, DraftClaim>()
  private unconfirmed = new Map<string, { sessionId: string; receipt: SendReceipt }>()
  private rewinds = new Map<string, PendingRewind>()

  constructor(private readonly io: {
    save: (sessionId: string, draft: SessionDraft) => unknown
    /** Pull text still inside a mounted composer's typing debounce into this store. */
    flush: (sessionId: string, mode?: 'store-only') => void
  }) {}

  load(drafts: Record<string, SessionDraft>) {
    this.editContexts.clear()
    this.textEdits.clear()
    this.drafts = new Map(Object.entries(drafts))
  }

  get(sessionId: string): SessionDraft | undefined {
    return this.drafts.get(sessionId)
  }

  getText(sessionId: string): string {
    const draft: unknown = this.drafts.get(sessionId)
    return coerceInputText(draft && typeof draft === 'object' ? (draft as { text?: unknown }).text : draft)
  }

  getAttachmentRefs(sessionId: string): DraftAttachmentRef[] {
    const attachments = this.drafts.get(sessionId)?.attachments
    return Array.isArray(attachments) ? attachments : []
  }

  setText(sessionId: string, value: string) {
    const text = coerceInputText(value)
    if (text === this.getText(sessionId)) return
    this.observeText(sessionId, text)
    this.put(sessionId, { text, attachments: this.getAttachmentRefs(sessionId) }, 'text')
    this.scheduleSave(sessionId)
  }

  /** Check the original range before a single edit can replace like with like. */
  observeEditStart(sessionId: string, start: number) {
    for (const edit of this.textEdits.get(sessionId)) {
      if (edit.prefix !== null && start < edit.prefix.length) edit.prefix = null
    }
  }

  /** Observe intermediate edits even when the composer debounces the actual value. */
  observeText(sessionId: string, text: string) {
    for (const edit of this.textEdits.get(sessionId)) {
      if (edit.prefix !== null && !text.startsWith(edit.prefix)) edit.prefix = null
    }
  }

  /** Chromium owns the composing DOM until compositionend publishes the committed text. */
  beginComposition(sessionId: string) {
    const confirmed = this.composing.get(sessionId) ?? new Set<DraftClaim>()
    this.composing.set(sessionId, confirmed)
    return () => {
      if (this.composing.get(sessionId) !== confirmed) return
      this.composing.delete(sessionId)
      for (const claim of confirmed) this.removeSentContent(claim)
    }
  }

  setAttachments(sessionId: string, files: FileAttachment[]) {
    // An attachment can be the last edit before quit. Include any typing still in the composer.
    // A synchronous render here would reset the composer's pending file list between reads.
    this.io.flush(sessionId, 'store-only')
    this.putAttachments(sessionId, files)
    this.persist(sessionId)
  }

  private persist(sessionId: string) {
    this.cancelSave(sessionId)
    this.io.save(sessionId, this.drafts.get(sessionId) ?? { text: '' })
  }

  private putAttachments(sessionId: string, files: FileAttachment[]) {
    const attachments: DraftAttachmentRef[] = []
    for (const file of files) {
      const ref = toDraftRef(file)
      if (ref) attachments.push(ref)
      else console.warn('[drafts] attachment exceeds per-draft size cap, not persisted:', file.name, file.size)
    }
    this.put(sessionId, { text: this.getText(sessionId), attachments }, 'attachments')
  }

  /** Write to disk now and drop the pending debounced save. The in-memory draft is unchanged. */
  async saveNow(sessionId: string, draft: SessionDraft) {
    this.cancelSave(sessionId)
    await this.io.save(sessionId, draft)
  }

  /** Adopt a draft that is already on disk. */
  adopt(sessionId: string, draft: SessionDraft) {
    this.observeText(sessionId, draft.text)
    this.put(sessionId, draft, 'text', 'attachments')
  }

  dispose() {
    for (const sessionId of [...this.saves.keys()]) this.cancelSave(sessionId)
  }

  /** Forget work in progress for a deleted conversation. */
  forget(sessionId: string) {
    for (const [id, entry] of this.unconfirmed) if (entry.sessionId === sessionId) this.unconfirmed.delete(id)
    this.composing.delete(sessionId)
    this.textEdits.clear(sessionId)
    for (const claim of this.claims) if (claim.sessionId === sessionId) this.claims.delete(claim)
    this.editContexts.delete(sessionId)
    this.compacting.delete(sessionId)
    this.rewinds.delete(sessionId)
  }

  attachView(sessionId: string, view: DraftView): () => void {
    const views = this.views.get(sessionId) ?? new Set()
    this.views.set(sessionId, views.add(view))
    return () => {
      views.delete(view)
      if (views.size === 0 && this.views.get(sessionId) === views) this.views.delete(sessionId)
    }
  }

  // --- Whole-draft replacement -------------------------------------------------

  /** The draft on screen, or the saved one when no panel shows it. */
  snapshot(sessionId: string): ComposerSnapshot & { revision: DraftRevision } {
    this.io.flush(sessionId)
    const [view] = this.views.get(sessionId) ?? []
    return {
      text: this.getText(sessionId),
      attachments: view?.getAttachments() ?? seedDraftFiles(this.getAttachmentRefs(sessionId)),
      revision: this.revision(sessionId),
    }
  }

  /** Returns the revision the replacement created. */
  replace(sessionId: string, { text, attachments }: ComposerSnapshot, context?: ContentBadge): DraftRevision {
    this.editContexts.delete(sessionId)
    this.setText(sessionId, text)
    this.putAttachments(sessionId, attachments)
    this.scheduleSave(sessionId)
    if (context) this.editContexts.set(sessionId, context)
    this.show(sessionId, { text, attachments })
    return this.revision(sessionId)
  }

  // --- Sends -------------------------------------------------------------------

  /** Hand the current draft to a send. Pair with `release` once the send has an outcome. */
  claim(sessionId: string, scope: DraftClaim['scope']): DraftClaim {
    const { text, attachments, revision } = this.snapshot(sessionId)
    const claim: DraftClaim = {
      sessionId, scope, revision, text,
      attachments: scope === 'composer' ? [...attachments] : [],
      editContext: scope === 'composer' ? this.editContexts.get(sessionId) : undefined,
    }
    this.claims.add(claim)
    this.textEdits.start(claim)
    return claim
  }

  release(claim: DraftClaim) {
    this.claims.delete(claim)
    if (!this.composing.get(claim.sessionId)?.has(claim)) this.textEdits.finish(claim)
    if (this.compacting.get(claim.sessionId) === claim) this.compacting.delete(claim.sessionId)
  }

  /** Whether any send or plan approval in this conversation still awaits its outcome. */
  isClaimed(sessionId: string): boolean {
    return [...this.claims].some(claim => claim.sessionId === sessionId)
  }

  /**
   * The send that already carries what Enter would submit now, if any. A plan's note is only
   * held while it is unedited, because compaction can take minutes.
   */
  inFlight(sessionId: string): DraftClaim | undefined {
    this.io.flush(sessionId)
    const { text } = this.revision(sessionId)
    return [...this.claims].find(claim => claim.sessionId === sessionId
      && (claim.scope === 'composer' || (claim.revision.text === text && Boolean(this.getText(sessionId).trim()))))
  }

  /** Keep the receipt until the Host names the message, which can be after the RPC gave up. */
  awaitConfirmation(messageId: string, sessionId: string, receipt: SendReceipt) {
    this.unconfirmed.set(messageId, { sessionId, receipt })
  }

  reject(messageId: string) {
    const draft = this.unconfirmed.get(messageId)?.receipt.draft
    if (draft) this.textEdits.finish(draft)
    this.unconfirmed.delete(messageId)
  }

  unconfirmedSessionIds() {
    return new Set([...this.unconfirmed.values()].map(entry => entry.sessionId))
  }

  confirmSnapshot(sessionId: string, messages: readonly Message[]) {
    if (!this.unconfirmed.size) return
    for (const message of messages) {
      // Older Hosts and pre-flush snapshots omit isPending. Neither proves acceptance.
      if (message.role === 'user' && message.isPending === false
        && this.unconfirmed.get(message.id)?.sessionId === sessionId) {
        this.confirm(message.id)
      }
    }
  }

  /** Settle by message id. The RPC result and the Host event can both arrive, in either order. */
  confirm(messageId: string) {
    const entry = this.unconfirmed.get(messageId)
    if (!entry) return
    this.unconfirmed.delete(messageId)
    this.accept(entry.receipt)
  }

  accept({ draft, onAccepted }: SendReceipt) {
    if (draft?.editContext && this.editContexts.get(draft.sessionId) === draft.editContext) {
      this.editContexts.delete(draft.sessionId)
    }
    if (draft) {
      const composing = this.composing.get(draft.sessionId)
      if (composing) composing.add(draft)
      else this.removeSentContent(draft)
    }
    onAccepted?.()
  }

  /** `/compact` was accepted; the note waits for the plan message that follows it. */
  holdForCompaction(claim: DraftClaim) {
    if (this.claims.has(claim)) this.compacting.set(claim.sessionId, claim)
  }

  /** Compaction is over. The caller sends the plan with the returned claim, or releases it. */
  endCompaction(sessionId: string): DraftClaim | undefined {
    const claim = this.compacting.get(sessionId)
    this.compacting.delete(sessionId)
    return claim
  }

  /** The conversation went idle with the note still held: compaction failed, or no composer saw it end. */
  abandonCompaction(sessionId: string) {
    const claim = this.endCompaction(sessionId)
    if (claim) this.release(claim)
  }

  // --- Rewinds -----------------------------------------------------------------

  /** Null while an earlier rewind of this conversation is unfinished. */
  beginRewind(sessionId: string): PendingRewind | null {
    const existing = this.rewinds.get(sessionId)
    if (existing && !existing.settled) return null
    const rewind: PendingRewind = {}
    this.rewinds.set(sessionId, rewind)
    return rewind
  }

  /** True when this window started the rewind, so the event must not restore the text again. */
  noteRewound(sessionId: string, draftText?: string): boolean {
    const rewind = this.rewinds.get(sessionId)
    if (!rewind) return false
    rewind.truncated = { draftText }
    if (rewind.settled) this.rewinds.delete(sessionId)
    return true
  }

  endRewind(sessionId: string, rewind: PendingRewind, expectEvent: boolean) {
    rewind.settled = true
    if (this.rewinds.get(sessionId) === rewind && (rewind.truncated || !expectEvent)) this.rewinds.delete(sessionId)
  }

  // --- Internals ---------------------------------------------------------------

  private revision(sessionId: string): DraftRevision {
    return this.revisions.get(sessionId) ?? { text: 0, attachments: 0 }
  }

  private put(sessionId: string, { text, attachments = [] }: SessionDraft, ...changed: (keyof DraftRevision)[]) {
    if (text || attachments.length > 0) {
      this.drafts.set(sessionId, attachments.length > 0 ? { text, attachments } : { text })
    } else {
      this.editContexts.delete(sessionId)
      this.drafts.delete(sessionId)
    }
    const revision = { ...this.revision(sessionId) }
    for (const part of changed) revision[part]++
    this.revisions.set(sessionId, revision)
  }

  private removeSentContent(claim: DraftClaim) {
    const { sessionId } = claim
    const current = this.snapshot(sessionId)
    const edit = this.textEdits.finish(claim)
    // A late receipt after release can only clear an unchanged revision. If the
    // prefix was touched, keep text and attachments together as a new draft.
    if (!edit && current.revision.text !== claim.revision.text) return
    const prefix = edit ? edit.prefix : claim.text
    if (prefix === null || !current.text.startsWith(prefix)) return

    const text = current.text.slice(prefix.length)
    if (prefix.length) {
      // A plan and a composer send may cover the same characters. Both
      // untouched prefixes start at zero, so remove their overlap only once.
      for (const other of this.textEdits.get(sessionId)) {
        if (other.prefix !== null) other.prefix = other.prefix.slice(prefix.length)
      }
      this.put(sessionId, { text, attachments: this.getAttachmentRefs(sessionId) }, 'text')
    }
    if (claim.scope === 'text') {
      this.show(sessionId, { text })
    } else {
      // Match once per sent entry, even after removals or reordering. Keep live
      // objects, including pasted files too large for the persisted draft.
      const remaining = [...claim.attachments]
      const attachments = current.attachments.filter(file => {
        const index = remaining.findIndex(sent => sameDraftFile(sent, file))
        if (index < 0) return true
        remaining.splice(index, 1)
        return false
      })
      this.putAttachments(sessionId, attachments)
      this.show(sessionId, { text, attachments })
    }
    // Supersede any immediate attachment save before quit, without pulling the
    // pre-confirmation composer value back into the store.
    this.persist(sessionId)
  }

  private show(sessionId: string, draft: Partial<ComposerSnapshot>) {
    for (const view of this.views.get(sessionId) ?? []) view.show(draft)
  }

  private scheduleSave(sessionId: string) {
    this.cancelSave(sessionId)
    // Capture the value now: a later workspace switch must not turn this write into a deletion.
    const draft = this.drafts.get(sessionId) ?? { text: '' }
    this.saves.set(sessionId, setTimeout(() => {
      this.saves.delete(sessionId)
      this.io.save(sessionId, draft)
    }, SAVE_DELAY_MS))
  }

  private cancelSave(sessionId: string) {
    clearTimeout(this.saves.get(sessionId))
    this.saves.delete(sessionId)
  }
}
