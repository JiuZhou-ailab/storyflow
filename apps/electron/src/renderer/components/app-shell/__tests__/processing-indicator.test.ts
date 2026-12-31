// input: Real ChatDisplay in a hidden Electron window with a controlled clock
// output: Step changes, retry cleanup, stall hints, session switching and stop settlement checks
// pos: Integration test for the wiring between session state and ProcessingIndicator

import { expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer boundaries, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []

it('follows the Host-reported activity in real ChatDisplay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'turn-activity-ui-'))
  try {
    const bundlePath = join(dir, 'bundle.js')
    const appShellTestDir = import.meta.dir
    const tsconfig = resolve(appShellTestDir, '../../../../../tsconfig.json')
    const entryCode = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import i18n from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { Provider as JotaiProvider } from 'jotai'
import { MotionConfig } from 'motion/react'
import en from '@craft-agent/shared/i18n/locales/en.json'
import { TooltipProvider } from '@craft-agent/ui'
import { FocusProvider } from '@/context/FocusContext'
import { EscapeInterruptProvider } from '@/context/EscapeInterruptContext'
import { AppShellProvider } from '@/context/AppShellContext'
import { ChatDisplay } from '../ChatDisplay'

try {
  void window.localStorage
} catch {
  const store = new Map()
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(String(k), String(v)) },
      removeItem: (k) => { store.delete(k) },
      clear: () => { store.clear() },
      key: (i) => Array.from(store.keys())[i] ?? null,
      get length() { return store.size },
    },
  })
}

const realSetTimeout = window.setTimeout.bind(window)
const realClearTimeout = window.clearTimeout.bind(window)
let nowMs = 1_000_000
let nextTimerId = 1_000_000
const heldTimers = new Map()

// Second-long timers follow the controlled clock; shorter ones only animate.
Date.now = () => nowMs
window.setTimeout = (fn, ms = 0, ...args) => {
  if (typeof ms !== 'number' || ms < 900) return realSetTimeout(fn, ms, ...args)
  const id = nextTimerId++
  heldTimers.set(id, { fn, runAt: nowMs + ms, args })
  return id
}
window.clearTimeout = (id) => {
  if (!heldTimers.delete(id)) realClearTimeout(id)
}
window.__now = () => nowMs
/** Jumps like a throttled tab: every due timer runs once, late. */
window.__advanceTime = async (deltaMs) => {
  nowMs += deltaMs
  for (const [id, { fn, runAt, args }] of [...heldTimers]) {
    if (runAt > nowMs || !heldTimers.delete(id)) continue
    fn(...args)
  }
  await new Promise(r => realSetTimeout(r, 20))
}
window.__pause = (ms = 50) => new Promise(r => realSetTimeout(r, ms))

window.electronAPI = new Proxy({
  readPreferences: async () => ({ content: '{}' }),
  writePreferences: async () => ({}),
  getSendMessageKey: async () => 'enter',
  getAutoCapitalisation: async () => false,
  getSpellCheck: async () => false,
  onSessionEvent: () => () => {},
  browserPane: {
    list: async () => [],
    onStateChanged: () => () => {},
    onRemoved: () => () => {},
    focus: async () => {},
  },
}, {
  get(target, prop) {
    if (prop in target) return target[prop]
    return async () => undefined
  },
})

