// input: Unmodified arrow and Escape keydowns bubbling to the chat zone
// output: Focus moved between the empty composer and the action rows of transcript messages
// pos: Keyboard path to message actions that only appear on hover; Tab is reserved for switching focus zones

import type { KeyboardEvent } from 'react'

const ROW = '[data-message-actions]'
const CONTROL = 'button:not(:disabled)'

/** Up/Down moves between messages, Left/Right within one row; Escape or moving past the last row returns to the composer. */
export function handleMessageActionKey(event: KeyboardEvent<HTMLElement>, focusComposer: () => void): void {
  if (event.defaultPrevented || event.nativeEvent.isComposing) return
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return

  const zone = event.currentTarget
  const target = event.target as HTMLElement
  // Menus opened from a row bubble here through React portals but live outside the zone.
  if (!zone.contains(target)) return

  const rows = () => Array.from(zone.querySelectorAll<HTMLElement>(ROW)).filter(row => row.querySelector(CONTROL))
  const currentRow = target.closest<HTMLElement>(ROW)
  let next: HTMLElement | null | undefined

  if (!currentRow) {
    // In a non-empty composer the arrows belong to the caret and to the mention, slash and label menus.
    if (event.key !== 'ArrowUp' || target.getAttribute('role') !== 'textbox' || target.textContent) return
    next = rows().at(-1)?.querySelector<HTMLElement>(CONTROL)
  } else if (event.key === 'Escape') {
    event.preventDefault()
    focusComposer()
    return
  } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    const all = rows()
    const index = all.indexOf(currentRow) + (event.key === 'ArrowUp' ? -1 : 1)
    if (index === all.length) {
      event.preventDefault()
      focusComposer()
      return
    }
    next = all[index]?.querySelector<HTMLElement>(CONTROL)
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    const controls = Array.from(currentRow.querySelectorAll<HTMLElement>(CONTROL))
    next = controls[controls.indexOf(target) + (event.key === 'ArrowLeft' ? -1 : 1)]
  }

  if (!next) return
  event.preventDefault()
  next.focus()
}
