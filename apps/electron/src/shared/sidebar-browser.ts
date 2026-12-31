import type { WebImageExtension } from '@craft-agent/shared/browser/web-image'
import type { GuestRegion, GuestSelection, PagePosition, ViewportRect } from './sidebar-guest'

export const SIDEBAR_BROWSER_PARTITION = 'persist:browser-pane'
export const SIDEBAR_COMMAND = 'sidebar-browser:command'
export const SIDEBAR_EVENT = 'sidebar-browser:event'
export const SIDEBAR_CAPTURE_WINDOW = 'sidebar-browser:capture-window'

export type SidebarCommand =
  | { type: 'sync'; sessionId: string; selected: boolean; visible: boolean }
  | { type: 'navigate'; url: string }
  | { type: 'detach' }
  | { type: 'takeover'; active: boolean }
  | { type: 'clip' }
  | { type: 'locate'; rect: ViewportRect }
  | { type: 'capture'; rect: ViewportRect; position: PagePosition }

/** A page turned into Markdown, with the images that passed the content check. */
export interface PageClip {
  title: string
  url: string
  markdown: string
  images: Array<{
    placeholder: string
    url: string
    alt: string
    /** Missing when the image could not be fetched or is not a plain raster image. */
    file?: { extension: WebImageExtension; data: Uint8Array }
  }>
}

export interface RegionCapture {
  /** PNG bytes of exactly the chosen region. */
  data: Uint8Array
  /** CSS pixels: from the top left of the page for web pages, of the preview for files. */
  region: { x: number; y: number; width: number; height: number }
}

export type SidebarCommandResult<C extends SidebarCommand> =
  C['type'] extends 'clip' ? PageClip
    : C['type'] extends 'locate' ? GuestRegion | null
      : C['type'] extends 'capture' ? RegionCapture
        : void

export type SidebarEvent =
  | { type: 'popup'; url: string }
  | { type: 'focus' | 'hide' | 'close' }
  | { type: 'capture' | 'return-pending'; active: boolean }
  /** `stopping`: the turn was stopped, but its last browser step has not ended yet. */
  | { type: 'control'; active: boolean; stopping?: boolean }
  /** `awaitingUser`: the agent stopped at a step that is the user's to confirm or complete. */
  | { type: 'takeover'; active: boolean; awaitingUser: boolean }
  | { type: 'selection'; selection: GuestSelection | null }

/** Error names a command can fail with that the sidebar explains to the user. */
export const PAGE_MOVED = 'SidebarPageMoved'
export const PAGE_SENSITIVE = 'SidebarPageSensitive'

export interface SidebarBridge {
  command<C extends SidebarCommand>(id: number, command: C): Promise<SidebarCommandResult<C>>
  subscribe(listener: (id: number, event: SidebarEvent) => void): () => void
  /** Capture part of this window, given in its own CSS pixels. */
  captureWindow(rect: { x: number; y: number; width: number; height: number }): Promise<Uint8Array>
}

declare global {
  interface Window { sidebarBrowser: SidebarBridge }
}
