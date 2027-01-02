// input: Unmodified arrow keydowns bubbling to the activity rail
// output: Roving focus across rail rows (up/down) and the controls inside one row (left/right)
// pos: Keyboard path to rail controls; Tab is reserved for switching focus zones (see FocusContext)

import type { KeyboardEvent } from 'react'

/** Group controls that share one visual row with `data-rail-row`; mark its main control with `data-rail-primary`. */
export function handleRailArrowKey(event: KeyboardEvent<HTMLElement>): void {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const vertical = event.key === 'ArrowDown' || event.key === 'ArrowUp'
  if (!vertical && event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return

  const rail = event.currentTarget
  const target = event.target as HTMLElement
  // Menus and dialogs opened from the rail bubble through React portals but live outside its DOM.
  if (!rail.contains(target) || target.closest('input, textarea, [role="separator"]')) return

  const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1
  const rowOf = (element: Element) => element.closest('[data-rail-row]') ?? element
  const controls = Array.from(rail.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
  const currentRow = rowOf(target)

  let next: HTMLElement | undefined
  if (vertical) {
    // The rail itself (index -1) enters at the first row.
    const rows = [...new Set(controls.map(rowOf))]
    const nextRow = rows[rows.indexOf(currentRow) + step]
    const candidates = controls.filter(control => rowOf(control) === nextRow)
    next = candidates.find(control => control.hasAttribute('data-rail-primary')) ?? candidates[0]
  } else {
    const siblings = controls.filter(control => rowOf(control) === currentRow)
    next = siblings[siblings.indexOf(target as HTMLButtonElement) + step]
  }
  if (!next) return
  event.preventDefault()
  next.focus()
}
