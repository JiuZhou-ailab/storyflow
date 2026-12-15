// input: Scoped tab state helpers, right workspace geometry rules, and RightWorkspaceHost props
// output: Unit and SSR regression coverage for tab retention, 1280x800 guarantees, and capability contracts
// pos: Verifies #367 invariants and #368/#369 extension slots without needing a full Electron window

import * as React from 'react'
import { describe, expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { setupI18n } from '@craft-agent/shared/i18n/setupI18n'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { TooltipProvider } from '@craft-agent/ui'
import {
  clampDirectoryWidth,
  clampRightWorkspaceWidth,
  closeAllScopedTabs,
  closeOtherScopedTabs,
  closeScopedTab,
  filterScopedTabs,
  getNarrowOverlayDirectoryWidth,
  getProjectScopeKey,
  getRightWorkspaceMaxWidth,
  getScopedTabs,
  getSessionScopeKey,
  isRightWorkspaceWide,
  mapScopedTabs,
  openScopedTab,
  reorderScopedTabs,
  resolveWorkspaceDirectoryMode,
  type RightWorkspaceCapabilityModule,
  type ScopedWorkspaceTabsMap,
} from '../right-workspace-state'
import { RightWorkspaceHost } from '../RightWorkspaceHost'
import {
  RIGHT_WORKSPACE_DEFAULT_WIDTH,
  RIGHT_WORKSPACE_MIN_WIDTH,
  WORKSPACE_DIRECTORY_MIN_WIDTH,
  WRITING_ASSISTANT_MIN_WIDTH,
} from '../../app-shell/panel-constants'

const testI18n = setupI18n([initReactI18next]).cloneInstance({
  lng: 'zh-Hans',
})

function renderHost(props: React.ComponentProps<typeof RightWorkspaceHost>): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={testI18n}>
      <TooltipProvider>
        <RightWorkspaceHost {...props} />
      </TooltipProvider>
    </I18nextProvider>,
  )
}

describe('right-workspace scoped tabs (#367 / #369)', () => {
  it('retains independent tabs per project and session across switches', () => {
    const projectA = getProjectScopeKey('/tmp/project-a')
    const projectB = getProjectScopeKey('/tmp/project-b')
    const session1 = getSessionScopeKey('sess-1')
    const session2 = getSessionScopeKey('sess-2')

    let tabs: ScopedWorkspaceTabsMap = {}
    tabs = openScopedTab(tabs, projectA, '/tmp/project-a', '/tmp/project-a/ch1.md', 'append')
    tabs = openScopedTab(tabs, projectA, '/tmp/project-a', '/tmp/project-a/ch2.md', 'append')
    tabs = openScopedTab(tabs, projectB, '/tmp/project-b', '/tmp/project-b/outline.md', 'append')
    tabs = openScopedTab(tabs, session1, 'sess-1', '/work/sess-1/report.md', 'append')
    tabs = openScopedTab(tabs, session2, 'sess-2', '/work/sess-2/notes.txt', 'append')

    expect(getScopedTabs(tabs, projectA)).toEqual({
      workspaceRoot: '/tmp/project-a',
      paths: ['/tmp/project-a/ch1.md', '/tmp/project-a/ch2.md'],
      activePath: '/tmp/project-a/ch2.md',
    })
    expect(getScopedTabs(tabs, projectB)).toEqual({
      workspaceRoot: '/tmp/project-b',
      paths: ['/tmp/project-b/outline.md'],
      activePath: '/tmp/project-b/outline.md',
    })
    expect(getScopedTabs(tabs, session1).activePath).toBe('/work/sess-1/report.md')
    expect(getScopedTabs(tabs, session2).activePath).toBe('/work/sess-2/notes.txt')
  })

  it('supports close, closeOthers, closeAll, reorder, map, and filter without disturbing peer scopes', () => {
    const scopeA = getSessionScopeKey('a')
    const scopeB = getSessionScopeKey('b')

    let tabs: ScopedWorkspaceTabsMap = {}
    tabs = openScopedTab(tabs, scopeA, 'a', '/a/1.md')
    tabs = openScopedTab(tabs, scopeA, 'a', '/a/2.md')
    tabs = openScopedTab(tabs, scopeA, 'a', '/a/3.md')
    tabs = openScopedTab(tabs, scopeB, 'b', '/b/keep.md')

    tabs = reorderScopedTabs(tabs, scopeA, ['/a/3.md', '/a/1.md', '/a/2.md'])
    expect(getScopedTabs(tabs, scopeA).paths).toEqual(['/a/3.md', '/a/1.md', '/a/2.md'])

    // Invalid permutations are ignored cleanly.
    expect(reorderScopedTabs(tabs, scopeA, ['/a/3.md', '/a/unknown.md'])).toBe(tabs)

    tabs = closeScopedTab(tabs, scopeA, '/a/3.md')
    expect(getScopedTabs(tabs, scopeA)).toMatchObject({
      paths: ['/a/1.md', '/a/2.md'],
      activePath: '/a/1.md',
    })

    tabs = closeOtherScopedTabs(tabs, scopeA, '/a/2.md')
    expect(getScopedTabs(tabs, scopeA)).toMatchObject({
      paths: ['/a/2.md'],
      activePath: '/a/2.md',
    })

    tabs = mapScopedTabs(tabs, scopeA, path => path.replace('/a/2.md', '/a/2-renamed.md'))
    expect(getScopedTabs(tabs, scopeA)).toMatchObject({
      paths: ['/a/2-renamed.md'],
      activePath: '/a/2-renamed.md',
    })

    tabs = filterScopedTabs(tabs, scopeA, () => false)
    expect(getScopedTabs(tabs, scopeA)).toMatchObject({
      paths: [],
      activePath: null,
    })

    tabs = closeAllScopedTabs(tabs, scopeA)
    expect(getScopedTabs(tabs, scopeB).paths).toEqual(['/b/keep.md'])
  })
})

