// input: Any in-app preview, the path it shows and where notes go
// output: The same preview with an entry for marking a region of it
// pos: Connects the shared annotation layer to previews drawn by this window

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { MessageSquareDashed } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ViewportRect } from '../../../shared/sidebar-guest'
import type { RegionNote } from './region'
import { RegionAnnotator } from './RegionAnnotator'

const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, figure, table, img, video, canvas, pre'

interface PreviewMark {
  rect: ViewportRect
  text: string
  region: RegionNote['region']
  unit: RegionNote['unit']
}

/** Region of the picture itself, in its own pixels, when the mark is on one. */
function regionInImage(image: HTMLImageElement, box: DOMRect): RegionNote['region'] | null {
  const shown = image.getBoundingClientRect()
  if (!image.naturalWidth || !shown.width) return null
  const scale = image.naturalWidth / shown.width
  const left = Math.max(box.left, shown.left)
  const top = Math.max(box.top, shown.top)
  const width = Math.min(box.right, shown.right) - left
  const height = Math.min(box.bottom, shown.bottom) - top
  return width > 0 && height > 0
    ? { x: (left - shown.left) * scale, y: (top - shown.top) * scale, width: width * scale, height: height * scale }
    : null
}

const rounded = ({ x, y, width, height }: RegionNote['region']) =>
  ({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) })

export function locateInPreview(surface: HTMLElement, content: HTMLElement, rect: ViewportRect): PreviewMark | null {
  const size = surface.getBoundingClientRect()
  const centre = { x: size.left + (rect.x + rect.width / 2) * size.width, y: size.top + (rect.y + rect.height / 2) * size.height }
  const under = document.elementsFromPoint(centre.x, centre.y).find(element => content.contains(element) && element !== content)
  const element = under?.closest<HTMLElement>(BLOCKS) ?? (under as HTMLElement | undefined)

  let box = new DOMRect(size.left + rect.x * size.width, size.top + rect.y * size.height, rect.width * size.width, rect.height * size.height)
  if (!rect.width || !rect.height) {
    if (!element) return null
    const found = element.getBoundingClientRect()
    const left = Math.max(found.left, size.left)
    const top = Math.max(found.top, size.top)
    box = new DOMRect(left, top, Math.min(found.right, size.right) - left, Math.min(found.bottom, size.bottom) - top)
    if (box.width <= 0 || box.height <= 0) return null
  }

  const inImage = element instanceof HTMLImageElement ? regionInImage(element, box) : null
  return {
    rect: {
      x: (box.left - size.left) / size.width, y: (box.top - size.top) / size.height,
      width: box.width / size.width, height: box.height / size.height,
    },
    text: (element instanceof HTMLImageElement ? '' : element?.innerText ?? '').trim().slice(0, 200),
    region: rounded(inImage ?? { x: box.left - size.left, y: box.top - size.top, width: box.width, height: box.height }),
    unit: inImage ? 'image' : 'preview',
  }
}

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))

export function PreviewAnnotator({ path, onAnnotate, children }: {
  /** Shown to the AI as the place the note is about. */
  path: string
  /** Missing where the window cannot be captured: the preview then stays as it is. */
  onAnnotate?: (note: RegionNote) => void
  children: ReactNode
}) {
  const { t } = useTranslation()
  const surface = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState(false)
  const [capturing, setCapturing] = useState(false)
  // Not a key: the manuscript editor below must survive a chapter switch.
  useEffect(() => { setActive(false) }, [path])

  async function submit({ rect, text, region, unit }: PreviewMark, comment: string) {
    const size = surface.current!.getBoundingClientRect()
    setCapturing(true)
    try {
      // The layer and its button must be off the screen before the window is captured.
      await nextFrame()
      await nextFrame()
      const image = await window.sidebarBrowser.captureWindow({
        x: size.left + rect.x * size.width, y: size.top + rect.y * size.height,
        width: rect.width * size.width, height: rect.height * size.height,
      })
      onAnnotate?.({ comment, image, region, unit, text, source: `\`${path.replaceAll('`', '')}\`` })
    } finally {
      setCapturing(false)
    }
  }

  return (
    <div ref={surface} className="relative h-full min-h-0 min-w-0">
      <div ref={content} className="h-full min-h-0 min-w-0">{children}</div>
      {onAnnotate && !active && (
        // In a preview this short the button would sit on the preview's own toolbar.
        <div className="pointer-events-none absolute inset-0 z-10 [container-type:size]">
          <button type="button" title={t('annotation.start')} aria-label={t('annotation.start')} onClick={() => setActive(true)}
            className="pointer-events-auto absolute bottom-3 left-3 rounded-md border border-foreground/10 bg-background p-1.5 text-muted-foreground shadow-middle hover:text-foreground [@container(max-height:100px)]:hidden">
            <MessageSquareDashed size={15} />
          </button>
        </div>
      )}
      {active && (
        <RegionAnnotator<PreviewMark>
          locate={async rect => locateInPreview(surface.current!, content.current!, rect)}
          onSubmit={submit}
          explain={() => t('annotation.failed')}
          onClose={() => setActive(false)}
          hidden={capturing}
        />
      )}
    </div>
  )
}
