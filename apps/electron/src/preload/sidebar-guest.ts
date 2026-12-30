// input: Events and content of a page shown in the sidebar browser
// output: Selection reports, page data on request, and a stop before user-only actions
// pos: Sandboxed, context-isolated preload for guest pages; exposes nothing to them

import { ipcRenderer } from 'electron'
import { classifySensitiveAction, keyActionTrigger, type ActionTrigger } from '@craft-agent/shared/browser/sensitive-action'
import { WEB_QUOTE_MAX_CHARS } from '@craft-agent/shared/browser/web-quote'
import { describeControls, isCredentialField } from '../shared/describe-controls'
import {
  GUEST_API_NAME, GUEST_GUARD, GUEST_SELECTION,
  type GuestPageApi, type GuestRegion, type GuestSelection, type ViewportRect,
} from '../shared/sidebar-guest'
import { clipPage } from './page-clip'

// ---------------------------------------------------------------------------
// Guard. The browser tool checks a control before touching it. This catches
// what it cannot foresee: clicks made by page scripts, and frames from other
// sites. It runs before any page script can add a listener.
// ---------------------------------------------------------------------------

/** The rest of a stopped gesture (mouseup, click) must not get through either. */
const GESTURE_MS = 1000
let stoppedUntil = 0

function guard(event: Event, target: EventTarget | null, trigger: ActionTrigger): void {
  const stop = () => {
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  if (performance.now() < stoppedUntil) return stop()
  const element = target instanceof Element ? target : null
  const kind = classifySensitiveAction(describeControls(element, trigger), trigger)
  // Main knows whether the agent or the user is acting. Only sensitive controls ask.
  if (!kind || !ipcRenderer.sendSync(GUEST_GUARD, kind)) return
  stoppedUntil = performance.now() + GESTURE_MS
  stop()
}

for (const type of ['pointerdown', 'mousedown', 'click'] as const) {
  window.addEventListener(type, event => guard(event, event.composedPath()[0] ?? null, 'click'), { capture: true })
}
window.addEventListener('submit', event => {
  guard(event, event.submitter ?? event.composedPath()[0] ?? null, 'click')
}, { capture: true })
window.addEventListener('keydown', event => {
  const modifiers = [event.ctrlKey && 'control', event.metaKey && 'meta'].filter(value => value !== false)
  const trigger = keyActionTrigger(event.key, modifiers)
  if (trigger) guard(event, event.composedPath()[0] ?? null, trigger)
}, { capture: true })

// ---------------------------------------------------------------------------
// Selection and page data, main frame only
// ---------------------------------------------------------------------------

function toViewport(rect: { left: number; top: number; right: number; bottom: number }): ViewportRect | null {
  const left = Math.max(0, rect.left)
  const top = Math.max(0, rect.top)
  const right = Math.min(innerWidth, rect.right)
  const bottom = Math.min(innerHeight, rect.bottom)
  if (right <= left || bottom <= top) return null
  return {
    x: left / innerWidth, y: top / innerHeight,
    width: (right - left) / innerWidth, height: (bottom - top) / innerHeight,
  }
}

function readSelection(): GuestSelection | null {
  const selection = getSelection()
  // Text selected inside a form field counts as collapsed here, so it is never reported.
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const text = selection.toString().slice(0, WEB_QUOTE_MAX_CHARS + 1)
  const rect = toViewport(selection.getRangeAt(0).getBoundingClientRect())
  return text.trim() && rect ? { text, rect } : null
}

function watchSelection(): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let selecting = false
  let reported = false
  const report = (selection: GuestSelection | null) => {
    if (!selection && !reported) return
    reported = selection !== null
    ipcRenderer.send(GUEST_SELECTION, selection)
  }
  const settle = () => {
    clearTimeout(timer)
    timer = setTimeout(() => { if (!selecting) report(readSelection()) }, 120)
  }
  document.addEventListener('selectionchange', settle)
  window.addEventListener('pointerdown', () => { selecting = true }, { capture: true })
  for (const type of ['pointerup', 'pointercancel', 'blur'] as const) {
    window.addEventListener(type, () => { selecting = false; settle() }, { capture: true })
  }
  for (const type of ['scroll', 'resize'] as const) {
    // The reported position is stale at once. Show it again when the page rests.
    window.addEventListener(type, () => { report(null); settle() }, { capture: true, passive: true })
  }
  window.addEventListener('pagehide', () => report(null))
}

function elementAt(x: number, y: number): Element | null {
  let element = document.elementFromPoint(x, y)
  while (element?.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y)
    if (!inner || inner === element) break
    element = inner
  }
  // A run of text inside a paragraph is rarely what was meant.
  return element?.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, figure, table, img, video, canvas, button, a, pre') ?? element
}

function showsCredentials(rect: ViewportRect): boolean {
  return Array.from(document.querySelectorAll('input')).some(field => {
    const box = isCredentialField(field) ? toViewport(field.getBoundingClientRect()) : null
    return box !== null && box.x < rect.x + rect.width && rect.x < box.x + box.width
      && box.y < rect.y + rect.height && rect.y < box.y + box.height
  })
}

function locate(rect: ViewportRect): GuestRegion | null {
  const element = elementAt((rect.x + rect.width / 2) * innerWidth, (rect.y + rect.height / 2) * innerHeight)
  const picked = rect.width > 0 && rect.height > 0 ? rect : element && toViewport(element.getBoundingClientRect())
  if (!picked) return null
  const text = element instanceof HTMLImageElement ? element.alt : (element as HTMLElement | null)?.innerText ?? ''
  return {
    rect: picked,
    text: text.trim().slice(0, 200),
    position: { url: location.href, scrollX, scrollY },
    credentials: showsCredentials(picked),
  }
}

if (window.top === window) {
  watchSelection()
  const api: GuestPageApi = { clip: clipPage, locate }
  Object.defineProperty(globalThis, GUEST_API_NAME, { value: api })
}
