import { expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { Provider, createStore } from 'jotai'
import { FREE_CONVERSATION_WORKSPACE_ID } from '@craft-agent/shared/protocol'
import { windowWorkspacesAtom, workspaceSessionLoadErrorsAtom } from '@/atoms/sessions'
import { FocusProvider } from '@/context/FocusContext'
import { ActivityRail, activityProjectSessionMetasAtom, getRailDeleteLabel } from '../ActivityRail'
import { ProjectFolderRow, RecentConversationRow } from '../ActivityRailRows'

function renderWithI18n(node: React.ReactNode) {
  const i18n = createInstance()
  void i18n.init({ lng: 'test', resources: { test: { translation: {} } }, initAsync: false })
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}>{node}</I18nextProvider>)
}

it('renders a retryable list error instead of an empty session list for expanded and collapsed projects', () => {
  const props = {
    workspace: { id: 'a', slug: 'a', name: 'A', rootPath: '/tmp/a', createdAt: 0 },
    active: false, hasUnread: false, disabled: false, expandable: true, expanded: true,
    sessions: [], onRetrySessions() {},
  }
  const failed = renderWithI18n(<ProjectFolderRow {...props} sessionsFailed />)
  expect(failed).toContain('role="alert"')
  expect(failed).toContain('sessions.load.failed')
  expect(failed).toContain('common.retry')
  const collapsedFailed = renderWithI18n(<ProjectFolderRow {...props} expanded={false} sessionsFailed />)
  expect(collapsedFailed).toContain('aria-label="sessions.load.failed"')
  const retrying = renderWithI18n(<ProjectFolderRow {...props} sessionsFailed loadingSessions />)
  expect(retrying).toContain('disabled=""')
  const empty = renderWithI18n(<ProjectFolderRow {...props} />)
  expect(empty).not.toContain('role="alert"')
})

it('renders a retryable alert instead of empty text when free conversation loading fails in the sidebar', () => {
  const store = createStore()
  store.set(workspaceSessionLoadErrorsAtom, {
    [FREE_CONVERSATION_WORKSPACE_ID]: 'Machine identity unavailable',
  })

  const html = renderWithI18n(
    <Provider store={store}>
      <FocusProvider>
        <ActivityRail activeItem="recent" onSelectSession={() => {}} />
      </FocusProvider>
    </Provider>,
  )

  expect(html).toContain('role="alert"')
  expect(html).toContain('sessions.load.failed')
  expect(html).toContain('common.retry')
  expect(html).not.toContain('rail.emptyFree')
})

const project = { id: 'b', slug: 'b', name: '乙', rootPath: '/tmp/b', createdAt: 0 }
const pinned = { id: 'same', workspaceId: 'b', name: '另一项目书稿', isPinned: true }

it('identifies the pinned project and offers a jump only when all conversations are pinned', () => {
  const props = {
    workspace: project, active: false, hasUnread: false, disabled: false,
    expandable: true, expanded: true, onShowPinned() {},
  }
  const html = renderWithI18n(<ProjectFolderRow {...props} sessions={[pinned]} />)
  expect(html).toContain('sessions.pinnedCount')
  expect(html).not.toContain('rail.empty')
  expect(html).not.toContain(pinned.name)
  const mixed = renderWithI18n(<ProjectFolderRow {...props} sessions={[pinned, { ...pinned, id: 'other', isPinned: false, name: '普通' }]} />)
  expect(mixed).toContain('普通')
  expect(mixed).not.toContain(pinned.name)
  expect(mixed).not.toContain('sessions.pinnedCount')
  expect(renderWithI18n(<ProjectFolderRow {...props} sessions={[]} />)).toContain('rail.empty')
  const row = renderWithI18n(<RecentConversationRow meta={pinned} workspaceName={project.name}
    active={false} disabled={false} onSelect={() => {}} onRename={() => {}} />)
  expect(row).toContain('另一项目书稿 · 乙')
})

it('matches both workspace and conversation before displaying a cross-project deletion label', () => {
  const store = createStore()
  store.set(windowWorkspacesAtom, [project])
  store.set(activityProjectSessionMetasAtom, {
    b: [{ ...pinned, workspaceId: 'a', name: '错项目' }, { ...pinned, id: 'other', name: '错会话' }, pinned],
  })
  expect(getRailDeleteLabel(store, project.id, pinned.id)).toBe('另一项目书稿 · 乙')
  expect(getRailDeleteLabel(store, project.id, 'missing')).toBe('Untitled · 乙')
})
