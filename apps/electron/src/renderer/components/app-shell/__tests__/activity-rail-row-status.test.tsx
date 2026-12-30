// input: Session and project rows in every status, folder expanded or collapsed
// output: Proof of which status shows at rest, which one gives way to the row actions, and where unread is reported
// pos: Blocks regressions of the #728 rail status rules; computed geometry is covered by e2e/core/activity-rail-states.ts

import { describe, expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { setupI18n } from '@craft-agent/shared/i18n/setupI18n'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { Provider, createStore } from 'jotai'
import type { SessionMeta } from '@/atoms/sessions'
import { ProjectFolderRow, RecentConversationRow } from '../ActivityRailRows'

// The row menus ask the preload bridge which actions this host offers.
;(globalThis as unknown as { window: Record<string, unknown> }).window ??= {}
;(globalThis as unknown as { window: Record<string, unknown> }).window.electronAPI ??= {}

const i18n = setupI18n([initReactI18next]).cloneInstance({ lng: 'zh-Hans' })
const render = (row: React.ReactNode) =>
  renderToStaticMarkup(<I18nextProvider i18n={i18n}><Provider store={createStore()}>{row}</Provider></I18nextProvider>)

const session = (id: string, extra: Partial<SessionMeta> = {}) =>
  ({ id, workspaceId: 'project', name: id, createdAt: 1, lastMessageAt: Date.now(), messageCount: 1, ...extra }) as SessionMeta
const sessionActions = { onRename: () => {}, onArchive: () => {}, onDelete: () => {}, onPin: async () => true, onUnpin: async () => true }

const sessionRow = (extra: Partial<SessionMeta> = {}) => render(
  <RecentConversationRow meta={session('chat', extra)} active={false} disabled={false} onSelect={() => {}} onRename={() => {}} sessionActions={sessionActions} />,
)
const projectRow = (props: Partial<React.ComponentProps<typeof ProjectFolderRow>> = {}) => render(
  <ProjectFolderRow
    workspace={{ id: 'project', name: '项目', slug: 'project', rootPath: '/project', createdAt: 1 }}
    active={false}
    hasUnread={false}
    disabled={false}
    expandable
    sessions={[]}
    sessionActions={sessionActions}
    onOpenProject={() => {}}
    onToggleExpanded={() => {}}
    onSelectSession={() => {}}
    onRename={() => {}}
    onCreateConversation={() => {}}
    {...props}
  />,
)
/** The folder's own row, without the conversations listed under it. */
const folderOnly = (html: string) => html.split('data-testid="activity-project-conversations"')[0]!
const statuses = (html: string) => Array.from(html.matchAll(/data-rail-status="([^"]+)"/g), match => match[1])
const slotClass = (html: string) => html.match(/data-rail-status="[^"]+" class="([^"]*)"/)?.[1] ?? ''
const actionsClass = (html: string) => html.match(/data-rail-actions="true" class="([^"]*)"/)?.[1]

const REVEALED_BY = ['group-hover/rail-row:', 'group-has-[:focus-visible]/rail-row:', 'group-has-[[data-state=open]]/rail-row:']

describe('rail rows while their actions are shown', () => {
  for (const [name, unread, idle] of [
    ['session', () => sessionRow({ hasUnread: true }), () => sessionRow()],
    ['project', () => projectRow({ hasUnread: true }), () => projectRow()],
  ] as const) {
    it(`hides the unread dot on a ${name} row and keeps the actions where an idle row has them`, () => {
      expect(statuses(unread())).toEqual(['unread'])
      expect(statuses(idle())).toEqual([])
      for (const variant of REVEALED_BY) expect(slotClass(unread())).toContain(`${variant}opacity-0`)
      expect(actionsClass(unread())).toContain('right-1')
      expect(actionsClass(unread())).toBe(actionsClass(idle()))
    })
  }

  for (const [name, status, html] of [
    ['running session', 'running', () => sessionRow({ isProcessing: true, hasUnread: true })],
    ['waiting session', 'waiting-input', () => sessionRow({ lastMessageRole: 'plan', hasUnread: true })],
    ['failed session', 'error', () => sessionRow({ lastMessageRole: 'error', hasUnread: true })],
    ['running project', 'running', () => projectRow({ hasActiveSession: true, hasUnread: true })],
    ['failed project', 'error', () => projectRow({ sessionsFailed: true, hasUnread: true })],
  ] as const) {
    it(`moves the mark of a ${name} beside the actions instead of hiding it`, () => {
      expect(statuses(html())).toEqual([status])
      expect(slotClass(html())).not.toContain('opacity-0')
      for (const variant of REVEALED_BY) expect(slotClass(html())).toContain(`${variant}translate-x-(--rail-status-shift)`)
      expect(actionsClass(html())).toBe(actionsClass(sessionRow()))
    })
  }

  it('shows no permanent timestamp', () => {
    expect(sessionRow()).not.toMatch(/>[^<]*(刚刚|分钟|小时|天前)[^<]*</)
  })
})

describe('project folder status', () => {
  const sessions = [session('read'), session('new', { hasUnread: true })]

  it('sums up unread conversations only while collapsed', () => {
    expect(statuses(projectRow({ sessions, hasUnread: true, expanded: false }))).toEqual(['unread'])
    const expanded = projectRow({ sessions, hasUnread: true, expanded: true })
    expect(statuses(folderOnly(expanded))).toEqual([])
    expect(statuses(expanded)).toEqual(['unread'])
    expect(expanded.indexOf('data-rail-status="unread"')).toBeGreaterThan(expanded.indexOf('data-session-id="new"'))
  })

  it('does not repeat a running conversation that is already listed below', () => {
    const running = [session('run', { isProcessing: true })]
    expect(statuses(folderOnly(projectRow({ sessions: running, hasActiveSession: true, expanded: false })))).toEqual(['running'])
    expect(statuses(folderOnly(projectRow({ sessions: running, hasActiveSession: true, expanded: true })))).toEqual([])
  })

  it('still reports a running conversation that the expanded list leaves out', () => {
    const hidden = [...Array.from({ length: 5 }, (_, i) => session(`s${i}`)), session('run', { isProcessing: true })]
    expect(statuses(folderOnly(projectRow({ sessions: hidden, hasActiveSession: true, expanded: true })))).toEqual(['running'])
    const pinned = [session('run', { isProcessing: true, isPinned: true }), session('other')]
    expect(statuses(folderOnly(projectRow({ sessions: pinned, hasActiveSession: true, expanded: true })))).toEqual(['running'])
  })
})