function Harness() {
  const [session, setSession] = React.useState({
    id: 'session-1',
    workspaceId: 'ws-1',
    workspaceName: 'Test',
    isProcessing: true,
    lastMessageAt: 1_000_000,
    messages: [
      { id: 'u1', role: 'user', content: 'hello', timestamp: 1_000_000 },
    ],
  })

  React.useEffect(() => {
    window.__commitCount = (window.__commitCount || 0) + 1
  })

  window.__setSession = setSession

  const mockAppShell = {
    sessions: [],
    workspaces: [{ id: 'ws-1', name: 'Test', slug: 'test', rootPath: '/tmp/ws', createdAt: 0 }],
    activeWorkspaceId: 'ws-1',
    activeSessionId: session?.id ?? null,
    currentModel: 'claude-sonnet-4-5',
    connectionDefaultModel: null,
    getDraft: () => '',
    onSelectSession: () => {},
    onSelectWorkspace: () => {},
    onOpenSettings: () => {},
    onOpenKeyboardShortcuts: () => {},
    onOpenStoredUserPreferences: () => {},
    onReset: () => {},
    onSessionOptionsChange: () => {},
    onInputChange: () => {},
    onOpenFile: () => {},
    onOpenUrl: () => {},
    onModelChange: () => {},
    onRefreshWorkspaces: () => {},
    onCreateSession: async () => session,
    onSendMessage: () => {},
    onRenameSession: () => {},
    onFlagSession: () => {},
    onUnflagSession: () => {},
    onMarkSessionRead: () => {},
    onMarkSessionUnread: () => {},
    onSetActiveViewingSession: () => {},
    onSessionStatusChange: () => {},
    onDeleteSession: async () => true,
    enabledSources: [],
    skills: [],
    mentionFiles: [],
    enabledModes: ['safe', 'ask', 'allow-all'],
  }

  return (
    <MotionConfig reducedMotion="user">
      <JotaiProvider>
        <AppShellProvider value={mockAppShell}>
          <FocusProvider>
            <EscapeInterruptProvider>
              <TooltipProvider>
                <ChatDisplay
                  session={session}
                  onSendMessage={() => {}}
                  onOpenFile={() => {}}
                  onOpenUrl={() => {}}
                  currentModel="claude-sonnet-4-5"
                  onModelChange={() => {}}
                />
              </TooltipProvider>
            </EscapeInterruptProvider>
          </FocusProvider>
        </AppShellProvider>
      </JotaiProvider>
    </MotionConfig>
  )
}

i18n.init({ lng: 'en', resources: { en: { translation: en } } }).then(() => {
  createRoot(document.getElementById('root')).render(
    <I18nextProvider i18n={i18n}>
      <Harness />
    </I18nextProvider>
  )
  window.__mounted = true
})
`
    // Isolate esbuild in a one-shot Bun child process to avoid shared subprocess pipes under bun test.
    const buildScript = `
