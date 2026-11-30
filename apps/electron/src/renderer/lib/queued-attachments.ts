import type { FileAttachment, StoredAttachment } from '../../shared/types'
import { readAttachmentBatch } from '../components/app-shell/input/free-form-input-behavior'
import { CONTENT_PERSIST_CAP } from './drafts'

export async function readQueuedAttachments(
  attachments: readonly StoredAttachment[],
  isCurrent = () => true,
): Promise<FileAttachment[]> {
  let restoreError: Error | undefined
  const restored = await readAttachmentBatch(attachments, async (attachment) => {
    if (restoreError || !isCurrent()) return null
    try {
      const original = attachment.representations?.find(item => item.kind === 'original')
      const originalPath = original?.path ?? attachment.storedPath
      if (!originalPath || attachment.size <= 0 || attachment.size > CONTENT_PERSIST_CAP) {
        throw new Error('Invalid stored original')
      }
      const bytes = await window.electronAPI.readFileBinary(originalPath)
      if (bytes.byteLength !== attachment.size) throw new Error('Stored original size changed')
      if (original?.sha256) {
        const digest = await crypto.subtle.digest('SHA-256', bytes)
        if (new Uint8Array(digest).toHex() !== original.sha256) {
          throw new Error('Stored original checksum changed')
        }
      }
      return {
        // A content-backed draft works even when the original is on a remote Host.
        path: `queued-${attachment.id}`,
        name: attachment.name,
        type: attachment.type,
        mimeType: attachment.mimeType,
        size: bytes.byteLength,
        base64: bytes.toBase64(),
        thumbnailBase64: attachment.thumbnailBase64,
      }
    } catch (cause) {
      restoreError ??= new Error(attachment.name, { cause })
      return null
    }
  })
  if (restoreError) throw restoreError
  return restored
}
