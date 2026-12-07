import { expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { Provider, createStore } from 'jotai'
import { FREE_CONVERSATION_WORKSPACE_ID } from '@craft-agent/shared/protocol'
import { workspaceSessionLoadErrorsAtom } from '@/atoms/sessions'
import { FocusProvider } from '@/context/FocusContext'
import { ActivityRail } from '../ActivityRail'
import { ProjectFolderRow } from '../ActivityRailRows'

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
  expect(html).not.toContain('暂无自由对话')
})