describe('right-workspace geometry and directory modes', () => {
  it('keeps chat at least 400px wide on 1280x800 and 1440x900 desktop windows', () => {
    const railWidth = 240
    const max1280 = getRightWorkspaceMaxWidth({
      shellWidth: 1280,
      activityRailWidth: railWidth,
      navigatorWidth: 0,
    })
    expect(max1280).toBe(640)
    const width1280 = clampRightWorkspaceWidth(RIGHT_WORKSPACE_DEFAULT_WIDTH, max1280)
    expect(width1280).toBe(460)
    expect(1280 - railWidth - width1280).toBe(580)
    expect(1280 - railWidth - width1280).toBeGreaterThanOrEqual(WRITING_ASSISTANT_MIN_WIDTH)
    expect(1280 - railWidth - clampRightWorkspaceWidth(900, max1280)).toBe(400)

    const max1440 = getRightWorkspaceMaxWidth({
      shellWidth: 1440,
      activityRailWidth: railWidth,
      navigatorWidth: 0,
    })
    expect(max1440).toBe(800)
    expect(clampRightWorkspaceWidth(RIGHT_WORKSPACE_DEFAULT_WIDTH, max1440)).toBe(460)
    expect(clampRightWorkspaceWidth(100, max1280)).toBe(RIGHT_WORKSPACE_MIN_WIDTH)
  })

  it('switches directory layout between narrow (<640px) auto-collapse and wide (>=640px) two-column', () => {
    expect(isRightWorkspaceWide(460)).toBe(false)
    expect(isRightWorkspaceWide(639)).toBe(false)
    expect(isRightWorkspaceWide(640)).toBe(true)
    expect(isRightWorkspaceWide(460, true)).toBe(true)

    expect(resolveWorkspaceDirectoryMode({
      isWide: false,
      hasFiles: true,
      hasOpenFile: false,
      wideDirectoryVisible: true,
      narrowDirectoryOverride: null,
    })).toBe('docked')

    expect(resolveWorkspaceDirectoryMode({
      isWide: false,
      hasFiles: true,
      hasOpenFile: true,
      wideDirectoryVisible: true,
      narrowDirectoryOverride: null,
    })).toBe('hidden')

    expect(resolveWorkspaceDirectoryMode({
      isWide: false,
      hasFiles: true,
      hasOpenFile: true,
      wideDirectoryVisible: true,
      narrowDirectoryOverride: true,
    })).toBe('overlay')

    expect(resolveWorkspaceDirectoryMode({
      isWide: true,
      hasFiles: true,
      hasOpenFile: true,
      wideDirectoryVisible: true,
      narrowDirectoryOverride: null,
    })).toBe('docked')

    expect(resolveWorkspaceDirectoryMode({
      isWide: true,
      hasFiles: true,
      hasOpenFile: true,
      wideDirectoryVisible: false,
      narrowDirectoryOverride: null,
    })).toBe('hidden')

    expect(clampDirectoryWidth(999, 640)).toBe(380)
    expect(clampDirectoryWidth(100, 640)).toBe(WORKSPACE_DIRECTORY_MIN_WIDTH)
    expect(getNarrowOverlayDirectoryWidth(220, 460)).toBe(220)
  })
})

describe('RightWorkspaceHost capability and extension contracts (#367 / #368 / #369)', () => {
  const makeCapabilities = (keepBrowserAlive = false): RightWorkspaceCapabilityModule[] => [
    {
      id: 'files',
      label: '文件',
      icon: <span>F</span>,
      render: () => <div data-testid="cap-files">Files Content</div>,
    },
    {
      id: 'browser',
      label: '浏览器',
      icon: <span>B</span>,
      disabled: !keepBrowserAlive,
      disabledReason: '内置浏览器即将接入',
      keepAlive: keepBrowserAlive,
      render: () => <div data-testid="cap-browser">Webview Host</div>,
    },
    {
      id: 'diff',
      label: '改动对比',
      icon: <span>D</span>,
      badge: 2,
      render: () => <div data-testid="cap-diff">Diff Content</div>,
    },
  ]

  it('renders a single collapse control, capability tabs, and #369 trailing header slot', () => {
    const html = renderHost({
      visible: true,
      width: 460,
      onResizeStart: () => {},
      onClose: () => {},
      capabilities: makeCapabilities(),
      activeCapability: 'files',
      onSelectCapability: () => {},
      headerTrailingSlot: <button type="button" aria-label="最大化右侧栏">Max</button>,
    })

    expect(html.match(/aria-label="收起右侧栏"/g)).toHaveLength(1)
    expect(html).toContain('data-panel-role="right-workspace-header"')
    expect(html).toContain('data-capability="files"')
    expect(html).toContain('data-capability="browser"')
    expect(html).toContain('disabled=""')
    expect(html).toContain('data-capability="diff"')
    expect(html).toContain('>2<')
    expect(html).toContain('aria-label="最大化右侧栏"')
    expect(html).toContain('Files Content')
  })

  it('hides shell on non-workspace routes without dropping keepAlive modules (#368)', () => {
    const html = renderHost({
      visible: true,
      suspendedByRoute: true,
      width: 460,
      onResizeStart: () => {},
      onClose: () => {},
      capabilities: makeCapabilities(true),
      activeCapability: 'browser',
      onSelectCapability: () => {},
    })

    expect(html).toContain('aria-hidden="true"')
    expect(html).toContain('data-testid="cap-browser"')
    expect(html).not.toContain('data-testid="cap-files"')
  })
})
