import { useState, useEffect, useLayoutEffect, useCallback, useRef, type RefObject } from 'react'

/**
 * Measures an element's current content-box inline size synchronously from DOM layout.
 * Falls back to `clientWidth` when bounding rects are unavailable (e.g. non-layout tests).
 */
export function measureContainerInlineSize(el: HTMLElement | null): number {
  if (!el) return 0
  const rectWidth = el.getBoundingClientRect().width
  if (rectWidth <= 0) return el.clientWidth
  const style = window.getComputedStyle(el)
  const paddingX = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
  const borderX = (Number.parseFloat(style.borderLeftWidth) || 0) + (Number.parseFloat(style.borderRightWidth) || 0)
  return Math.max(0, rectWidth - paddingX - borderX)
}

/**
 * Tracks the inline-size (width) of a DOM element using ResizeObserver, window resize,
 * initial layout measurement, and an imperative `syncWidth` helper for click/reveal handlers
 * that may run right after a resize before ResizeObserver delivers its async callback.
 */
export function useSyncContainerWidth(ref: RefObject<HTMLElement | null>): [number, () => number] {
  const [width, setWidth] = useState(0)
  const latestWidthRef = useRef(0)
  latestWidthRef.current = width

  const syncWidth = useCallback((): number => {
    const measured = measureContainerInlineSize(ref.current)
    if (measured > 0 && measured !== latestWidthRef.current) {
      latestWidthRef.current = measured
      setWidth(measured)
    }
    return measured > 0 ? measured : latestWidthRef.current
  }, [ref])

  useLayoutEffect(() => {
    syncWidth()
  }, [syncWidth])

  useEffect(() => {
    const el = ref.current
    if (!el) return

    const ro = new ResizeObserver(([entry]) => {
      const next = entry?.contentBoxSize?.[0]?.inlineSize ?? measureContainerInlineSize(el)
      if (next > 0 && next !== latestWidthRef.current) {
        latestWidthRef.current = next
        setWidth(next)
      }
    })
    ro.observe(el)
    window.addEventListener('resize', syncWidth)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', syncWidth)
    }
  }, [ref, syncWidth])

  return [width, syncWidth]
}

/**
 * Tracks the inline-size (width) of a DOM element using ResizeObserver.
 *
 * Used by AppShell to derive `isAutoCompact` — when the shell container
 * is narrower than the mobile threshold, sidebar/navigator auto-collapse
 * and panels switch to single-panel mode.
 *
 * Returns 0 until the element is first measured.
 */
export function useContainerWidth(ref: RefObject<HTMLElement | null>): number {
  return useSyncContainerWidth(ref)[0]
}
