// input: The element an AI-driven interaction is about to reach, inside a web page
// output: Plain facts about the control it would activate, for the shared sensitive-action rules
// pos: DOM half of the user-only action check; runs in the guest preload and, stringified, through CDP

import type { ActionTrigger, ControlDescriptor } from '@craft-agent/shared/browser/sensitive-action'

/**
 * Describe what an interaction with `start` would activate.
 *
 * This function is also stringified and evaluated inside pages through CDP, so
 * it must stay self-contained: no imports, no references to module scope.
 */
export function describeControls(start: Element | null, trigger: ActionTrigger): ControlDescriptor[] {
  const ACTIONABLE = 'button, a, input, select, textarea, summary, label, option, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="option"], [role="switch"], [role="checkbox"], [role="radio"], [contenteditable=""], [contenteditable="true"]'
  const BUTTONS = 'button, [role="button"], input[type="submit"], input[type="button"], input[type="image"]'
  const clean = (value: unknown, limit: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)
  const parentOf = (node: Element): Element | null => {
    if (node.parentElement) return node.parentElement
    const root = node.getRootNode()
    return root instanceof ShadowRoot ? root.host : null
  }
  const closest = (node: Element | null, selector: string): Element | null => {
    for (let current = node; current; current = parentOf(current)) {
      if (current.matches(selector)) return current
    }
    return null
  }
  const visible = (node: Element) => node.getClientRects().length > 0
  const text = (node: Element, limit: number) => clean((node as HTMLElement).innerText ?? node.textContent, limit)
  const isEditable = (node: Element) => {
    if ((node as HTMLElement).isContentEditable) return true
    const tag = node.tagName.toLowerCase()
    if (tag === 'textarea') return true
    return tag === 'input' && !/^(button|submit|image|reset|checkbox|radio|file|range|color)$/.test((node as HTMLInputElement).type)
  }

  const describe = (origin: Element, multiline = false): ControlDescriptor => {
    let control = closest(origin, ACTIONABLE)
    if (!control) {
      // Script-driven sites use plain elements as buttons. Take the outermost
      // element that still shows nothing but this label.
      control = origin
      const label = text(origin, 80)
      for (let next = parentOf(control), depth = 0; next && depth < 3; next = parentOf(next), depth += 1) {
        if (text(next, 80) !== label) break
        control = next
      }
    }
    const tag = control.tagName.toLowerCase()
    const input = tag === 'input' ? control as HTMLInputElement : null
    const type = clean(input?.type ?? (tag === 'button' ? (control as HTMLButtonElement).type : ''), 20).toLowerCase()
    const editable = isEditable(control)
    const form = (control as HTMLButtonElement).form ?? closest(control, 'form') as HTMLFormElement | null
    const link = closest(control, 'a[href]') as HTMLAnchorElement | null
    let linkUrl = ''
    if (link && /^https?:$/.test(link.protocol)) {
      const here = location.href.split('#')[0]
      if (link.href.split('#')[0] !== here) linkUrl = link.href.slice(0, 500)
    }
    const labels = editable ? [] : [
      control.getAttribute('aria-label'),
      text(control, 80),
      input && /^(button|submit|reset)$/.test(type) ? input.value : '',
      control.getAttribute('title'),
      input?.alt,
      control.querySelector('img[alt]')?.getAttribute('alt'),
    ].map(value => clean(value, 80)).filter((value, index, all) => value && all.indexOf(value) === index)

    const scope: ParentNode = form ?? document
    const credentialForm = Boolean(form) && Array.from(scope.querySelectorAll('input')).some(field =>
      visible(field) && (field.type === 'password'
        || /one-time-code|cc-(number|csc|exp)/i.test(field.autocomplete)
        || /otp|passcode|verif|sms|captcha|验证码|校验码/i.test([field.name, field.id, field.placeholder, field.getAttribute('aria-label')].join(' '))))
    const searchField = (node: Element | null) => Boolean(node && (
      (node as HTMLInputElement).type === 'search'
      || /^(search|q|query|keyword|keywords|wd|kw)$/i.test((node as HTMLInputElement).name ?? '')
      || /searchbox/i.test(node.getAttribute('role') ?? '')
      || /搜索|search/i.test([node.getAttribute('placeholder'), node.getAttribute('aria-label')].join(' '))))
    const fields = form ? Array.from(form.querySelectorAll('input, textarea')).filter(field => isEditable(field) && visible(field)) : []
    const search = Boolean(closest(control, '[role="search"], search'))
      || searchField(editable ? control : null)
      || (fields.length > 0 && fields.every(searchField))

    let context = ''
    const dialog = closest(control, 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]')
    if (dialog) context = text(dialog, 300)
    if (trigger === 'drag') {
      for (let node: Element | null = control, depth = 0; node && depth < 5; node = parentOf(node), depth += 1) {
        const around = text(node, 81)
        if (around.length > 80) break
        if (around) context = around
      }
    }
    return {
      tag, type, labels, linkUrl, search, credentialForm, context, multiline,
      role: clean(control.getAttribute('role'), 30).toLowerCase(),
      pageUrl: location.href.slice(0, 500),
      submits: Boolean(form) && ((tag === 'button' && type === 'submit') || type === 'submit' || type === 'image'),
    }
  }

  if (!start) return []
  if (trigger === 'click' || trigger === 'drag') {
    if (start.tagName.toLowerCase() === 'form') {
      const button = start.querySelector('button:not([type="button"]):not([type="reset"]), input[type="submit"], input[type="image"]')
      return [button ? describe(button) : { ...describe(start), submits: true }]
    }
    return [describe(start)]
  }

  // A key press acts on the focused control; inside a field it acts on the
  // button that would submit that field.
  if (!isEditable(start)) return start === document.body ? [] : [describe(start)]
  const own = describe(start)
  if (own.search) return []
  const multiline = start.tagName.toLowerCase() !== 'input'
  const form = (start as HTMLInputElement).form ?? null
  if (!multiline && form) {
    const button = form.querySelector('button:not([type="button"]):not([type="reset"]), input[type="submit"], input[type="image"]')
    if (button) return [describe(button)]
  }
  for (let node = parentOf(start), depth = 0; node && depth < 6; node = parentOf(node), depth += 1) {
    const buttons = Array.from(node.querySelectorAll(BUTTONS)).filter(visible)
    if (buttons.length > 0) return buttons.slice(0, 12).map(button => describe(button, multiline))
  }
  return own.credentialForm ? [{ ...own, submits: true }] : []
}

/** Same rule as `credentialForm` above, which has to stay self-contained. */
export function isCredentialField(field: HTMLInputElement): boolean {
  return field.type === 'password'
    || /password|one-time-code|cc-(number|csc|exp)/i.test(field.autocomplete)
    || /otp|passcode|verif|sms|captcha|验证码|校验码/i.test(
      [field.name, field.id, field.placeholder, field.getAttribute('aria-label')].join(' '))
}
