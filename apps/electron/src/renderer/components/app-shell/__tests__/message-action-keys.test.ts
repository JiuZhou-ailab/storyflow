// input: Synthetic chat zone tree and keyboard events
// output: Proof that message actions are reachable without a pointer and never steal the caret
// pos: Covers the keyboard path to message buttons that only appear on hover or focus

import { describe, expect, it } from 'bun:test'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { handleMessageActionKey } from '../message-action-keys'

class FakeElement {
  parent: FakeElement | null = null
  children: FakeElement[] = []
  focused = false

  constructor(readonly kind: 'zone' | 'row' | 'button' | 'composer', readonly textContent = '', readonly disabled = false) {}

  append(...children: FakeElement[]): this {
    for (const child of children) {
      child.parent = this
      this.children.push(child)
    }
    return this
  }

  matches(selector: string): boolean {
    if (selector === '[data-message-actions]') return this.kind === 'row'
    if (selector === 'button:not(:disabled)') return this.kind === 'button' && !this.disabled
    throw new Error(`Unexpected selector: ${selector}`)
  }

  contains(node: FakeElement): boolean {
    for (let current: FakeElement | null = node; current; current = current.parent) if (current === this) return true
    return false
  }

  closest(selector: string): FakeElement | null {
    for (let current: FakeElement | null = this; current; current = current.parent) if (current.matches(selector)) return current
    return null
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)])
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  getAttribute(name: string): string | null {
    return name === 'role' && this.kind === 'composer' ? 'textbox' : null
  }

  focus(): void {
    this.focused = true
  }
}

function chat(draft = '') {
  const userCopy = new FakeElement('button')
  const replyCopy = new FakeElement('button')
  const replyDisabled = new FakeElement('button', '', true)
  const replyBranch = new FakeElement('button')
  const composer = new FakeElement('composer', draft)
  const zone = new FakeElement('zone').append(
    new FakeElement('row').append(userCopy),
    new FakeElement('row'), // a streaming reply has a row without any control yet
    new FakeElement('row').append(replyCopy, replyDisabled, replyBranch),
    composer,
  )
  return { zone, userCopy, replyCopy, replyBranch, composer }
}

function press(zone: FakeElement, target: FakeElement, key: string, init: Record<string, unknown> = {}) {
  const result = { prevented: false, composerFocused: false }
  handleMessageActionKey({
    key,
    defaultPrevented: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    nativeEvent: { isComposing: false },
    currentTarget: zone,
    target,
    preventDefault: () => { result.prevented = true },
    ...init,
  } as unknown as ReactKeyboardEvent<HTMLElement>, () => { result.composerFocused = true })
  return result
}

describe('handleMessageActionKey', () => {
  it('enters the newest message from an empty composer', () => {
    const { zone, composer, replyCopy } = chat()
    expect(press(zone, composer, 'ArrowUp').prevented).toBe(true)
    expect(replyCopy.focused).toBe(true)
  })

  it('leaves the arrows to the caret and the menus while a draft exists', () => {
    const { zone, composer, replyCopy } = chat('草稿')
    expect(press(zone, composer, 'ArrowUp').prevented).toBe(false)
    expect(replyCopy.focused).toBe(false)
  })

  it('moves between messages, skipping rows that have no control', () => {
    const { zone, userCopy, replyBranch } = chat()
    expect(press(zone, replyBranch, 'ArrowUp').prevented).toBe(true)
    expect(userCopy.focused).toBe(true)
  })

  it('moves within one message, skipping disabled controls', () => {
    const { zone, replyCopy, replyBranch } = chat()
    press(zone, replyCopy, 'ArrowRight')
    expect(replyBranch.focused).toBe(true)
    press(zone, replyBranch, 'ArrowLeft')
    expect(replyCopy.focused).toBe(true)
  })

  it('returns to the composer on Escape or when moving past the newest message', () => {
    for (const key of ['Escape', 'ArrowDown']) {
      const { zone, replyCopy } = chat()
      expect(press(zone, replyCopy, key)).toEqual({ prevented: true, composerFocused: true })
    }
  })

  it('does not swallow the key at the other edges', () => {
    const { zone, userCopy, replyBranch } = chat()
    expect(press(zone, userCopy, 'ArrowUp').prevented).toBe(false)
    expect(press(zone, replyBranch, 'ArrowRight').prevented).toBe(false)
  })

  it('ignores handled keys, modifiers, IME composition and menus portalled out of the zone', () => {
    const { zone, composer, replyCopy } = chat()
    for (const init of [{ defaultPrevented: true }, { shiftKey: true }, { metaKey: true }, { nativeEvent: { isComposing: true } }]) {
      expect(press(zone, composer, 'ArrowUp', init).prevented).toBe(false)
    }
    expect(press(zone, new FakeElement('button'), 'Escape')).toEqual({ prevented: false, composerFocused: false })
    expect(replyCopy.focused).toBe(false)
  })
})
