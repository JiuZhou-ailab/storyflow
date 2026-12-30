// input: Real InputContainer in a hidden Electron window with compact mode and a toggled turn
// output: Guards that a finished turn, stop or failure restores the full composer height (#720)
// pos: Integration test for the compact composer collapse/expand height sync

import { expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer boundaries, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []

it('restores the full composer height after the turn ends in compact mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'composer-compact-height-'))
  try {
    const bundlePath = join(dir, 'bundle.js')
    const testDir = import.meta.dir
    const tsconfig = resolve(testDir, '../../../../../tsconfig.json')
    const entryCode = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import i18n from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { Provider as JotaiProvider } from 'jotai'
import en from '@craft-agent/shared/i18n/locales/en.json'
import { TooltipProvider } from '@craft-agent/ui'
import { FocusProvider } from '@/context/FocusContext'
import { EscapeInterruptProvider } from '@/context/EscapeInterruptContext'
import { InputContainer } from '../input/InputContainer'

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

window.electronAPI = new Proxy({
  readPreferences: async () => ({ content: '{}' }),
  writePreferences: async () => ({}),
  getSendMessageKey: async () => 'enter',
  getAutoCapitalisation: async () => false,
  getSpellCheck: async () => false,
  getFilePath: () => null,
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
  const [state, setState] = React.useState({ isProcessing: false, queued: '' })
  window.__setTurn = setState
  return (
    <FocusProvider>
      <EscapeInterruptProvider>
        <TooltipProvider>
          <InputContainer
            compactMode
            isProcessing={state.isProcessing}
            inputValue={state.queued}
            onInputChange={() => {}}
            onSubmit={() => ({ ok: true })}
            onStop={() => {}}
            currentModel="claude-sonnet-4-5"
            onModelChange={() => {}}
          />
        </TooltipProvider>
      </EscapeInterruptProvider>
    </FocusProvider>
  )
}

i18n.init({ lng: 'en', resources: { en: { translation: en } } }).then(() => {
  createRoot(document.getElementById('root')).render(
    <I18nextProvider i18n={i18n}>
      <JotaiProvider>
        <Harness />
      </JotaiProvider>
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
    resolveDir: ${JSON.stringify(testDir)},
    loader: 'tsx',
  },
  bundle: true,
  write: true,
  outfile: ${JSON.stringify(bundlePath)},
  platform: 'browser',
  format: 'iife',
  tsconfig: ${JSON.stringify(tsconfig)},
  // Vite expands import.meta.glob; bundled themes are irrelevant to this check.
  define: { 'import.meta.glob': 'noBundledFiles' },
  banner: { js: 'const noBundledFiles = () => ({})' },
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
      name: 'stub-assets',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /\\?url$/ }, () => ({ path: 'stub-url', namespace: 'stub' }))
        pluginBuild.onLoad({ filter: /^stub-url$/, namespace: 'stub' }, () => ({
          contents: "export default ''",
          loader: 'js',
        }))
      },
    },
  ],
})
`
    const bundle = Bun.spawnSync([process.execPath, '-e', buildScript], {
      cwd: testDir,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    })
    expect(bundle.exitCode, `esbuild ${bundle.signalCode ?? ''}\n${bundle.stderr.toString()}`).toBe(0)
    const bundleCode = readFileSync(bundlePath, 'utf-8')

    const checks = `async () => {
      const realSetTimeout = window.setTimeout.bind(window)
      const pause = (ms = 40) => new Promise(r => realSetTimeout(r, ms))
      const container = () => document.querySelector('.input-container');
      const editor = () => container()?.querySelector('[contenteditable]');
      const height = () => Math.round(container()?.getBoundingClientRect().height ?? 0);
      const natural = () => {
        const layer = container()?.firstElementChild;
        return Math.round(layer?.getBoundingClientRect().height ?? 0);
      };
      const wait = async (test, label) => {
        for (let i = 0; i < 200; i++) {
          if (test()) return;
          await pause(25);
        }
        throw new Error('Timeout waiting for ' + label + '; height=' + height() + ' natural=' + natural());
      };
      const settle = () => pause(600);
      const out = {};

      await wait(() => window.__mounted && container() && editor(), 'initial mount');
      await settle();
      out.idle = height();
      out.natural = natural();
      out.editorVisible = !!editor();

      // Sending a message collapses the composer to the bottom bar.
      window.__setTurn({ isProcessing: true, queued: '' });
      await settle();
      out.collapsed = height();

      // The turn ends: the editor must come back at its full height.
      window.__setTurn({ isProcessing: false, queued: '' });
      await settle();
      out.restored = height();
      out.editorClickable = (() => {
        const box = editor()?.getBoundingClientRect();
        if (!box) return false;
        return box.top >= 0 && box.bottom <= height() + 1;
      })();

      // Text queued during the turn must not keep the composer clipped either.
      window.__setTurn({ isProcessing: true, queued: '' });
      await settle();
      out.recollapsed = height();
      window.__setTurn({ isProcessing: false, queued: 'queued while running' });
      await settle();
      out.afterQueuedText = height();
      out.afterQueuedTextNatural = natural();

      return out;
    }`

    const script = join(dir, 'run.cjs')
    await writeFile(script, `
const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))});
app.whenReady().then(async () => {
const win = new BrowserWindow({ show: false, width: 360, height: 720, webPreferences: { sandbox: true } });
await win.loadURL('data:text/html,' + encodeURIComponent('<!DOCTYPE html><html><body style="margin:0"><div id="root"></div></body></html>'));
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
    const timer = setTimeout(() => child.kill(), 90_000)
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    clearTimeout(timer)
    expect(exit, stderr).toBe(0)
    const result = JSON.parse(stdout.split('RESULT:')[1]!.trim())
    // An idle compact composer shows the editor at its natural height.
    expect(result).toMatchObject({ editorVisible: true })
    expect(result.idle).toBe(result.natural)
    // Collapsed during the turn: only the bottom bar stays visible.
    expect(result.collapsed).toBeLessThan(result.natural)
    // Turn end and stop restore the whole composer.
    expect(result.restored).toBe(result.natural)
    expect(result.editorClickable).toBe(true)
    expect(result.recollapsed).toBeLessThan(result.natural)
    expect(result.afterQueuedText).toBe(result.afterQueuedTextNatural)
    expect(result.afterQueuedText).toBeGreaterThan(result.collapsed)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 120_000)
