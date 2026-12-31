// input: Reports and page data from the guest preload, plus the guest's own network session
// output: Validated selections, regions and page clips; the answer to "may this control be activated"
// pos: Main-process side of the guest boundary; page-controlled values stop being trusted input here

import type { Session, WebContents } from 'electron'
import type { BrowserScreenshotRegionTarget, BrowserScreenshotResult } from '@craft-agent/server-core/handlers'
import type { SensitiveActionKind } from '@craft-agent/shared/browser/sensitive-action'
import {
  WEB_CLIP_MAX_IMAGES, WEB_CLIP_MAX_TOTAL_BYTES, WEB_IMAGE_MAX_BYTES, inspectWebImage,
} from '@craft-agent/shared/browser/web-image'
import { WEB_QUOTE_MAX_CHARS } from '@craft-agent/shared/browser/web-quote'
import { PAGE_MOVED, PAGE_SENSITIVE, type PageClip, type RegionCapture } from '../shared/sidebar-browser'
import {
  GUEST_API_NAME, GUEST_GUARD, GUEST_SELECTION, GUEST_WORLD_ID,
  type GuestPageApi, type GuestRegion, type GuestSelection, type PagePosition, type ViewportRect,
} from '../shared/sidebar-guest'

const IMAGE_TIMEOUT_MS = 15_000
const IMAGE_CONCURRENCY = 4
const PAGE_CALL_TIMEOUT_MS = 15_000

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isFraction = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1

export function parseViewportRect(value: unknown): ViewportRect | null {
  if (!isRecord(value)) return null
  const { x, y, width, height } = value
  if (![x, y, width, height].every(isFraction)) return null
  const rect = { x, y, width, height } as ViewportRect
  // Fractions of a drag that ends on the edge can add up to a hair over 1.
  return rect.x + rect.width <= 1.001 && rect.y + rect.height <= 1.001 ? rect : null
}

function parsePagePosition(value: unknown): PagePosition | null {
  return isRecord(value) && typeof value.url === 'string'
    && Number.isFinite(value.scrollX) && Number.isFinite(value.scrollY)
    ? { url: value.url, scrollX: Number(value.scrollX), scrollY: Number(value.scrollY) } : null
}

function parseRegion(value: unknown): GuestRegion | null {
  if (!isRecord(value)) return null
  const rect = parseViewportRect(value.rect)
  const position = parsePagePosition(value.position)
  if (!rect || !position || typeof value.text !== 'string') return null
  return { rect, position, text: value.text.slice(0, 200), credentials: value.credentials !== false }
}

function parseSelection(value: unknown): GuestSelection | null {
  if (!isRecord(value) || typeof value.text !== 'string') return null
  const rect = parseViewportRect(value.rect)
  return rect && value.text.trim() ? { text: value.text.slice(0, WEB_QUOTE_MAX_CHARS + 1), rect } : null
}

export interface GuestBridgeHandlers {
  /** True while the agent, not the user, is operating the page. */
  isAgentActing: () => boolean
  onUserOnlyAction: (kind: SensitiveActionKind) => void
  onSelection: (selection: GuestSelection | null) => void
}

export function attachGuestBridge(contents: WebContents, handlers: GuestBridgeHandlers): void {
  contents.ipc.on(GUEST_GUARD, (event, kind: SensitiveActionKind) => {
    const stop = handlers.isAgentActing()
    // The page waits for this answer, so give it before doing anything else.
    event.returnValue = stop
    if (stop) handlers.onUserOnlyAction(kind)
  })
  contents.ipc.on(GUEST_SELECTION, (event, selection: unknown) => {
    if (event.senderFrame !== contents.mainFrame) return
    handlers.onSelection(parseSelection(selection))
  })
}

/** Call the preload's page API. The page itself can neither see nor replace it. */
export async function callGuestPage<K extends keyof GuestPageApi>(
  contents: WebContents,
  method: K,
  ...args: Parameters<GuestPageApi[K]>
): Promise<ReturnType<GuestPageApi[K]>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      contents.executeJavaScriptInIsolatedWorld(GUEST_WORLD_ID, [
        { code: `${GUEST_API_NAME}.${method}(...${JSON.stringify(args)})` },
      ]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('The page did not respond')), PAGE_CALL_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Read a response without ever holding more than the limit. */
async function readLimited(response: Response, limit: number): Promise<Uint8Array | null> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length') ?? 0) > limit) {
    await response.body?.cancel()
    return null
  }
  const chunks: Uint8Array[] = []
  let size = 0
  // Leaving the loop early cancels the download.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength
    if (size > limit) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export type LoadImage = (url: string, limit: number) => Promise<Uint8Array | null>

/**
 * Prefer the bytes the page already loaded: no second request, and it works
 * for images behind a login or a referrer check.
 */
export function createImageLoader(
  session: Pick<Session, 'fetch'>,
  pageUrl: string,
  readLoaded: LoadImage,
): LoadImage {
  return async (url, limit) => {
    const target = URL.parse(url)
    if (!target || !['https:', 'http:', 'data:', 'blob:'].includes(target.protocol)) return null
    if (target.protocol === 'data:') return url.length > limit * 1.4 ? null : readLimited(await fetch(url), limit)
    const loaded = await readLoaded(url, limit)
    if (loaded || target.protocol === 'blob:') return loaded
    return readLimited(await session.fetch(url, {
      headers: referrerFor(target, pageUrl), signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    }), limit)
  }
}

