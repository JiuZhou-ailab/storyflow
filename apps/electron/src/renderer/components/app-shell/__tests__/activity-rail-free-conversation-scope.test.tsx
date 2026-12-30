// input: Mixed-workspace metadata plus current-runtime, retained-project, and active navigation state
// output: Behavioral proof that rail data stays scoped and its selected target remains exclusive
// pos: Enforces the ADR 0006 ownership and navigation-selection boundaries at the global rail

import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup as render } from 'react-dom/server'
import { setupI18n } from '@craft-agent/shared/i18n/setupI18n'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { Provider, createStore } from 'jotai'
import { FREE_CONVERSATION_WORKSPACE_ID } from '@craft-agent/shared/protocol'
import { sessionMetadataReadyAtom, sessionMetaMapAtom, type SessionMeta } from '@/atoms/sessions'
import { FocusProvider } from '@/context/FocusContext'

const i18n = setupI18n([initReactI18next])
const chinese = i18n.cloneInstance({ lng: 'zh-Hans' })
const renderToStaticMarkup = (children: React.ReactNode) =>
  render(<I18nextProvider i18n={chinese}>{children}</I18nextProvider>)

const appSource = readFileSync(new URL('../../../App.tsx', import.meta.url), 'utf8')
const appShellSource = readFileSync(new URL('../AppShell.tsx', import.meta.url), 'utf8')
const appShellContextSource = readFileSync(new URL('../../../context/AppShellContext.tsx', import.meta.url), 'utf8')
const activityRailSource = readFileSync(new URL('../ActivityRail.tsx', import.meta.url), 'utf8')

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

const PROJECT_WORKSPACE_ID = 'workspace-jiuzhou'

function meta(id: string, workspaceId: string, name: string): SessionMeta {
  return {
    id,
    workspaceId,
    name,
    createdAt: 1,
    lastMessageAt: 1,
  } as SessionMeta
}

/**
 * The rail reads sessions from two independent paths:
 *   1. the RPC list, which used to be a cross-workspace `getAllSessions`
 *   2. the local atom overlay, which is scoped to the *running* workspace
 * Static rendering does not run effects, so these tests cover path 2 — the one
 * that leaks even after the server is fixed, because an open project fills that
 * atom with its own sessions. Path 1 is covered by the scoped-channel contract
 * in packages/server-core/src/handlers/rpc/sessions.get-handler.test.ts.
 */
function installElectronApi() {
  ;(globalThis as unknown as { window: Record<string, unknown> }).window ??= {}
  ;(globalThis as unknown as { window: Record<string, unknown> }).window.electronAPI = {
    listSessionsByWorkspace: async (workspaceId: string) => [
      meta('free-1', FREE_CONVERSATION_WORKSPACE_ID, '自由对话记录'),
      meta('project-1', PROJECT_WORKSPACE_ID, '九州项目对话'),
    ].filter(session => session.workspaceId === workspaceId),
    getUnreadSummary: async () => ({
      totalUnreadSessions: 0,
      byWorkspace: {},
      hasUnreadByWorkspace: {},
    }),
    onUnreadSummaryChanged: () => () => {},
    onSessionEvent: () => () => {},
  }
}

let ActivityRail: typeof import('../ActivityRail').ActivityRail
let resolveActivityWorkspaceSessionMetas: typeof import('../ActivityRail').resolveActivityWorkspaceSessionMetas

beforeAll(async () => {
  const activityRailModule = await import('../ActivityRail')
  ActivityRail = activityRailModule.ActivityRail
  resolveActivityWorkspaceSessionMetas = activityRailModule.resolveActivityWorkspaceSessionMetas
})

