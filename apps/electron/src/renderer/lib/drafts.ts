/**
 * Helpers for persisting and hydrating session-input attachments.
 *
 * Two tracks, chosen per attachment at save time:
 *   - Track P (path-backed): absolute OS path captured via webUtils.getPathForFile.
 *     Persist just `{path, name}`. Re-read on hydrate via the readUserAttachment RPC.
 *   - Track C (content-backed): no local path is needed (paste, web-drag, queue edit). Persist the
 *     bytes inline in `ref.content`. Hydrate reconstructs the FileAttachment from
 *     the stored bytes, no disk read.
 *
 * The detection criterion is `isAbsolutePath(a.path)`. File-picker and OS-drag go
 * through `webUtils.getPathForFile` (exposed on `electronAPI.getFilePath`) which
 * returns the absolute path. Paste/web-drag keep the filename-only synthetic path.
 */

import type { FileAttachment } from '@craft-agent/shared/protocol'
import type { DraftAttachmentContent, DraftAttachmentRef } from '@craft-agent/shared/config'

/** Per-attachment cap on inlined draft content. Huge pastes are dropped from the draft
 *  (with a warn) rather than bloating drafts.json. Tuned to the same 20 MB limit the
 *  shared readFileAttachment helper uses for file reads. */
export const CONTENT_PERSIST_CAP = 20 * 1024 * 1024

export function isAbsolutePath(p: string): boolean {
  if (!p) return false
  if (p.startsWith('/')) return true
  if (/^[A-Za-z]:[\\/]/.test(p)) return true
  return false
}

/**
 * Estimate the persisted byte cost of an attachment. base64 inflates ~33% over raw.
 * Used for the 20 MB cap check before we commit it to drafts.json.
 */
function estimateContentBytes(a: FileAttachment): number {
  const padding = a.base64?.endsWith('==') ? 2 : a.base64?.endsWith('=') ? 1 : 0
  const base64Bytes = a.base64 ? Math.floor(a.base64.length * 0.75) - padding : 0
  const textBytes = a.text ? a.text.length : 0
  return Math.max(base64Bytes, textBytes)
}

function buildContent(a: FileAttachment): DraftAttachmentContent {
  return {
    type: a.type,
    mimeType: a.mimeType,
    size: a.size,
    ...(a.base64 !== undefined ? { base64: a.base64 } : {}),
    ...(a.text !== undefined ? { text: a.text } : {}),
    ...(a.thumbnailBase64 !== undefined ? { thumbnailBase64: a.thumbnailBase64 } : {}),
  }
}

// Keep the identity of a path-backed entry across view remounts without persisting
// a token or keeping its bytes alive. A new file at the same path gets its own token.
const entryIds = new WeakMap<FileAttachment | DraftAttachmentRef, symbol>()

function entryId(entry: FileAttachment | DraftAttachmentRef) {
  const existing = entryIds.get(entry)
  if (existing) return existing
  const id = Symbol()
  entryIds.set(entry, id)
  return id
}

export function sameDraftFile(sent: DraftFile, current: DraftFile): boolean {
  if (sent === current) return true
  if (sent.path !== current.path || sent.name !== current.name) return false
  if (sent.draftStatus || current.draftStatus) return entryId(sent) === entryId(current)
  // A completed read can reveal changed bytes even if the size stayed the same.
  if (sent.text === undefined && sent.base64 === undefined) return false
  return sent.type === current.type && sent.mimeType === current.mimeType && sent.size === current.size
    && sent.text === current.text && sent.base64 === current.base64
}

/**
 * Turn a live `FileAttachment` into the persisted `DraftAttachmentRef`, picking
 * Track P or Track C based on whether the attachment has a real OS path.
 *
 * Returns `null` for Track C attachments whose content exceeds the per-attachment
 * cap — the caller drops it from the draft with a console warn.
 */
export function toDraftRef(a: FileAttachment): DraftAttachmentRef | null {
  if (isAbsolutePath(a.path)) {
    const ref = { path: a.path, name: a.name }
    entryIds.set(ref, entryId(a))
    return ref
  }
  if (estimateContentBytes(a) > CONTENT_PERSIST_CAP) {
    return null
  }
  return { path: a.path, name: a.name, content: buildContent(a) }
}

/**
 * Reconstruct a `FileAttachment` from a content-backed draft ref. Pure data
 * transformation — no disk read, no RPC.
 */
export function attachmentFromContentRef(ref: DraftAttachmentRef): FileAttachment | null {
  if (!ref.content) return null
  return {
    type: ref.content.type,
    path: ref.path,
    name: ref.name,
    mimeType: ref.content.mimeType,
    size: ref.content.size,
    base64: ref.content.base64,
    text: ref.content.text,
    thumbnailBase64: ref.content.thumbnailBase64,
  }
}

// Renderer-only placeholders keep the original reference removable while disk IO runs.
// Object identity distinguishes two entries even when they point at the same path.
export type DraftFile = FileAttachment & { draftStatus?: 'loading' | 'missing' }

export function seedDraftFiles(refs: DraftAttachmentRef[]): DraftFile[] {
  return refs.map(ref => {
    const content = attachmentFromContentRef(ref)
    if (content) return content
    const file: DraftFile = {
      path: ref.path, name: ref.name, type: 'unknown', mimeType: '', size: 0, draftStatus: 'loading',
    }
    entryIds.set(file, entryId(ref))
    return file
  })
}

export async function loadDraftFiles(
  seed: DraftFile[],
  read: (path: string) => Promise<FileAttachment | null>,
) {
  const replacements = new Map<DraftFile, DraftFile>()
  await Promise.all(seed.map(async file => {
    if (!file.draftStatus) return
    const loaded = await read(file.path).catch(() => null)
    const replacement: DraftFile = loaded
      ? { ...loaded, path: file.path, name: file.name }
      : { ...file, draftStatus: 'missing' }
    entryIds.set(replacement, entryId(file))
    replacements.set(file, replacement)
  }))
  return (current: DraftFile[]) => current.map(file => replacements.get(file) ?? file)
}

export interface ComposerSnapshot {
  text: string
  attachments: DraftFile[]
}
