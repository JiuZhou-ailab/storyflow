// input: A surface to cover, a way to settle what was marked there, and a way to deliver the comment
// output: Click or drag to mark a region, then a comment box next to it
// pos: The one annotation layer, laid over sidebar web pages and in-app previews

import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { ViewportRect } from '../../../shared/sidebar-guest'
import { dragRegion, placeNextTo, type Point } from './region'

const PANEL_HEIGHT = 148

interface RegionAnnotatorProps<Mark extends { rect: ViewportRect }> {
  /** Settle a drag, or pick the element at a point when the region is empty. */
  locate: (rect: ViewportRect) => Promise<Mark | null>
  onSubmit: (mark: Mark, comment: string) => Promise<void>
  explain: (error: unknown) => string
  onClose: () => void
  /** Out of sight while the app window itself is captured. */
  hidden?: boolean
}

const percent = (value: number) => `${value * 100}%`

export function RegionAnnotator<Mark extends { rect: ViewportRect }>({ locate, onSubmit, explain, onClose, hidden }: RegionAnnotatorProps<Mark>) {
  const { t } = useTranslation()
  const surface = useRef<HTMLDivElement>(null)
  const start = useRef<Point | null>(null)
  const [drag, setDrag] = useState<ViewportRect | null>(null)
  const [mark, setMark] = useState<Mark | null>(null)
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Also when the comment box leaves after a failure: Escape must keep working.
  useEffect(() => { if (!mark) surface.current?.focus() }, [mark])

  function measure(event: PointerEvent): { point: Point; size: DOMRect } {
    const size = event.currentTarget.getBoundingClientRect()
    return { point: { x: event.clientX - size.left, y: event.clientY - size.top }, size }
  }

  async function finish(rect: ViewportRect) {
    setDrag(rect)
    setBusy(true)
    try {
      setMark(await locate(rect))
    } catch (reason) {
      setError(explain(reason))
    } finally {
      setDrag(null)
      setBusy(false)
    }
  }

  async function submit() {
    if (!mark || busy || !comment.trim()) return
    setBusy(true)
    setError(null)
    try {
      await onSubmit(mark, comment)
      onClose()
    } catch (reason) {
      // The region is no longer what was marked. Keep the words for the next try.
      setMark(null)
      setError(explain(reason))
      setBusy(false)
    }
  }

  const shown = mark?.rect ?? drag
  return (
    <div
      ref={surface} tabIndex={-1} role="group" aria-label={t('annotation.start')} data-testid="region-annotator"
      className="absolute inset-0 z-20 cursor-crosshair touch-none select-none overflow-hidden outline-none"
      style={{ visibility: hidden ? 'hidden' : 'visible' }}
      onKeyDown={event => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        onClose()
      }}
      onPointerDown={event => {
        if (event.button !== 0 || busy) return
        event.currentTarget.setPointerCapture(event.pointerId)
        start.current = measure(event).point
        setMark(null)
        setError(null)
      }}
      onPointerMove={event => {
        if (!start.current) return
        const { point, size } = measure(event)
        setDrag(dragRegion(start.current, point, size))
      }}
      onPointerUp={event => {
        if (!start.current) return
        const { point, size } = measure(event)
        const rect = dragRegion(start.current, point, size)
        start.current = null
        void finish(rect)
      }}
      onPointerCancel={() => { start.current = null; setDrag(null) }}
    >
      {shown ? (
        <div className="pointer-events-none absolute border-2 border-accent bg-accent/10"
          style={{ left: percent(shown.x), top: percent(shown.y), width: percent(shown.width), height: percent(shown.height) }} />
      ) : (
        <div role={error ? 'alert' : 'status'}
          className={`pointer-events-none absolute inset-x-3 top-3 mx-auto w-fit max-w-full rounded-md border border-foreground/10 bg-background px-3 py-1.5 text-xs shadow-middle ${error ? 'text-destructive' : 'text-foreground'}`}>
          {error ?? t('annotation.hint')}
        </div>
      )}
      {mark && (
        <form
          className="absolute inset-x-3 mx-auto flex max-w-80 cursor-default select-text flex-col gap-2 rounded-lg border border-foreground/10 bg-background p-2 shadow-middle"
          style={placeNextTo(mark.rect, surface.current?.clientHeight ?? 0, PANEL_HEIGHT)}
          onPointerDown={event => event.stopPropagation()}
          onSubmit={event => { event.preventDefault(); void submit() }}
        >
          <textarea autoFocus rows={3} value={comment} placeholder={t('annotation.placeholder')} aria-label={t('annotation.placeholder')}
            onChange={event => setComment(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void submit()
              }
            }}
            className="w-full resize-none rounded-md border border-foreground/15 bg-background px-2 py-1.5 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring" />
          <div className="flex justify-end gap-2 text-xs">
            <button type="button" onClick={onClose} className="rounded-md px-2.5 py-1 hover:bg-foreground/[0.06]">{t('common.cancel')}</button>
            <button type="submit" disabled={busy || !comment.trim()}
              className="rounded-md bg-foreground px-2.5 py-1 font-medium text-background disabled:opacity-40">{t('annotation.add')}</button>
          </div>
        </form>
      )}
    </div>
  )
}