describe('ActivityRail free-conversation scope', () => {
  it('exposes filtering and archived chats in English without requiring a compact window', () => {
    installElectronApi()
    const html = render(
      <I18nextProvider i18n={i18n.cloneInstance({ lng: 'en' })}>
        <Provider store={createStore()}>
          <FocusProvider>
            <ActivityRail activeItem="recent" onBrowseSessions={() => {}} openSessionList="archived" />
          </FocusProvider>
        </Provider>
      </I18nextProvider>,
    )
    for (const name of ['New task', 'Skills', 'Sources', 'Scheduled', 'Projects', 'Free chats', 'Filter Chats', 'Archived chats']) {
      expect(html).toContain(name)
    }
    expect(html).not.toMatch(/[一-龥]/)
  })

  it('waits for deletion before clearing the still-selected session', () => {
    const handler = appShellSource.slice(appShellSource.indexOf('const handleDeleteSession'), appShellSource.indexOf('const activityRailSessionActions'))
    expect(handler).toContain('const deleted = await onDeleteSession(')
    expect(handler.indexOf('setSession(')).toBeGreaterThan(handler.indexOf('if (deleted &&'))
    expect(handler).toContain('current.selected === sessionId ? createInitialState() : current')
  })

  it('keeps top-level navigation exclusive from stale conversation selection', () => {
    installElectronApi()
    const store = createStore()
    store.set(sessionMetaMapAtom, new Map([
      ['free-1', meta('free-1', FREE_CONVERSATION_WORKSPACE_ID, '自由对话记录')],
    ]))
    store.set(sessionMetadataReadyAtom, true)

    const html = renderToStaticMarkup(
      <Provider store={store}>
        <FocusProvider>
          <ActivityRail
            activeItem="skills"
            workspaces={[{
              id: PROJECT_WORKSPACE_ID,
              name: '九州',
              slug: 'jiuzhou',
              rootPath: '/tmp/jiuzhou',
              createdAt: 0,
            }]}
            runtimeWorkspaceId={FREE_CONVERSATION_WORKSPACE_ID}
            activeWorkspaceId={PROJECT_WORKSPACE_ID}
            activeSessionId="free-1"
            onSelectSession={() => {}}
            onOpenSkills={() => {}}
          />
        </FocusProvider>
      </Provider>
    )

    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).toContain('aria-current="page" data-tutorial="activity-skills"')
  })

  it('adds a new conversation to history only after its first user message', () => {
    installElectronApi()
    const store = createStore()
    store.set(sessionMetaMapAtom, new Map([
      ['draft', {
        ...meta('draft', FREE_CONVERSATION_WORKSPACE_ID, ''),
        name: undefined,
        messageCount: 0,
      }],
      ['sent', {
        ...meta('sent', FREE_CONVERSATION_WORKSPACE_ID, '已发送对话'),
        messageCount: 1,
      }],
    ]))
    store.set(sessionMetadataReadyAtom, true)

    const html = renderToStaticMarkup(
      <Provider store={store}>
        <FocusProvider>
          <ActivityRail
            activeItem="recent"
            runtimeWorkspaceId={FREE_CONVERSATION_WORKSPACE_ID}
            onSelectSession={() => {}}
          />
        </FocusProvider>
      </Provider>
    )

    expect(html).not.toContain('data-session-id="draft"')
    expect(html).toContain('data-session-id="sent"')
    expect(html).toContain('自由<span class="ml-1 font-normal">(1)</span>')
  })

  it('projects active remote metadata under its catalog owner before session actions', () => {
    const remote = meta('remote-session', 'server-workspace', 'Remote')
    expect(resolveActivityWorkspaceSessionMetas(PROJECT_WORKSPACE_ID, PROJECT_WORKSPACE_ID, [], [remote], true, 'server-workspace'))
      .toEqual([{ ...remote, workspaceId: PROJECT_WORKSPACE_ID }])
  })

  it('applies persisted order to pinned project rows', () => {
    installElectronApi()
    const previousStorage = globalThis.localStorage
    globalThis.localStorage = { getItem: (key: string) => key === `craft-activity-session-order:${PROJECT_WORKSPACE_ID}` ? '["second","first"]' : null } as Storage
    try {
      const store = createStore()
      store.set(sessionMetaMapAtom, new Map([
        ['first', { ...meta('first', PROJECT_WORKSPACE_ID, 'First'), isPinned: true, messageCount: 1 }],
        ['second', { ...meta('second', PROJECT_WORKSPACE_ID, 'Second'), isPinned: true, messageCount: 1 }],
      ]))
      store.set(sessionMetadataReadyAtom, true)
      const html = renderToStaticMarkup(<Provider store={store}><FocusProvider><ActivityRail
        activeItem="recent" runtimeWorkspaceId={PROJECT_WORKSPACE_ID}
        workspaces={[{ id: PROJECT_WORKSPACE_ID, name: 'Project', slug: 'project', rootPath: '/project', createdAt: 1 }]}
        onSelectSession={() => {}}
      /></FocusProvider></Provider>)
      expect(html.indexOf('data-session-id="second"')).toBeLessThan(html.indexOf('data-session-id="first"'))
    } finally { globalThis.localStorage = previousStorage }
  })

  it('renders pinned and free conversations in peer sections with draggable rows', () => {
    installElectronApi()
    const store = createStore()
    store.set(sessionMetaMapAtom, new Map([
      ['fixed', { ...meta('fixed', FREE_CONVERSATION_WORKSPACE_ID, '自动化会话'), isPinned: true, messageCount: 1 }],
      ['regular', { ...meta('regular', FREE_CONVERSATION_WORKSPACE_ID, '普通会话'), messageCount: 1 }],
    ]))
    store.set(sessionMetadataReadyAtom, true)

    const html = renderToStaticMarkup(
      <Provider store={store}>
        <FocusProvider>
          <ActivityRail
            activeItem="recent"
            runtimeWorkspaceId={FREE_CONVERSATION_WORKSPACE_ID}
            onSelectSession={() => {}}
          />
        </FocusProvider>
      </Provider>
    )

    const fixedSection = html.match(/<section aria-label="固定"[^>]*>([\s\S]*?)<\/section>/)?.[1]
    const freeSection = html.match(/<section aria-label="自由"[^>]*>([\s\S]*?)<\/section>/)?.[1]
    expect(fixedSection).toContain('data-session-id="fixed"')
    expect(freeSection).toContain('data-session-id="regular"')
    expect(freeSection).not.toContain('data-session-id="fixed"')
    expect(html).toContain('data-session-group="fixed"')
    expect(html).toContain('固定')
    expect(html).toContain('data-session-group="regular"')
    expect(html).toContain('data-session-id="fixed" data-session-fixed="true"')
    expect(html).toContain('data-session-id="regular" data-session-fixed="false"')
    expect(html.match(/data-session-drag-handle="true"/g)).toHaveLength(2)
  })

  it('shows a pinned project conversation in the global pinned section while its project is collapsed', () => {
    installElectronApi()
    const store = createStore()
    store.set(sessionMetaMapAtom, new Map([
      ['project-pin', { ...meta('project-pin', PROJECT_WORKSPACE_ID, 'Project reminder'), isPinned: true, messageCount: 1 }],
    ]))
    store.set(sessionMetadataReadyAtom, true)
    const html = renderToStaticMarkup(
      <Provider store={store}>
        <FocusProvider>
          <ActivityRail activeItem="recent" runtimeWorkspaceId={PROJECT_WORKSPACE_ID} onSelectSession={() => {}}
            workspaces={[{ id: PROJECT_WORKSPACE_ID, name: 'Project', slug: 'project', rootPath: '/tmp/project', createdAt: 1 }]} />
        </FocusProvider>
      </Provider>,
    )
    expect(html.match(/<section aria-label="固定"[^>]*>([\s\S]*?)<\/section>/)?.[1]).toContain('data-session-id="project-pin"')
    expect(html.match(/<section aria-label="自由"[^>]*>([\s\S]*?)<\/section>/)?.[1]).not.toContain('data-session-id="project-pin"')
    expect(html.match(/data-session-id="project-pin"/g)).toHaveLength(1)
  })

  it('never renders a project conversation, even when the atom overlay holds one', () => {
    installElectronApi()
    const store = createStore()
    // Mirrors an open project: the workspace-scoped atom is full of its sessions.
    store.set(sessionMetaMapAtom, new Map([
      ['project-1', meta('project-1', PROJECT_WORKSPACE_ID, '九州项目对话')],
      ['free-1', meta('free-1', FREE_CONVERSATION_WORKSPACE_ID, '自由对话记录')],
    ]))

    const html = renderToStaticMarkup(
      <Provider store={store}>
        <FocusProvider>
          <ActivityRail
            activeItem="recent"
            workspaces={[{
              id: PROJECT_WORKSPACE_ID,
              name: '九州',
              slug: 'jiuzhou',
              rootPath: '/tmp/jiuzhou',
              createdAt: 0,
            }]}
            activeWorkspaceId={PROJECT_WORKSPACE_ID}
            onSelectSession={() => {}}
            onOpenFreeConversations={() => {}}
          />
        </FocusProvider>
      </Provider>
    )

    expect(html).not.toContain('九州项目对话')
    expect(html).not.toContain('data-session-id="project-1"')
    expect(html).not.toContain('lucide-message-square-text')
    // The project itself still belongs in the rail — only its conversations do not.
    expect(html).toContain('九州')
  })

  it('renders a missing Project root as relink-only instead of recreating or opening it', () => {
    installElectronApi()
    const html = renderToStaticMarkup(
      <Provider store={createStore()}>
        <FocusProvider>
          <ActivityRail
            activeItem="recent"
            workspaces={[{
              id: PROJECT_WORKSPACE_ID,
              name: '已移动项目',
              slug: 'moved-project',
              rootPath: '/tmp/missing-project',
              rootAvailable: false,
              rootUnavailableReason: 'missing',
              createdAt: 0,
            }]}
            onSelectSession={() => {}}
            onCreateConversationInProject={() => {}}
            onRelinkProject={() => {}}
          />
        </FocusProvider>
      </Provider>
    )

    const projectRowStart = html.indexOf('aria-label="项目：已移动项目"')
    const projectRow = html.slice(projectRowStart, html.indexOf('</div></div>', projectRowStart))
    // aria-disabled keeps hover and right-click alive; a native disabled button would swallow both.
    expect(projectRow).toContain('aria-disabled="true"')
    expect(projectRow).not.toContain('disabled=""')
    expect(projectRow).toContain('项目文件夹已被移动、重命名或删除')
    expect(projectRow).toContain('原位置：/tmp/missing-project')
    expect(projectRow).toContain('lucide-shield-alert')
    expect(projectRow).not.toContain('lucide-chevron-right')
    expect(activityRailSource).toContain('onRelinkProject(workspace.id)')
    expect(appSource).toContain('window.electronAPI.relinkWorkspace(workspaceId, rootPath)')
  })

  it('offers opening the Project folder only for available local Projects', () => {
    expect(activityRailSource).toContain('onOpenProjectFolder && rootAvailable && !workspace.remoteServer')
    expect(appSource).toContain('window.electronAPI.openWorkspaceRoot(workspaceId)')
  })

  it('orders a newly created Project before older Projects without access timestamps', () => {
    installElectronApi()
    const html = renderToStaticMarkup(
      <Provider store={createStore()}>
        <FocusProvider>
          <ActivityRail
            activeItem="recent"
            workspaces={[
              { id: 'older', name: 'A 旧项目', slug: 'older', rootPath: '/tmp/older', createdAt: 1 },
              { id: 'newer', name: 'Z 新项目', slug: 'newer', rootPath: '/tmp/newer', createdAt: 2 },
            ]}
          />
        </FocusProvider>
      </Provider>
    )

    expect(html.indexOf('Z 新项目')).toBeLessThan(html.indexOf('A 旧项目'))
  })

  it('labels the section by its domain rather than as a global recent list', () => {
    installElectronApi()
    const html = renderToStaticMarkup(
      <Provider store={createStore()}>
        <FocusProvider>
          <ActivityRail activeItem="recent" onOpenFreeConversations={() => {}} />
        </FocusProvider>
      </Provider>
    )

    expect(html).toContain('<section aria-label="自由"')
    expect(html).not.toContain('最近对话')
    const createButtonStart = html.indexOf('aria-label="新建任务"')
    const createButton = html.slice(createButtonStart, html.indexOf('</button>', createButtonStart))
    expect(createButton).toContain('新建任务')
    expect(createButton).not.toContain('opacity-0')
  })

  it('keeps the create action on the free-conversation section header', () => {
    installElectronApi()
    const html = renderToStaticMarkup(
      <Provider store={createStore()}>
        <FocusProvider>
          <ActivityRail activeItem="recent" onOpenFreeConversations={() => {}} />
        </FocusProvider>
      </Provider>
    )

    const sectionStart = html.indexOf('<section aria-label="自由"')
    const sectionHtml = html.slice(sectionStart, html.indexOf('</section>', sectionStart))
    expect(sectionHtml).toContain('aria-label="新建自由对话"')
  })

  it('marks the help menu with a blue dot while update content is unseen', () => {
    installElectronApi()
    const html = renderToStaticMarkup(
      <Provider store={createStore()}>
        <FocusProvider>
          <ActivityRail activeItem="recent" whatsNew={{ unseen: true }} />
        </FocusProvider>
      </Provider>
    )

    expect(html).toContain('aria-label="有未读更新"')
    expect(html).toContain('bg-blue-500')
  })

  it('creates in the current runtime instead of a retained project', () => {
    const handlerStart = appSource.indexOf('const handleOpenFreeConversations =')
    const handlerEnd = appSource.indexOf('\n\n  useEffect(', handlerStart)
    const handlerSource = appSource.slice(handlerStart, handlerEnd)
    const railStart = appShellSource.indexOf('<ActivityRail\n')
    const railProps = appShellSource.slice(railStart, appShellSource.indexOf('/>', railStart))
    const projectCreateStart = appShellSource.indexOf('const handleActivityProjectSessionCreate =')
    const projectCreateSource = appShellSource.slice(
      projectCreateStart,
      appShellSource.indexOf('\n\n  const handleSidebarFocus', projectCreateStart),
    )

    expect(railProps).toContain('runtimeWorkspaceId={activeWorkspaceId}')
    expect(railProps).toContain('activeWorkspaceId={projectWorkspaceId}')
    expect(handlerSource).toContain('windowWorkspaceId === FREE_CONVERSATION_WORKSPACE_ID')
    expect(handlerSource).toContain('navigate(targetRoute)')
    expect(handlerSource).toContain('activateRuntimeWorkspace(FREE_CONVERSATION_WORKSPACE_ID, targetRoute)')
    expect(handlerSource).toContain('options?.createNew')
    expect(handlerSource).toContain('routes.action.newSession()')
    expect(handlerSource).toContain('routes.view.allSessions()')
    expect(activityRailSource).toContain("useFocusZone({ zoneId: 'navigator' })")
    expect(activityRailSource).toContain('tabIndex={-1}')
    expect(appShellContextSource).toContain(
      'onOpenFreeConversations: (options?: { createNew?: boolean }) => void | Promise<void>'
    )
    expect(activityRailSource).toContain('onCreateConversationInProject(activeWorkspaceId)')
    expect(activityRailSource).toContain('onOpenFreeConversations?.({ createNew: true })')
    expect(projectCreateSource).toContain('if (workspaceId === activeWorkspaceId)')
    expect(projectCreateSource.indexOf('navigateToSessionInPanel(session.id)')).toBeLessThan(
      projectCreateSource.indexOf('await onSelectWorkspace(workspaceId)')
    )
  })

  it('treats the active runtime atom as authoritative for create and delete', () => {
    const staleSnapshot = [
      meta('deleted', PROJECT_WORKSPACE_ID, '已删除对话'),
      meta('kept', PROJECT_WORKSPACE_ID, '保留对话'),
    ]
    const liveRuntime = [
      meta('created', PROJECT_WORKSPACE_ID, '刚创建对话'),
      meta('kept', PROJECT_WORKSPACE_ID, '保留对话'),
    ]

    const active = resolveActivityWorkspaceSessionMetas(
      PROJECT_WORKSPACE_ID,
      PROJECT_WORKSPACE_ID,
      staleSnapshot,
      liveRuntime,
    )
    expect(active.map(session => session.id)).toEqual(['created', 'kept'])

    const inactive = resolveActivityWorkspaceSessionMetas(
      PROJECT_WORKSPACE_ID,
      'another-workspace',
      staleSnapshot,
      liveRuntime,
    )
    expect(inactive.map(session => session.id)).toEqual(['deleted', 'kept'])
  })

  it('keeps the rail cache visible while the runtime metadata map hydrates', () => {
    const cachedSnapshot = [meta('cached', PROJECT_WORKSPACE_ID, '缓存对话')]
    const emptyRuntime: SessionMeta[] = []

    const duringHydration = resolveActivityWorkspaceSessionMetas(
      PROJECT_WORKSPACE_ID,
      PROJECT_WORKSPACE_ID,
      cachedSnapshot,
      emptyRuntime,
      false,
    )

    expect(duringHydration.map(session => session.id)).toEqual(['cached'])
  })

  it('renders the Feishu avatar with an initial fallback and follows auth broadcasts', () => {
    installElectronApi()
    const html = renderToStaticMarkup(
      <Provider store={createStore()}>
        <FocusProvider>
          <ActivityRail
            activeItem="recent"
            profile={{
              name: '飞书用户',
              avatarUrl: 'https://example.com/feishu-avatar.png',
            }}
            onOpenFreeConversations={() => {}}
          />
        </FocusProvider>
      </Provider>
    )

    expect(html).toContain('src="https://example.com/feishu-avatar.png"')
    expect(html).toContain('飞')
    expect(appSource).toContain('avatarUrl: user?.avatarUrl')
    expect(appSource).toContain('onClientAuthStateChanged(setClientAuthState)')
  })
})

