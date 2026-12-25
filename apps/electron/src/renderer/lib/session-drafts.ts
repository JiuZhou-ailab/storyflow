// input: Draft edits, sends and rewinds, all keyed by conversation
// output: The conversation's unsent draft, cleared or replaced exactly once per confirmed action
// pos: App-level draft owner; panels and composers come and go while a send or rewind is pending

import type { DraftAttachmentRef, SessionDraft } from '@craft-agent/shared/config'
import type { ContentBadge, FileAttachment, Message } from '../../shared/types'
import { seedDraftFiles, toDraftRef, type ComposerSnapshot, type DraftFile } from './drafts'
import { coerceInputText } from './input-text'

const SAVE_DELAY_MS = 500

const sameAttachment = (a: DraftFile, b: DraftFile) =>
  a.path === b.path && a.name === b.name && a.type === b.type
  && a.mimeType === b.mimeType && a.size === b.size

// Counting edits, rather than comparing text, keeps a draft the user retyped word for word.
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
  readonly textEditStart: number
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

export class SessionDrafts {
  private drafts = new Map<string, SessionDraft>()
  // A refused EditPopover prefix belongs to the next composer send, never to the saved user text.
  private editContexts = new Map<string, ContentBadge>()
  private revisions = new Map<string, DraftRevision>()
  private saves = new Map<string, ReturnType<typeof setTimeout>>()
  private views = new Map<string, Set<DraftView>>()
  private textEdits = new Map<string, { revision: number; from: string; to: string }[]>()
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
    const previous = this.getText(sessionId)
    if (text === previous) return
    this.put(sessionId, { text, attachments: this.getAttachmentRefs(sessionId) }, 'text')
    this.textEdits.set(sessionId, [
      ...(this.textEdits.get(sessionId) ?? []),
      { revision: this.revision(sessionId).text, from: previous, to: text },
    ])
    this.scheduleSave(sessionId)
  }

  setAttachments(sessionId: string, files: FileAttachment[]) {
    // An attachment can be the last edit before quit. Include any typing still in the composer.
    // A synchronous render here would reset the composer's pending file list between reads.
    this.io.flush(sessionId, 'store-only')
    this.putAttachments(sessionId, files)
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
    this.put(sessionId, draft, 'text', 'attachments')
  }

  dispose() {
    for (const sessionId of [...this.saves.keys()]) this.cancelSave(sessionId)
  }

  /** Forget work in progress for a deleted conversation. */
  forget(sessionId: string) {
    for (const [id, entry] of this.unconfirmed) if (entry.sessionId === sessionId) this.unconfirmed.delete(id)
    for (const claim of this.claims) if (claim.sessionId === sessionId) this.claims.delete(claim)
    this.editContexts.delete(sessionId)
    this.textEdits.delete(sessionId)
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
    this.io.flush(sessionId)
    const claim: DraftClaim = {
      sessionId, scope, revision: this.revision(sessionId),
      text: this.getText(sessionId),
      attachments: this.snapshot(sessionId).attachments.map(file => ({ ...file })),
      textEditStart: this.textEdits.get(sessionId)?.length ?? 0,
      editContext: scope === 'composer' ? this.editContexts.get(sessionId) : undefined,
    }
    this.claims.add(claim)
    return claim
  }

  release(claim: DraftClaim) {
    this.claims.delete(claim)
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
    if (draft) this.clearIfUnedited(draft)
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

  private clearIfUnedited({ sessionId, scope, revision, text: sentText, attachments: sentAttachments, textEditStart }: DraftClaim) {
    this.io.flush(sessionId)
    const current = this.revision(sessionId)
    const currentText = this.getText(sessionId)
    const currentAttachments = this.snapshot(sessionId).attachments
    const textWasAppended = this.textEditsSince(textEditStart, sessionId, sentText)

    // A plain append is safe to split from the sent prefix. Any edit inside the
    // sent text keeps the whole value because the boundary can no longer be known.
    const text = current.text === revision.text
      ? ''
      : textWasAppended && currentText.startsWith(sentText)
        ? currentText.slice(sentText.length)
        : currentText
    const attachments = current.attachments === revision.attachments
      ? (current.text === revision.text || textWasAppended ? [] : currentAttachments)
      : textWasAppended || current.text === revision.text
        ? this.appendedAttachments(currentAttachments, sentAttachments)
        : currentAttachments

    if (scope === 'text') {
      this.setText(sessionId, text)
      this.show(sessionId, { text })
      return
    }
    this.replace(sessionId, { text, attachments })
  }

  private textEditsSince(start: number, sessionId: string, sentText: string) {
    const edits = this.textEdits.get(sessionId)?.slice(start) ?? []
    return edits.length > 0 && edits.every(({ from, to }) =>
      from.startsWith(sentText) && to.startsWith(sentText) && to.length >= from.length)
  }

  private appendedAttachments(current: DraftFile[], sent: readonly DraftFile[]) {
    if (sent.length > current.length || sent.some((ref, index) => !sameAttachment(ref, current[index]!))) return current
    return current.slice(sent.length)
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