import { build } from 'esbuild'
await build({
  stdin: {
    contents: ${JSON.stringify(entryCode)},
    resolveDir: ${JSON.stringify(appShellTestDir)},
    loader: 'tsx',
  },
  bundle: true,
  write: true,
  outfile: ${JSON.stringify(bundlePath)},
  platform: 'browser',
  format: 'iife',
  tsconfig: ${JSON.stringify(tsconfig)},
  loader: {
    '.png': 'empty',
    '.svg': 'empty',
    '.css': 'empty',
    '.ttf': 'empty',
    '.woff': 'empty',
    '.woff2': 'empty',
  },
  plugins: [
    {
      name: 'stub-contexts-and-assets',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /\\?url$/ }, () => ({ path: 'stub-url', namespace: 'stub' }))
        pluginBuild.onResolve({ filter: /^@\\/context\\/ThemeContext$/ }, () => ({ path: 'stub-theme', namespace: 'stub' }))
        pluginBuild.onResolve({ filter: /^@\\/contexts\\/NavigationContext$/ }, () => ({ path: 'stub-nav', namespace: 'stub' }))
        pluginBuild.onLoad({ filter: /^stub-url$/, namespace: 'stub' }, () => ({
          contents: "export default ''",
          loader: 'js',
        }))
        pluginBuild.onLoad({ filter: /^stub-theme$/, namespace: 'stub' }, () => ({
          contents: "export function useTheme() { return { isDark: false, isScenic: false, theme: {}, defaultTheme: {}, shikiTheme: 'github-light', shikiConfig: {}, presetTheme: null } }",
          loader: 'js',
        }))
        pluginBuild.onLoad({ filter: /^stub-nav$/, namespace: 'stub' }, () => ({
          contents: "export function useNavigationActions() { return { navigate: () => {} } }",
          loader: 'js',
        }))
      },
    },
  ],
})
`
    const bundle = Bun.spawnSync([process.execPath, '-e', buildScript], {
      cwd: appShellTestDir,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 15_000,
    })
    expect(bundle.exitCode, `esbuild ${bundle.signalCode ?? ''}\n${bundle.stderr.toString()}`).toBe(0)
    const bundleCode = readFileSync(bundlePath, 'utf-8')

    const checks = `async () => {
      const indicator = () => document.querySelector('[data-testid="processing-indicator"]');
      const announced = () => indicator()?.querySelector(':scope > [role="status"]')?.textContent ?? null;
      const visible = () => [...(indicator()?.querySelectorAll('[aria-hidden="true"]') ?? [])]
        .map(row => row.textContent).join(' | ');
      const wait = async (test, label) => {
        for (let i = 0; i < 200; i++) {
          if (test()) return;
          await window.__pause(25);
        }
        throw new Error('Timeout waiting for ' + label + '; visible: ' + visible() + '; announced: ' + announced());
      };
      const shows = async (text) => {
        await wait(() => visible().includes(text), text);
        return visible();
      };
      const set = async (patch) => {
        const before = window.__commitCount || 0;
        window.__setSession(session => ({ ...session, ...patch }));
        await wait(() => (window.__commitCount || 0) > before, 'react commit');
        await window.__pause(30);
      };
      const start = window.__now();
      const activity = (patch = {}) => ({
        observedAt: window.__now(),
        turnStartedAt: start,
        silentSince: start,
        model: { phase: 'waiting', startedAt: start, hasOutput: false },
        tools: [],
        ...patch,
      });
      const out = {};

      await wait(() => window.__mounted && indicator() && document.body.textContent.includes('hello'), 'initial mount');
      out.unreported = await shows('Working');

      await set({ turnActivity: activity() });
      await shows('Waiting for the model');
      await window.__advanceTime(8_000);
      out.waiting = await shows('8s');
      await window.__advanceTime(22_000);
      out.slow = await shows('responding slowly');
      out.slowAnnounced = announced();
      await window.__advanceTime(60_000);
      out.verySlow = await shows('switch models');

      await set({ turnActivity: activity({
        silentSince: window.__now() + 5_000,
        retry: { attempt: 1, maxAttempts: 3, resumesAt: window.__now() + 5_000 },
      }) });
      out.retry = await shows('Retrying in 5s');
      out.retryAnnounced = announced();
      await window.__advanceTime(2_000);
      out.retryLater = await shows('Retrying in 3s');
      const replying = window.__now();
      await set({ turnActivity: activity({
        silentSince: replying,
        model: { phase: 'responding', startedAt: replying, hasOutput: true },
      }) });
      await shows('Replying');
      await wait(() => !visible().includes('Retrying'), 'retry text to leave');
      out.recovered = visible();
      out.recoveredAnnounced = announced();

      // A step that lasts less than a second gives way to the latest one.
      await window.__advanceTime(500);
      const toolStart = window.__now();
      await set({ turnActivity: activity({
        silentSince: toolStart,
        tools: [
          { id: 'a', name: 'Bash', startedAt: toolStart, lastOutputAt: toolStart },
          { id: 'b', name: 'Read', startedAt: toolStart, lastOutputAt: toolStart },
        ],
      }) });
      out.held = announced();
      await window.__advanceTime(500);
      await shows('Running a command');
      out.released = announced();
      await window.__advanceTime(64_500);
      out.command = await shows('1m 05s');

      // Leaving and returning mounts a new indicator. Its timers must not restart.
      const running = {};
      await new Promise(done => window.__setSession(session => {
        Object.assign(running, session);
        done();
        return { ...session, id: 'session-2', turnActivity: undefined, isProcessing: false };
      }));
      await wait(() => !indicator(), 'indicator of the idle session to leave');
      await window.__advanceTime(10_000);
      await set(running);
      out.returned = await shows('Running a command');

      const subtaskStart = window.__now();
      const subtask = (step, currentTool) => set({ turnActivity: activity({
        silentSince: subtaskStart,
        tools: [
          { id: 'c', name: 'subagent', startedAt: subtaskStart, lastOutputAt: subtaskStart, subtask: { step, currentTool, filesWritten: 3 } },
          { id: 'd', name: 'subagent', startedAt: subtaskStart, lastOutputAt: subtaskStart },
        ],
      }) });
      await subtask(6, 'Bash');
      await window.__advanceTime(4_000);
      out.subtask = await shows('Subtask running');
      await subtask(7);
      out.subtaskNext = await shows('Step 7');
      out.subtaskAnnounced = announced();

      await set({ isProcessing: false, turnActivity: activity({ stoppingSince: window.__now() }) });
      await shows('Stopping');
      out.stopping = announced();
      await set({ turnActivity: undefined });
      out.settled = indicator() === null;
      return out;
    }`

    const script = join(dir, 'run.cjs')
    await writeFile(script, `
