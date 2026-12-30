// input: A resize mode, width, optional resize affordance/header, and column content
// output: A left-handle resizable shell column (sash + panel) for the right side
// pos: Shared shape for the manuscript and directory columns in AppShell

import * as React from 'react'
import { animate, motion, useMotionValue, usePresence, useReducedMotion } from 'motion/react'
import { useResizeGradient } from '@/hooks/useResizeGradient'
import {
  PANEL_SASH_HIT_WIDTH,
  PANEL_SASH_LINE_WIDTH,
  PANEL_SLIDE_OFFSET,
  PANEL_SPRING,
} from './panel-constants'

/** The two right-side columns AppShell drives through this shape. */
export type ResizableColumnMode = 'document-dock' | 'directory-dock'

export interface ResizableColumnProps {
  /** Resize mode forwarded verbatim to onResizeStart. */
  mode: ResizableColumnMode
  /** data-panel-role on both the sash and the panel (e.g. 'document', 'directory'). */
  role: string
  /** Accessible label for the resize separator. */
  sashLabel: string
  /** Begins a drag; owns the width math and persistence. May accept a wider mode union. */
  onResizeStart: (mode: ResizableColumnMode, e: React.MouseEvent<HTMLDivElement>) => void
  keyboardResize?: { min: number; max: number; onChange: (width: number) => void }
  /** Current column width in px. */
  width: number
  /** Which edge hosts the resize sash and border. Defaults to 'left'. */
  sashSide?: 'left' | 'right'
  /** Ref attached to the panel body (used by neighbouring resize math). */
  panelRef?: React.Ref<HTMLDivElement>
  /** Keeps direct resize updates attached to the pointer instead of springing. */
  disableAnimation?: boolean
  /** Whether the resize sash is interactive. */
  resizable?: boolean
  /** Optional visual cue when outward drag crosses collapse warning zone. */
  previewCollapse?: boolean
  collapseHint?: React.ReactNode
  /** Optional header rendered above the scrolling body. */
  header?: React.ReactNode
  children: React.ReactNode
}

export function ResizableColumn({
  mode,
  role,
  sashLabel,
  onResizeStart,
  keyboardResize,
  width,
  sashSide = 'left',
  panelRef,
  disableAnimation = false,
  resizable = true,
  previewCollapse = false,
  collapseHint,
  header,
  children,
}: ResizableColumnProps) {
  const { ref: sashRef, handlers, gradientStyle } = useResizeGradient()
  const shouldReduceMotion = useReducedMotion()
  const instant = Boolean(disableAnimation || shouldReduceMotion)
  const transition = instant ? { duration: 0 } : PANEL_SPRING
  const slideOffset = sashSide === 'right' ? -PANEL_SLIDE_OFFSET : PANEL_SLIDE_OFFSET
  const [isPresent, safeToRemove] = usePresence()
  const localPanelRef = React.useRef<HTMLDivElement | null>(null)
  const motionWidth = useMotionValue(instant ? width : 0)

  const assignPanelRef = React.useCallback((node: HTMLDivElement | null) => {
    localPanelRef.current = node
    if (!panelRef) return
    if (typeof panelRef === 'function') {
      panelRef(node)
    } else {
      ;(panelRef as React.MutableRefObject<HTMLDivElement | null>).current = node
    }
  }, [panelRef])

  React.useLayoutEffect(() => {
    if (!isPresent) {
      if (instant) {
        motionWidth.jump(0)
        if (localPanelRef.current) localPanelRef.current.style.width = '0px'
        safeToRemove()
        return
      }
      const controls = animate(motionWidth, 0, {
        ...PANEL_SPRING,
        onComplete: safeToRemove,
      })
      return () => controls.stop()
    }
    if (instant) {
      motionWidth.jump(width)
      if (localPanelRef.current) localPanelRef.current.style.width = `${width}px`
      return
    }
    const controls = animate(motionWidth, width, PANEL_SPRING)
    return () => controls.stop()
  }, [instant, isPresent, motionWidth, safeToRemove, width])

  return (
    <motion.div
      ref={assignPanelRef}
      data-panel-role={role}
      initial={{ x: slideOffset, opacity: 0 }}
      animate={{ x: 0, opacity: 1 }}
      exit={{ x: slideOffset, opacity: 0 }}
      transition={transition}
      style={{ width: motionWidth }}
      className="relative h-full min-w-0 shrink-0 bg-background z-panel"
    >
      {resizable ? (
        <div
          key="resize-sash"
          ref={sashRef}
          data-panel-role={`${role}-resize-sash`}
          role="separator"
          aria-orientation="vertical"
          aria-label={sashLabel}
          tabIndex={keyboardResize ? 0 : undefined}
          aria-valuemin={keyboardResize?.min}
          aria-valuemax={keyboardResize?.max}
          aria-valuenow={keyboardResize ? width : undefined}
          onKeyDown={event => {
            if (!keyboardResize || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
            event.preventDefault()
            const delta = (event.key === 'ArrowLeft' ? -10 : 10) * (sashSide === 'left' ? -1 : 1)
            keyboardResize.onChange(Math.max(keyboardResize.min, Math.min(keyboardResize.max, width + delta)))
          }}
          // A <webview> beside the sash is another frame: without capture it takes the
          // moves and the release once the pointer is over it, and the drag never ends.
          onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
          onMouseDown={(e) => {
            handlers.onMouseDown()
            onResizeStart(mode, e)
          }}
          onMouseMove={handlers.onMouseMove}
          onMouseLeave={handlers.onMouseLeave}
          className="absolute inset-y-0 cursor-col-resize z-dropdown focus-visible:ring-1 focus-visible:ring-ring"
          style={
            sashSide === 'right'
              ? { right: 0, width: PANEL_SASH_HIT_WIDTH, transform: 'translateX(50%)' }
              : { left: 0, width: PANEL_SASH_HIT_WIDTH, transform: 'translateX(-50%)' }
          }
        >
          <div
            className="absolute inset-0 flex justify-center cursor-col-resize"
          >
            <div
              className="absolute inset-y-0 left-1/2 -translate-x-1/2 transition-colors"
              style={{
                ...(previewCollapse ? { backgroundColor: 'color-mix(in oklab, var(--destructive) 75%, transparent)' } : gradientStyle),
                width: previewCollapse ? 2 : PANEL_SASH_LINE_WIDTH,
              }}
            />
          </div>
          {previewCollapse ? collapseHint : null}
        </div>
      ) : (
        <div
          key="resize-hairline"
          className={`absolute inset-y-0 ${sashSide === 'right' ? 'right-0' : 'left-0'} w-px bg-foreground/[0.06]`}
        />
      )}
      <div
        key="column-viewport"
        className="absolute inset-0 overflow-hidden"
      >
        <div
          className={`absolute inset-y-0 ${sashSide === 'right' ? 'left-0' : 'right-0'} flex flex-col`}
          style={{ width }}
        >
          {header}
          {header || mode === 'directory-dock' ? (
            <div className="min-h-0 flex-1 overflow-auto">{children}</div>
          ) : children}
        </div>
      </div>
    </motion.div>
  )
}
