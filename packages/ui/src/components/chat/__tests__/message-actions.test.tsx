// input: Rendered user messages, replies and plans
// output: Proof that actions are present but collapsed, and that accepting a plan never collapses
// pos: Guards the hover-only contract shared by every transcript message

import * as React from 'react'
import { beforeAll, expect, mock, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'

// Vite-owned worker URL is not available in the Bun SSR environment.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

let TurnCard: typeof import('../TurnCard').TurnCard
let UserMessageBubble: typeof import('../UserMessageBubble').UserMessageBubble
beforeAll(async () => {
  TurnCard = (await import('../TurnCard')).TurnCard
  UserMessageBubble = (await import('../UserMessageBubble')).UserMessageBubble
})

/** Splits the action row into its collapsing part and whatever follows it. */
function actionRow(html: string) {
  const row = html.slice(html.indexOf('data-message-actions'))
  const start = row.indexOf('<div')
  let depth = 0
  for (const tag of row.slice(start).matchAll(/<(\/?)div\b[^>]*>/g)) {
    depth += tag[1] ? -1 : 1
    if (depth === 0) {
      const end = start + tag.index + tag[0].length
      return { collapsed: row.slice(start, end), pinned: row.slice(end) }
    }
  }
  throw new Error('Unbalanced action row')
}

// i18n is not initialised here, so the label may render as its key.
const ACCEPT = /plan\.acceptPlan|Accept Plan/

const plan = (props: Partial<React.ComponentProps<typeof import('../TurnCard').TurnCard>> = {}) => renderToStaticMarkup(
  <TurnCard turnId="plan" activities={[]} isStreaming={false} isComplete isLastResponse
    response={{ text: '第一步', isStreaming: false, isPlan: true, messageId: 'plan' }}
    onAcceptPlan={() => {}} onAcceptPlanWithCompact={() => {}} {...props} />)

test('collapses user message and reply actions without removing them', () => {
  const user = renderToStaticMarkup(<UserMessageBubble content="写第三章" />)
  const reply = renderToStaticMarkup(<TurnCard turnId="turn" activities={[]} isStreaming={false} isComplete
    response={{ text: '好的', isStreaming: false, messageId: 'reply' }} />)
  for (const html of [user, reply]) {
    expect(html).toContain('group/message')
    const { collapsed } = actionRow(html)
    expect(collapsed).toContain('opacity-0')
    expect(collapsed).toContain('group-hover/message:opacity-100')
    expect(collapsed).toContain('group-has-[:focus-visible]/message:opacity-100')
    // Hidden buttons must not take clicks, and must take them again whenever they show.
    expect(collapsed).toContain('pointer-events-none')
    for (const [, reveal] of collapsed.matchAll(/(\S+):opacity-100/g)) expect(collapsed).toContain(`${reveal}:pointer-events-auto`)
    expect(collapsed).toContain('<button')
  }
})

test('keeps the accept control outside the collapsing part of a plan', () => {
  const { collapsed, pinned } = actionRow(plan())
  expect(collapsed).toContain('<button')
  expect(collapsed).not.toMatch(ACCEPT)
  expect(pinned).toMatch(ACCEPT)
})

test('offers no accept control once a newer response exists', () => {
  expect(actionRow(plan({ isLastResponse: false })).pinned).not.toMatch(ACCEPT)
})