describe('ActivityRail reduced distraction', () => {
  it('keeps the new-task shortcut hidden until hover or keyboard focus without shifting the label', () => {
    installElectronApi()
    const html = renderToStaticMarkup(
      <Provider store={createStore()}>
        <FocusProvider>
          <ActivityRail activeItem="recent" newTaskShortcut="⌘N" onCreateConversationInProject={() => {}} onOpenFreeConversations={() => {}} />
        </FocusProvider>
      </Provider>
    )

    const createStart = html.indexOf('aria-label="新建任务"')
    const createButton = html.slice(createStart, html.indexOf('</button>', createStart))
    expect(createButton).toContain('group/new-task')
    expect(createButton).toMatch(/<kbd[^>]*class="[^"]*opacity-0[^"]*group-hover\/new-task:opacity-100[^"]*group-focus-visible\/new-task:opacity-100/)
    expect(createButton).not.toMatch(/class="[^"]*\bhidden\b/)
    expect(createButton).toContain('⌘N')
  })

  it('keeps the original group names and draws both group headers identically', () => {
    for (const [locale, name] of [['zh-Hans', '自由'], ['ja', 'フリー'], ['pl', 'Swobodne'], ['en', 'Free chats']]) {
      expect(i18n.getFixedT(locale!)('rail.free')).toBe(name!)
    }
    installElectronApi()
    const store = createStore()
    store.set(sessionMetaMapAtom, new Map([
      ['free-1', { ...meta('free-1', FREE_CONVERSATION_WORKSPACE_ID, '自由对话记录'), messageCount: 1 }],
    ]))
    store.set(sessionMetadataReadyAtom, true)
    const html = renderToStaticMarkup(
      <Provider store={store}>
        <FocusProvider>
          <ActivityRail
            activeItem="recent"
            runtimeWorkspaceId={FREE_CONVERSATION_WORKSPACE_ID}
            workspaces={[{ id: PROJECT_WORKSPACE_ID, name: '九州', slug: 'jiuzhou', rootPath: '/tmp/jiuzhou', createdAt: 1 }]}
            onOpenFreeConversations={() => {}}
            onAddLocalProject={() => {}}
          />
        </FocusProvider>
      </Provider>
    )
    // Section spacing, header row, toggle, label and count: everything up to the group's own action.
    const header = (name: string) => {
      const start = html.indexOf(`<section aria-label="${name}"`)
      expect(start).toBeGreaterThan(-1)
      return html.slice(start, html.indexOf('</button>', start)).replaceAll(name, 'GROUP')
    }
    expect(header('自由')).toContain('GROUP<span class="ml-1 font-normal">(1)</span>')
    expect(header('自由')).toBe(header('项目'))
  })

  it('explains the groups on hover only and adds nothing else to the empty groups', () => {
    installElectronApi()
    const html = renderToStaticMarkup(
      <Provider store={createStore()}>
        <FocusProvider>
          <ActivityRail activeItem="recent" onOpenFreeConversations={() => {}} onAddLocalProject={() => {}} />
        </FocusProvider>
      </Provider>
    )

    expect(activityRailSource).toContain("description={t('rail.freeScope')}")
    expect(activityRailSource).toContain("description={t('rail.projectsScope')}")
    expect(html).not.toContain('不绑定文件夹，每个对话各自存放文件。')
    expect(html).not.toContain('每个项目对应你选的一个文件夹，对话默认在其中工作。')
    expect(html.match(/lucide-folder-plus/g)).toHaveLength(1)
    const freeSection = html.slice(html.indexOf('<section aria-label="自由"'), html.indexOf('<section aria-label="项目"'))
    expect(freeSection).toMatch(/lucide-chevron-down[^"]*opacity-0[^"]*group-hover\/rail-row:opacity-100[^"]*group-has-\[:focus-visible\]\/rail-row:opacity-100/)
  })

  it('enlarges the logo without moving the wordmark start', () => {
    installElectronApi()
    const html = renderToStaticMarkup(
      <Provider store={createStore()}>
        <FocusProvider>
          <ActivityRail activeItem="recent" onOpenFreeConversations={() => {}} />
        </FocusProvider>
      </Provider>
    )

    expect(html).toContain('-mx-[3.5px] size-[22px] shrink-0 rounded-[25%] object-cover')
    expect(html).toContain('Storyflow')
  })
})

describe('empty workspace composer', () => {
  it('lets NavigationProvider create the replacement only after metadata proves the list is empty', () => {
    const navigationSource = readFileSync(new URL('../../../contexts/NavigationContext.tsx', import.meta.url), 'utf8')
    expect(appSource).toContain('onEnsureBaseSession={ensureBaseSessionId}')
    expect(appSource).toContain('navigate(replacementId ? routes.view.allSessions(replacementId) : routes.view.writing())')
    expect(appSource).not.toContain('activeWorkspaceId === FREE_CONVERSATION_WORKSPACE_ID\n        ? await ensureBaseSessionId')
    expect(navigationSource).toContain('if (baseSessionRequestedForRef.current === navigationState) return')
    expect(navigationSource).toContain('if (!store.get(sessionMetadataReadyAtom)) return')
    expect(navigationSource).toContain("if (currentState.filter.kind !== 'allSessions' || !onEnsureBaseSession) return")
    expect(navigationSource).toContain('dispatchFocusInputEvent({ sessionId })')
  })
})
