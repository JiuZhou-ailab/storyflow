// input: A past user message to edit, and the conversation's draft store
// output: The message back in its own conversation's draft, with the replaced draft recoverable
// pos: Sole owner of the restore after a rewind this window started

import type { TFunction } from 'i18next'
import type { toast as sonner } from 'sonner'
import type { SessionRewindResult } from '@craft-agent/shared/protocol'
import type { FileAttachment, Message } from '../../shared/types'
import type { ComposerSnapshot } from './drafts'
import type { DraftClaim, SessionDrafts } from './session-drafts'

export async function rewindIntoDraft({
  drafts, sessionId, sessionTitle, message, isOnScreen, readAttachments, rewind, focus, toast, t,
}: {
  drafts: SessionDrafts
  sessionId: string
  sessionTitle: string
  message: Pick<Message, 'content' | 'attachments'>
  /** Whether the panel that started this still shows the conversation. */
  isOnScreen: () => boolean
  readAttachments: (attachments: NonNullable<Message['attachments']>) => Promise<FileAttachment[]>
  rewind: () => Promise<SessionRewindResult>
  focus: () => void
  toast: Pick<typeof sonner, 'success' | 'info' | 'warning' | 'error'>
  t: TFunction
}): Promise<void> {
  const pending = drafts.beginRewind(sessionId)
  if (!pending) return

  // Notices outlive a session switch, so they name the conversation once it is off screen.
  const place = () => isOnScreen() ? undefined : sessionTitle
  const isEmpty = (draft: ComposerSnapshot) => !draft.text && draft.attachments.length === 0

  /** `seen` is the draft the user agreed to replace; a later edit asks again. */
  const restore = (target: ComposerSnapshot, seen?: DraftClaim['revision']) => {
    const current = drafts.snapshot(sessionId)
    const description = place()
    const agreed = seen?.text === current.revision.text && seen.attachments === current.revision.attachments
    if (!isEmpty(current) && !agreed) {
      toast.info(t('chat.replaceDraftTitle'), {
        description,
        duration: Infinity,
        cancel: { label: t('chat.keepDraft'), onClick: () => {} },
        action: { label: t('chat.replaceDraft'), onClick: () => restore(target, current.revision) },
      })
      return
    }
    const replaced = drafts.replace(sessionId, target)
    if (isOnScreen()) focus()
    if (!isEmpty(current)) {
      toast.info(t('chat.replaceDraft'), {
        description,
        duration: Infinity,
        action: { label: t('toast.undo'), onClick: () => restore(current, replaced) },
      })
    }
  }

  let result: SessionRewindResult | undefined
  try {
    // Validate original bytes before the Host can truncate the transcript.
    const attachments = await readAttachments(message.attachments ?? [])
    if (!isOnScreen()) return
    try {
      result = await rewind()
    } catch (error) {
      // The event proves the transcript was cut even though the result was lost.
      if (!pending.truncated) throw error
      result = { success: true, draftText: pending.truncated.draftText ?? message.content }
    }
    if (!result.success) {
      toast.warning(t('chat.rewindLegacyUnavailable'), {
        description: t('chat.rewindLegacyDescription'),
        action: {
          label: t('chat.restoreToInput'),
          onClick: () => restore({ text: message.content, attachments }),
        },
      })
      return
    }
    toast.success(t('chat.rewindReady'), { description: place() })
    restore({ text: result.draftText ?? message.content ?? '', attachments })
  } catch (error) {
    console.error('[rewind] Failed to rewind conversation:', error)
    toast.error(t('chat.rewindFailed'), {
      description: error instanceof Error ? error.message : undefined,
    })
  } finally {
    drafts.endRewind(sessionId, pending, result?.success === true)
  }
}
