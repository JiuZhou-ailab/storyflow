import * as React from 'react'
import type { AnnotationV1 } from '@craft-agent/core'
import { createTextSelectionAnnotation, hasExistingTextRangeAnnotation } from './annotation-core'
import { clearDomSelection } from './selection-restore'
import type { useAnnotationInteractionController } from './use-annotation-interaction-controller'

/**
 * Persists a new annotation. A rejection means "not saved": the host has already
 * told the user why, and the annotation surface keeps the note for a retry.
 */
export type AddAnnotationHandler = (messageId: string, annotation: AnnotationV1) => void | Promise<void>

/** Persists changes to an annotation. Rejections follow {@link AddAnnotationHandler}. */
export type UpdateAnnotationHandler = (
  messageId: string,
  annotationId: string,
  patch: Partial<AnnotationV1>,
) => void | Promise<void>

export interface UseAnnotationSaveOptions {
  messageId?: string
  sessionId?: string
  annotations?: AnnotationV1[]
  interaction: Pick<ReturnType<typeof useAnnotationInteractionController>, 'state' | 'closeAll' | 'markSubmitSuccess'>
  onAddAnnotation?: AddAnnotationHandler
  onUpdateAnnotation?: UpdateAnnotationHandler
}

async function isSaved(save: () => void | Promise<void>): Promise<boolean> {
  try {
    await save()
    return true
  } catch {
    // Reported by the host, see AddAnnotationHandler.
    return false
  }
}

function buildNotePatch(annotation: AnnotationV1, note: string): Partial<AnnotationV1> {
  const otherBodies = annotation.body.filter(body => body.type !== 'highlight' && body.type !== 'note')
  const otherMeta = { ...(annotation.meta ?? {}) }
  delete otherMeta.followUp
  const now = Date.now()

  return {
    body: [
      { type: 'highlight' },
      ...(note.length > 0 ? [{ type: 'note', text: note, format: 'plain' } as const] : []),
      ...otherBodies,
    ],
    intent: note.length > 0 ? 'comment' : 'highlight',
    updatedAt: now,
    meta: note.length > 0
      ? { ...otherMeta, followUp: { text: note, updatedAt: now } }
      : (Object.keys(otherMeta).length > 0 ? otherMeta : undefined),
  }
}

/**
 * Save flow shared by every annotation surface: build the annotation, wait for
 * the host, and drop the draft only once it is stored.
 */
export function useAnnotationSave({
  messageId,
  sessionId,
  annotations,
  interaction,
  onAddAnnotation,
  onUpdateAnnotation,
}: UseAnnotationSaveOptions) {
  const { state, closeAll, markSubmitSuccess } = interaction
  const { activeAnnotationDetail, pendingSelection } = state

  // The controller creates a new object each time an annotation or selection is
  // opened, so identity tells whether the reader is still on the submitted note.
  const target = activeAnnotationDetail ?? pendingSelection
  const targetRef = React.useRef(target)
  targetRef.current = target

  // The ref blocks a second submit before React re-renders; the state locks the editor.
  const savingTargetRef = React.useRef<typeof target>(null)
  const [savingTarget, setSavingTarget] = React.useState<typeof target>(null)

  const addAnnotation = React.useCallback(async (annotation: AnnotationV1): Promise<boolean> => {
    if (!messageId || !onAddAnnotation) return false
    return isSaved(() => onAddAnnotation(messageId, annotation))
  }, [messageId, onAddAnnotation])

  /** Resolves to the stored note, or null when nothing was saved. */
  const saveFollowUp = React.useCallback(async (draft: string): Promise<{ annotationId: string; note: string } | null> => {
    if (!messageId || !target || savingTargetRef.current === target) return null

    const note = draft.trim()
    let annotationId: string
    let save: () => Promise<boolean>

    if (activeAnnotationDetail) {
      const annotation = annotations?.find(item => item.id === activeAnnotationDetail.annotationId)
      if (!onUpdateAnnotation || !annotation) {
        closeAll()
        return null
      }
      annotationId = annotation.id
      save = () => isSaved(() => onUpdateAnnotation(messageId, annotation.id, buildNotePatch(annotation, note)))
    } else {
      if (!onAddAnnotation || !pendingSelection) return null
      if (hasExistingTextRangeAnnotation(annotations, pendingSelection.start, pendingSelection.end)) {
        closeAll()
        return null
      }
      const annotation = createTextSelectionAnnotation(messageId, pendingSelection, note, sessionId ?? '')
      annotationId = annotation.id
      save = () => addAnnotation(annotation)
    }

    savingTargetRef.current = target
    setSavingTarget(target)
    const saved = await save()
    if (savingTargetRef.current === target) {
      savingTargetRef.current = null
      setSavingTarget(null)
    }

    if (!saved) return null

    // The reader may have moved on to another note while this one was saving.
    if (targetRef.current === target) {
      markSubmitSuccess()
      if (!activeAnnotationDetail) clearDomSelection()
    }

    return { annotationId, note }
  }, [
    messageId,
    sessionId,
    annotations,
    target,
    activeAnnotationDetail,
    pendingSelection,
    onAddAnnotation,
    onUpdateAnnotation,
    addAnnotation,
    closeAll,
    markSubmitSuccess,
  ])

  return {
    addAnnotation,
    saveFollowUp,
    /** True while the note on screen is being saved; edits made now would be lost. */
    isSaving: savingTarget !== null && savingTarget === target,
  }
}