/** Same rule as a browser's default: other sites learn only which site asked. */
function referrerFor(target: URL, pageUrl: string): Record<string, string> {
  const page = URL.parse(pageUrl)
  if (!page || !/^https?:$/.test(page.protocol) || (page.protocol === 'https:' && target.protocol === 'http:')) return {}
  return { referer: page.origin === target.origin ? `${page.origin}${page.pathname}${page.search}` : `${page.origin}/` }
}

export async function collectPageClip(value: unknown, load: LoadImage, warn: (message: string) => void): Promise<PageClip> {
  if (!isRecord(value) || typeof value.markdown !== 'string' || typeof value.title !== 'string'
    || typeof value.url !== 'string' || !Array.isArray(value.images)) throw new Error('The page returned no readable content')
  const images: PageClip['images'] = value.images.filter(isRecord).map(image => ({
    placeholder: String(image.placeholder), url: String(image.url), alt: String(image.alt).slice(0, 200),
  }))

  let budget = WEB_CLIP_MAX_TOTAL_BYTES
  const queue = images.slice(0, WEB_CLIP_MAX_IMAGES)
  const work = async () => {
    for (let image = queue.shift(); image; image = queue.shift()) {
      try {
        const data = await load(image.url, Math.min(WEB_IMAGE_MAX_BYTES, budget))
        const info = data && inspectWebImage(data)
        // Another download may have used up the budget meanwhile.
        if (!data || !info || data.byteLength > budget) continue
        budget -= data.byteLength
        image.file = { extension: info.extension, data }
      } catch (error) {
        // One broken image must not lose the article. The caller reports how many are missing.
        warn(`page image not saved: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  await Promise.all(Array.from({ length: IMAGE_CONCURRENCY }, work))
  return { title: value.title.slice(0, 500), url: value.url, markdown: value.markdown, images }
}

export async function clipGuestPage(contents: WebContents, readLoaded: LoadImage, warn: (message: string) => void): Promise<PageClip> {
  const load = createImageLoader(contents.session, contents.getURL(), readLoaded)
  return collectPageClip(await callGuestPage(contents, 'clip'), load, warn)
}

export async function locateGuestRegion(contents: WebContents, rect: unknown): Promise<GuestRegion | null> {
  const wanted = parseViewportRect(rect)
  if (!wanted) throw new Error('Invalid region')
  return parseRegion(await callGuestPage(contents, 'locate', wanted))
}

function namedError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name })
}

/**
 * Cut out a region the user marked, at the display's own resolution.
 * The page keeps running while the user writes, so it may have moved since.
 */
export async function captureGuestRegion(
  contents: WebContents,
  rect: unknown,
  position: unknown,
  screenshot: (target: BrowserScreenshotRegionTarget) => Promise<BrowserScreenshotResult>,
): Promise<RegionCapture> {
  const marked = parsePagePosition(position)
  const region = await locateGuestRegion(contents, rect)
  if (!marked || !region) throw new Error('Invalid region')
  const now = region.position
  if (now.url !== marked.url || Math.abs(now.scrollX - marked.scrollX) >= 1 || Math.abs(now.scrollY - marked.scrollY) >= 1) {
    throw namedError(PAGE_MOVED, 'The page moved after the region was marked')
  }
  if (region.credentials) throw namedError(PAGE_SENSITIVE, 'The region shows a field for a password, code or card number')

  const size = await contents.executeJavaScriptInIsolatedWorld(GUEST_WORLD_ID, [{ code: '({ width: innerWidth, height: innerHeight })' }])
  const x = region.rect.x * size.width
  const y = region.rect.y * size.height
  const { imageBuffer } = await screenshot({
    x, y, width: region.rect.width * size.width, height: region.rect.height * size.height, scale: 'device',
  })
  return {
    data: imageBuffer,
    region: {
      x: Math.round(x + now.scrollX), y: Math.round(y + now.scrollY),
      width: Math.round(region.rect.width * size.width), height: Math.round(region.rect.height * size.height),
    },
  }
}

/** Capture part of the app window. `rect` is in the window's own CSS pixels. */
export async function captureWindowRegion(host: WebContents, rect: unknown): Promise<Uint8Array> {
  if (!isRecord(rect)) throw new Error('Invalid region')
  const zoom = host.getZoomFactor()
  const [x, y, width, height] = [rect.x, rect.y, rect.width, rect.height].map(value => Number(value) * zoom) as [number, number, number, number]
  if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width <= 0 || height <= 0) throw new Error('Invalid region')
  const left = Math.floor(x)
  const top = Math.floor(y)
  const image = await host.capturePage({
    x: left, y: top, width: Math.ceil(x + width) - left, height: Math.ceil(y + height) - top,
  })
  if (image.isEmpty()) throw new Error('The window could not be captured')
  return image.toPNG()
}