const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))});
app.whenReady().then(async () => {
const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
await win.loadURL('data:text/html,' + encodeURIComponent('<!DOCTYPE html><html><body><div id="root"></div></body></html>'));
await win.webContents.executeJavaScript(${JSON.stringify(bundleCode)});
const out = await win.webContents.executeJavaScript(${JSON.stringify(`(${checks})()`)});
console.log('RESULT:' + JSON.stringify(out));
app.quit();
}).catch(error => { console.error(error); app.exit(1); });
    `)

    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    // Other suites mock electron globally; resolve its binary in a fresh Bun process.
    const binary = Bun.spawnSync([process.execPath, '-e', "process.stdout.write(require('electron'))"])
    expect(binary.exitCode, binary.stderr.toString()).toBe(0)
    const child = Bun.spawn([binary.stdout.toString(), ...LINUX_CI_SANDBOX_ARGS, script], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const timer = setTimeout(() => child.kill(), 45_000)
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    clearTimeout(timer)
    expect(exit, stderr).toBe(0)
    const result = JSON.parse(stdout.split('RESULT:')[1]!.trim())
    expect(result).toEqual({
      unreported: 'Working',
      waiting: 'Waiting for the model· 8s',
      slow: 'Waiting for the model· 30s | The model is responding slowly. Still waiting.',
      // Screen readers hear the step and the hint, never a running time.
      slowAnnounced: 'Waiting for the modelThe model is responding slowly. Still waiting.',
      verySlow: 'Waiting for the model· 1m 30s | The model is responding very slowly. Keep waiting, or stop and switch models.',
      retry: 'Model request failed. Retrying in 5s (1/3)· 1m 30s this turn',
      retryAnnounced: 'Model request failed. Retrying soon (1/3)',
      retryLater: 'Model request failed. Retrying in 3s (1/3)· 1m 32s this turn',
      recovered: 'Replying· 1m 32s this turn',
      recoveredAnnounced: 'Replying',
      held: 'Replying',
      released: 'Running a command',
      command: 'Running a command· 1m 05s· +1 more· 2m 37s this turn',
      returned: 'Running a command· 1m 15s· +1 more· 2m 47s this turn',
      subtask: 'Subtask running· Step 6 · Bash · 3 files written· 4s· +1 more· 2m 51s this turn',
      subtaskNext: 'Subtask running· Step 7 · 3 files written· 4s· +1 more· 2m 51s this turn',
      // Progress inside the subtask is not a new state.
      subtaskAnnounced: 'Subtask running',
      stopping: 'Stopping',
      settled: true,
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 50_000)
