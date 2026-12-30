// input: Scoped tab state helpers, right workspace geometry rules, and RightWorkspaceHost props
// output: Unit and SSR regression coverage for tab retention, 1280x800 guarantees, and capability contracts
// pos: Verifies #367 invariants and #368/#369 extension slots without needing a full Electron window

import * as React from 'react'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { setupI18n } from '@craft-agent/shared/i18n/setupI18n'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { TooltipProvider } from '@craft-agent/ui/tooltip'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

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
import {
  RIGHT_WORKSPACE_DEFAULT_WIDTH,
  RIGHT_WORKSPACE_MIN_WIDTH,
  WORKSPACE_DIRECTORY_MIN_WIDTH,
  WRITING_ASSISTANT_MIN_WIDTH,
} from '../../app-shell/panel-constants'

let RightWorkspaceHost: typeof import('../RightWorkspaceHost').RightWorkspaceHost

beforeAll(async () => {
  ;({ RightWorkspaceHost } = await import('../RightWorkspaceHost'))
})

const testI18n = setupI18n([initReactI18next]).cloneInstance({
  lng: 'zh-Hans',
})

import type { RightWorkspaceHost as RightWorkspaceHostType } from '../RightWorkspaceHost'

function renderHost(props: React.ComponentProps<typeof RightWorkspaceHostType>): string {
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
    expect(width1280).toBe(640)
    expect(1280 - railWidth - width1280).toBe(400)
    expect(1280 - railWidth - width1280).toBeGreaterThanOrEqual(WRITING_ASSISTANT_MIN_WIDTH)
    expect(1280 - railWidth - clampRightWorkspaceWidth(900, max1280)).toBe(400)

    const max1440 = getRightWorkspaceMaxWidth({
      shellWidth: 1440,
      activityRailWidth: railWidth,
      navigatorWidth: 0,
    })
    expect(max1440).toBe(800)
    expect(clampRightWorkspaceWidth(RIGHT_WORKSPACE_DEFAULT_WIDTH, max1440)).toBe(680)
    expect(1440 - railWidth - clampRightWorkspaceWidth(RIGHT_WORKSPACE_DEFAULT_WIDTH, max1440)).toBe(520)
    expect(clampRightWorkspaceWidth(100, max1280)).toBe(RIGHT_WORKSPACE_MIN_WIDTH)
  })

  it('switches directory layout between narrow (<640px) auto-collapse and wide (>=640px) two-column', () => {
    expect(isRightWorkspaceWide(460)).toBe(false)
    expect(isRightWorkspaceWide(639)).toBe(false)
    expect(isRightWorkspaceWide(640)).toBe(true)
    expect(isRightWorkspaceWide(460, true)).toBe(true)
    expect(isRightWorkspaceWide(460, true, 560)).toBe(false)
    expect(isRightWorkspaceWide(460, true, 640)).toBe(true)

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

  it('renders headerCenterSlot inline inside the single top bar and omits diff when absent', () => {
    const html = renderHost({
      visible: true,
      width: 680,
      onResizeStart: () => {},
      onClose: () => {},
      capabilities: makeCapabilities().filter(c => c.id !== 'diff'),
      activeCapability: 'files',
      onSelectCapability: () => {},
      headerCenterSlot: <div data-testid="inline-tabs">Inline Tabs</div>,
    })

    expect(html).toContain('data-testid="inline-tabs"')
    expect(html).not.toContain('data-capability="diff"')
    const headerStart = html.indexOf('data-panel-role="right-workspace-header"')
    const headerEnd = html.indexOf('</header>', headerStart)
    expect(html.indexOf('data-testid="inline-tabs"')).toBeGreaterThan(headerStart)
    expect(html.indexOf('data-testid="inline-tabs"')).toBeLessThan(headerEnd)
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

  it('preserves real DOM node identity and React state for keepAlive modules across collapse, expand, capability switch, and route suspension', async () => {
    const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []
    const dir = await mkdtemp(join(tmpdir(), 'right-workspace-keepalive-'))
    try {
      const testDir = import.meta.dir
      const bundlePath = join(dir, 'bundle.js')
      const tsconfig = resolve(testDir, '../../../../../tsconfig.json')
      const entryCode = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import i18n from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import zhHans from '@craft-agent/shared/i18n/locales/zh-Hans.json'
import { MotionConfig } from 'motion/react'
import { TooltipProvider } from '@craft-agent/ui/tooltip'
import { RightWorkspaceHost } from ${JSON.stringify(resolve(testDir, '../RightWorkspaceHost.tsx'))}
import { SidebarBrowser } from ${JSON.stringify(resolve(testDir, '../../browser/SidebarBrowser.tsx'))}

const i18nInstance = i18n.createInstance()
void i18nInstance.use(initReactI18next).init({
  lng: 'zh-Hans',
  resources: { 'zh-Hans': { translation: zhHans } },
  interpolation: { escapeValue: false },
})

window.__sidebarSyncHistory = []
window.sidebarBrowser = {
  command: async (_id, command) => {
    if (command && command.type === 'sync') {
      window.__sidebarSyncHistory.push({ sessionId: command.sessionId, visible: Boolean(command.visible) })
    }
    return undefined
  },
  subscribe: () => () => {},
}

window.__probeMetrics = { mounts: 0, unmounts: 0 }

function StatefulBrowserProbe() {
  const [count, setCount] = React.useState(0)
  React.useEffect(() => {
    window.__probeMetrics.mounts += 1
    return () => {
      window.__probeMetrics.unmounts += 1
    }
  }, [])
  return (
    <div data-testid="keepalive-probe">
      <button type="button" data-testid="probe-inc" onClick={() => setCount(c => c + 1)}>
        {String(count)}
      </button>
      <input data-testid="probe-input" defaultValue="" />
    </div>
  )
}

function makeCapabilities() {
  return [
    {
      id: 'files',
      label: '文件',
      icon: <span>F</span>,
      render: () => <div data-testid="cap-files">Files</div>,
    },
    {
      id: 'browser',
      label: '浏览器',
      icon: <span>B</span>,
      keepAlive: true,
      render: (context) => (
        <div className="flex h-full min-h-0 flex-col">
          <StatefulBrowserProbe />
          <SidebarBrowser
            sessionId="sess-keepalive"
            visible={context?.visible ?? false}
            actions={{ quoteToChat() {}, quoteToDocument() {}, distill() {}, annotate() {} }}
          />
        </div>
      ),
    },
    {
      id: 'diff',
      label: '改动对比',
      icon: <span>D</span>,
      render: () => <div data-testid="cap-diff">Diff</div>,
    },
  ]
}

const root = createRoot(document.getElementById('root'))
function renderState(next) {
  flushSync(() => {
    root.render(
      <I18nextProvider i18n={i18nInstance}>
        <MotionConfig reducedMotion="user">
          <TooltipProvider>
            <RightWorkspaceHost
              visible={next.visible}
              suspendedByRoute={next.suspendedByRoute}
              width={460}
              onResizeStart={() => {}}
              onClose={() => {}}
              capabilities={makeCapabilities()}
              activeCapability={next.activeCapability}
              onSelectCapability={() => {}}
            />
          </TooltipProvider>
        </MotionConfig>
      </I18nextProvider>
    )
  })
}

window.__runKeepAliveChecks = async () => {
  try {
    const flushEffects = () => new Promise(resolve => setTimeout(resolve, 0))
    const results = []
    renderState({ visible: true, suspendedByRoute: false, activeCapability: 'browser' })
    await flushEffects()
    const initialNode = document.querySelector('[data-testid="keepalive-probe"]')
    const incBtn = document.querySelector('[data-testid="probe-inc"]')
    const input = document.querySelector('[data-testid="probe-input"]')
    const newBrowserTabBtn = document.querySelector('[data-capability-panel="browser"] section > div > button')
    if (!newBrowserTabBtn) {
      throw new Error('Missing SidebarBrowser new-tab button: ' + document.body.innerHTML.slice(0, 500))
    }
    flushSync(() => {
      incBtn.click()
      incBtn.click()
      newBrowserTabBtn.click()
    })
    await flushEffects()
    input.value = 'session-state'
    const initialWebviews = Array.from(document.querySelectorAll('[data-capability-panel="browser"] webview'))
    if (initialWebviews.length !== 2) {
      throw new Error('Expected 2 SidebarBrowser webviews after opening a tab, got ' + initialWebviews.length)
    }
    initialWebviews.forEach((webview, index) => {
      webview.getWebContentsId = () => 100 + index
      webview.getURL = () => 'about:blank'
      webview.isLoading = () => false
      webview.canGoBack = () => false
      webview.canGoForward = () => false
      flushSync(() => {
        webview.dispatchEvent(new Event('dom-ready'))
      })
    })
    await flushEffects()

    const steps = [
      { step: 'initial', visible: true, suspendedByRoute: false, activeCapability: 'browser' },
      { step: 'collapse', visible: false, suspendedByRoute: false, activeCapability: 'browser' },
      { step: 'expand', visible: true, suspendedByRoute: false, activeCapability: 'browser' },
      { step: 'switch-files', visible: true, suspendedByRoute: false, activeCapability: 'files' },
      { step: 'suspend-route', visible: true, suspendedByRoute: true, activeCapability: 'files' },
      { step: 'resume-route', visible: true, suspendedByRoute: false, activeCapability: 'files' },
      { step: 'switch-browser', visible: true, suspendedByRoute: false, activeCapability: 'browser' },
      { step: 'collapse-from-files', visible: false, suspendedByRoute: false, activeCapability: 'files' },
      { step: 'reexpand-browser', visible: true, suspendedByRoute: false, activeCapability: 'browser' },
    ]

    for (const s of steps) {
      renderState(s)
      await flushEffects()
      const currentNode = document.querySelector('[data-testid="keepalive-probe"]')
      const currentCount = document.querySelector('[data-testid="probe-inc"]')?.textContent
      const currentInput = document.querySelector('[data-testid="probe-input"]')?.value
      const currentWebviews = Array.from(document.querySelectorAll('[data-capability-panel="browser"] webview'))
      const currentBrowserTabs = document.querySelectorAll('[data-capability-panel="browser"] button[aria-pressed]:not(fieldset *)')
      results.push({
        step: s.step,
        mounts: window.__probeMetrics.mounts,
        unmounts: window.__probeMetrics.unmounts,
        sameNode: currentNode === initialNode,
        count: currentCount,
        input: currentInput,
        browserTabCount: currentBrowserTabs.length,
        webviewCount: currentWebviews.length,
        sameWebviewNodes: currentWebviews[0] === initialWebviews[0] && currentWebviews[1] === initialWebviews[1],
      })
    }
    return { ok: true, results, syncHistory: window.__sidebarSyncHistory }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? (error.stack || error.message) : String(error) }
  }
}
`
      const buildScript = `
import { build } from 'esbuild'
await build({
  stdin: { contents: ${JSON.stringify(entryCode)}, resolveDir: ${JSON.stringify(testDir)}, loader: 'tsx' },
  bundle: true,
  write: true,
  outfile: ${JSON.stringify(bundlePath)},
  platform: 'browser',
  format: 'iife',
  tsconfig: ${JSON.stringify(tsconfig)},
  loader: { '.png': 'empty', '.svg': 'empty', '.css': 'empty', '.ttf': 'empty', '.woff': 'empty', '.woff2': 'empty' },
  plugins: [{
    name: 'stub-url-assets',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /\\?url$/ }, () => ({ path: 'stub-url', namespace: 'stub' }))
      pluginBuild.onLoad({ filter: /^stub-url$/, namespace: 'stub' }, () => ({ contents: "export default ''", loader: 'js' }))
    },
  }],
})
`
      const bundle = Bun.spawnSync([process.execPath, '-e', buildScript], {
        cwd: testDir,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 15_000,
      })
      expect(bundle.exitCode, bundle.stderr.toString()).toBe(0)
      const bundleCode = readFileSync(bundlePath, 'utf-8')
      const script = join(dir, 'run.cjs')
      await writeFile(script, `
const http = require('node:http');
const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))});
app.whenReady().then(async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><html><body><div id="root"></div></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  win.webContents.on('console-message', (_e, _lvl, msg) => console.error('[CONSOLE]', msg));
  await win.loadURL('http://localhost:' + port + '/');
  await win.webContents.executeJavaScript(${JSON.stringify(bundleCode)});
  const out = await win.webContents.executeJavaScript('window.__runKeepAliveChecks()');
  console.log('RESULT:' + JSON.stringify(out));
  server.close();
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
`)
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      const binary = Bun.spawnSync([process.execPath, '-e', "process.stdout.write(require('electron'))"])
      expect(binary.exitCode, binary.stderr.toString()).toBe(0)
      const child = Bun.spawn([binary.stdout.toString(), ...LINUX_CI_SANDBOX_ARGS, script], {
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const timer = setTimeout(() => child.kill(), 30_000)
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      clearTimeout(timer)
      expect(exit, stderr).toBe(0)
      const payload = JSON.parse(stdout.split('RESULT:')[1]!.trim()) as {
        ok: boolean
        error?: string
        syncHistory?: Array<{ sessionId: string; visible: boolean }>
        results?: Array<{
          step: string
          mounts: number
          unmounts: number
          sameNode: boolean
          count: string
          input: string
          browserTabCount: number
          webviewCount: number
          sameWebviewNodes: boolean
        }>
      }
      expect(payload.ok, payload.error ?? stderr).toBe(true)
      const results = payload.results!
      expect(results.length).toBe(9)
      for (const item of results) {
        expect(item, `Step "${item.step}" remounted or lost state`).toEqual({
          step: item.step,
          mounts: 1,
          unmounts: 0,
          sameNode: true,
          count: '2',
          input: 'session-state',
          browserTabCount: 2,
          webviewCount: 2,
          sameWebviewNodes: true,
        })
      }
      // Verify RightWorkspaceHost capability render forwards exact live visibility to SidebarBrowser
      expect(payload.syncHistory).toContainEqual({ sessionId: 'sess-keepalive', visible: true })
      expect(payload.syncHistory).toContainEqual({ sessionId: 'sess-keepalive', visible: false })
      expect(payload.syncHistory?.at(-1)).toEqual({ sessionId: 'sess-keepalive', visible: true })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 45_000)
})
