// input: Synthetic rail DOM tree and keyboard events
// output: Proof that arrow keys rove across rail rows and within one row's controls
// pos: Covers the keyboard path to rail buttons that only appear on hover or focus

import { describe, expect, it } from 'bun:test'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { handleRailArrowKey } from '../activity-rail-arrow-keys'

class FakeElement {
  parent: FakeElement | null = null
  children: FakeElement[] = []
  attrs: Record<string, string> = {}
  disabled = false
  focused = false
  label = ''
  tag = 'div'

  append(child: FakeElement): FakeElement {
    child.parent = this
    this.children.push(child)
    return child
  }

  contains(node: FakeElement): boolean {
    for (let current: FakeElement | null = node; current; current = current.parent) {
      if (current === this) return true
    }
    return false
  }

  closest(selector: string): FakeElement | null {
    const matches = (element: FakeElement) => selector.split(',').some(part => {
      const trimmed = part.trim()
      if (trimmed === 'input' || trimmed === 'textarea') return element.tag === trimmed
      return trimmed === '[role="separator"]'
        ? element.attrs.role === 'separator'
        : element.attrs['data-rail-row'] !== undefined && trimmed === '[data-rail-row]'
    })
    for (let current: FakeElement | null = this; current; current = current.parent) {
      if (matches(current)) return current
    }
    return null
  }

  hasAttribute(name: string): boolean {
    return this.attrs[name] !== undefined
  }

  focus(): void {
    this.focused = true
  }

  querySelectorAll(selector: string): FakeElement[] {
    if (selector !== 'button:not(:disabled)') throw new Error(`Unexpected selector: ${selector}`)
    const result: FakeElement[] = []
    const walk = (element: FakeElement) => {
      for (const child of element.children) {
        if (child.tag === 'button' && !child.disabled) result.push(child)
        walk(child)
      }
    }
    walk(this)
    return result
  }
}

function row(...buttons: FakeElement[]): FakeElement {
  const element = new FakeElement()
  element.attrs['data-rail-row'] = ''
  for (const button of buttons) element.append(button)
  return element
}

function button(label: string, primary = false): FakeElement {
  const element = new FakeElement()
  element.tag = 'button'
  element.attrs = primary ? { 'data-rail-primary': '' } : {}
  element.label = label
  return element
}

function keyEvent(rail: FakeElement, target: FakeElement, key: string, init: Partial<ReactKeyboardEvent<HTMLElement>> = {}) {
  let prevented = false
  const event = {
    key,
    defaultPrevented: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    currentTarget: rail,
    target,
    preventDefault: () => { prevented = true },
    ...init,
  }
  handleRailArrowKey(event as unknown as ReactKeyboardEvent<HTMLElement>)
  return { prevented: () => prevented || event.defaultPrevented }
}

function railWithRows() {
  const rail = new FakeElement()
  const firstPrimary = button('first-primary', true)
  const firstAction = button('first-action')
  const firstRow = row(firstPrimary, firstAction)
  const secondPrimary = button('second-primary', true)
  const secondAction = button('second-action')
  const secondRow = row(secondPrimary, secondAction)
  rail.append(firstRow).append(secondRow)
  return { rail, firstRow, firstPrimary, firstAction, secondRow, secondPrimary, secondAction }
}

describe('handleRailArrowKey', () => {
  it('moves between rows and lands on the primary control, even when an action was focused', () => {
    const { rail, firstAction, secondPrimary } = railWithRows()
    const event = keyEvent(rail, firstAction, 'ArrowDown')
    expect(event.prevented()).toBe(true)
    expect(secondPrimary.focused).toBe(true)
  })

  it('moves within a row between the primary and its actions', () => {
    const { rail, firstPrimary, firstAction } = railWithRows()
    const down = keyEvent(rail, firstPrimary, 'ArrowRight')
    expect(down.prevented()).toBe(true)
    expect(firstAction.focused).toBe(true)

    const back = keyEvent(rail, firstAction, 'ArrowLeft')
    expect(back.prevented()).toBe(true)
    expect(firstPrimary.focused).toBe(true)
  })

  it('enters the first row when moving down from the rail itself', () => {
    const { rail, firstPrimary } = railWithRows()
    const event = keyEvent(rail, rail, 'ArrowDown')
    expect(event.prevented()).toBe(true)
    expect(firstPrimary.focused).toBe(true)
  })

  it('leaves the rail at the edges without swallowing the key', () => {
    const { rail, secondPrimary } = railWithRows()
    const event = keyEvent(rail, secondPrimary, 'ArrowDown')
    expect(event.prevented()).toBe(false)
  })

  it('ignores modified keys, events outside the rail, and text or separator controls', () => {
    const { rail, firstPrimary, firstAction } = railWithRows()
    const outside = button('outside')
    expect(keyEvent(rail, firstPrimary, 'ArrowDown', { metaKey: true }).prevented()).toBe(false)
    expect(keyEvent(rail, outside, 'ArrowDown').prevented()).toBe(false)

    const firstRow = rail.children[0]!
    const input = new FakeElement()
    input.tag = 'input'
    firstRow.append(input)
    expect(keyEvent(rail, input, 'ArrowDown').prevented()).toBe(false)

    const separator = new FakeElement()
    separator.attrs.role = 'separator'
    firstRow.append(separator)
    expect(keyEvent(rail, separator, 'ArrowDown').prevented()).toBe(false)
    expect(firstAction.focused).toBe(false)
  })
})
