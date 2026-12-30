// input: Facts a sidebar web page may report, and page data the main process asks for
// output: Channel names and payload types shared by the guest preload and the main process
// pos: Contract across the least trusted boundary of the sidebar browser; main re-validates every payload

/** Sync question from the guard: may this sensitive control be activated right now? */
export const GUEST_GUARD = 'sidebar-guest:guard'
export const GUEST_SELECTION = 'sidebar-guest:selection'

/** A rectangle as fractions of the page viewport, so page zoom and display scale do not matter. */
export interface ViewportRect {
  x: number
  y: number
  width: number
  height: number
}

export interface GuestSelection {
  text: string
  rect: ViewportRect
}

export interface GuestClip {
  title: string
  url: string
  markdown: string
  /** Each image appears in `markdown` as its placeholder. */
  images: Array<{ placeholder: string; url: string; alt: string }>
}

/** Where the page was when a region was chosen. A capture is refused once it has moved. */
export interface PagePosition {
  url: string
  scrollX: number
  scrollY: number
}

export interface GuestRegion {
  rect: ViewportRect
  text: string
  position: PagePosition
  /** The region shows a field for a password, code or card number. */
  credentials: boolean
}

/** Lives only in the preload's isolated world. Pages cannot see it. */
export interface GuestPageApi {
  clip(): GuestClip
  /** Describe a dragged region, or the element under a point when the region is empty. */
  locate(rect: ViewportRect): GuestRegion | null
}

export const GUEST_API_NAME = '__storyflowGuest'
/** Electron runs preloads of context-isolated pages in this world. */
export const GUEST_WORLD_ID = 999
