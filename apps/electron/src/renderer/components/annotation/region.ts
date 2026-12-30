// input: Pointer positions, marked regions and the user's comment
// output: Fractional regions, floating-panel placement and the text added to a chat draft
// pos: Pure rules shared by annotations on web pages and on in-app previews

import type { CSSProperties } from 'react'
import type { TFunction } from 'i18next'
import { escapeWebMarkdown } from '@craft-agent/shared/browser/web-quote'
import type { ViewportRect } from '../../../shared/sidebar-guest'

export interface Point { x: number; y: number }

/** Shorter drags are clicks: they mark the element under the pointer. */
const MIN_DRAG = 6
const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), max)

/** The region between two points of a surface, as fractions of its size. Empty for a click. */
export function dragRegion(from: Point, to: Point, size: { width: number; height: number }): ViewportRect {
  const [left, right] = [clamp(from.x, size.width), clamp(to.x, size.width)].sort((a, b) => a - b) as [number, number]
  const [top, bottom] = [clamp(from.y, size.height), clamp(to.y, size.height)].sort((a, b) => a - b) as [number, number]
  if (right - left < MIN_DRAG || bottom - top < MIN_DRAG) {
    return { x: clamp(from.x, size.width) / size.width, y: clamp(from.y, size.height) / size.height, width: 0, height: 0 }
  }
  return {
    x: left / size.width, y: top / size.height,
    width: (right - left) / size.width, height: (bottom - top) / size.height,
  }
}

/** Below the region when there is room, otherwise above it, otherwise at the bottom edge. */
export function placeNextTo(rect: ViewportRect, surfaceHeight: number, panelHeight: number): CSSProperties {
  const gap = 8
  const below = (rect.y + rect.height) * surfaceHeight + gap
  if (below + panelHeight <= surfaceHeight) return { top: below }
  const above = rect.y * surfaceHeight - gap - panelHeight
  return above >= 0 ? { top: above } : { bottom: gap }
}

export interface RegionNote {
  comment: string
  /** PNG bytes of the region. */
  image: Uint8Array
  region: { x: number; y: number; width: number; height: number }
  /** What `region` is measured in. */
  unit: 'page' | 'image' | 'preview'
  /** Finished Markdown: a link to the page, or the file's path. */
  source: string
  /** Text found at the region. It comes from the page or file, not from the user. */
  text: string
}

export function formatRegionNote(t: TFunction, note: RegionNote, imageName: string): string {
  const text = note.text.trim()
  // The text goes in by function: replacement patterns in page titles must stay text.
  const place = t(`annotation.place.${note.unit}`, { ...note.region, source: '{{source}}' }).replace('{{source}}', () => note.source)
  return [
    t('annotation.note', { image: imageName, comment: '{{comment}}' }).replace('{{comment}}', () => note.comment.trim()),
    place,
    ...(text ? [t('annotation.text'), ...escapeWebMarkdown(text).split('\n').map(line => `> ${line.trim()}`)] : []),
  ].join('\n')
}
