// input: Real InputContainer in a hidden Electron window with compact mode and a toggled turn
// output: Guards the compact collapse animation and the restored height after a turn, including content edits (#720)
// pos: Integration test for the compact composer collapse/expand height sync

import { expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer boundaries, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []

// A plain hidden window renders about one frame per second under Xvfb. Offscreen rendering keeps a real frame rate.
const OFFSCREEN = process.platform === 'linux'

// Stylesheets are not bundled. These utilities decide what the composer clips and measures.
const LAYOUT_CSS = `
  body { margin: 0 }
  .relative { position: relative } .absolute { position: absolute } .inset-0 { inset: 0 }
  .bottom-0 { bottom: 0 } .left-0 { left: 0 } .right-0 { right: 0 }
  .overflow-hidden { overflow: hidden } .whitespace-pre-wrap { white-space: pre-wrap }
`

it('collapses during a turn and restores the current content height afterwards in compact mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'composer-compact-height-'))
  try {
    const bundlePath = join(dir, 'bundle.js')
    const testDir = import.meta.dir
    const tsconfig = resolve(testDir, '../../../../../tsconfig.json')
    const entryCode = `
import React from 'react'
import { flushSync } from 'react-dom'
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

window.__heightDeltas = []

function Harness() {
  const [state, setState] = React.useState({ isProcessing: false, text: 'one' })
  // Returns once the update and the effects it triggers are committed.
  window.__update = (next) => flushSync(() => setState((prev) => ({ ...prev, ...next })))
  return (
    <FocusProvider>
      <EscapeInterruptProvider>
        <TooltipProvider>
          <InputContainer
            compactMode
            isProcessing={state.isProcessing}
            inputValue={state.text}
            onInputChange={() => {}}
            onAnimatedHeightChange={(delta) => window.__heightDeltas.push(delta)}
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
      const pause = (ms) => new Promise(r => setTimeout(r, ms));
      const frame = () => new Promise(r => requestAnimationFrame(r));
      const container = () => document.querySelector('.input-container');
      const editor = () => container()?.querySelector('[contenteditable]');
      const containerHeight = () => container().getBoundingClientRect().height;
      const contentHeight = () => container().firstElementChild.getBoundingClientRect().height;
      const look = () => ({ container: Math.round(containerHeight()), content: Math.round(contentHeight()) });
      const deadline = (label) => {
        const end = performance.now() + 20_000;
        return () => {
          if (performance.now() > end) throw new Error('Timeout waiting for ' + label + ': ' + JSON.stringify(container() && look()));
        };
      };
      // ResizeObserver reports and animation steps only happen in rendered frames, and a busy
      // runner may render none for a long time. Settled means consecutive frames changed nothing.
      const settle = async (label) => {
        const check = deadline(label);
        let previous = '';
        for (let unchanged = 0; unchanged < 10;) {
          check();
          await frame();
          await pause(0); // let React commit what this frame reported
          const current = containerHeight() + '/' + contentHeight();
          unchanged = current === previous ? unchanged + 1 : 0;
          previous = current;
        }
        return look();
      };
      const update = window.__update;
      const out = {};

      const mounted = deadline('initial mount');
      while (!editor()) { mounted(); await pause(25); }
      out.idle = await settle('idle');

      // A turn collapses the composer to the bottom bar over several frames.
      window.__heightDeltas.length = 0;
      update({ isProcessing: true });
      out.collapseAppliedAtOnce = window.__heightDeltas.length > 0;
      out.collapsed = await settle('collapsed');

      // The turn ends with unchanged content: the editor must come back at its full height.
      window.__heightDeltas.length = 0;
      update({ isProcessing: false });
      out.expandAppliedAtOnce = window.__heightDeltas.length > 0;
      out.restored = await settle('restored');
      const box = editor().getBoundingClientRect();
      const frameBox = container().getBoundingClientRect();
      out.editorVisible = box.height > 0 && box.top >= frameBox.top && box.bottom <= frameBox.bottom;

      // The content grows, then shrinks, while the turn is still running.
      update({ isProcessing: true });
      await settle('second turn');
      update({ text: 'one\\ntwo\\nthree\\nfour' });
      out.grownDuringTurn = await settle('grown during the turn');
      update({ isProcessing: false });
      out.restoredGrown = await settle('restored after growing');

      update({ isProcessing: true });
      await settle('third turn');
      update({ text: 'one\\ntwo' });
      out.shrunkDuringTurn = await settle('shrunk during the turn');
      update({ isProcessing: false });
      out.restoredShrunk = await settle('restored after shrinking');

      // The content changes in the same update that ends the turn.
      update({ isProcessing: true });
      await settle('fourth turn');
      update({ isProcessing: false, text: 'one\\ntwo\\nthree\\nfour' });
      out.endedGrown = await settle('ended with taller content');
      update({ isProcessing: true });
      await settle('fifth turn');
      update({ isProcessing: false, text: 'one' });
      out.endedShrunk = await settle('ended with shorter content');

      // The user keeps adding lines right after the turn. Lines reported inside the container's 350ms
      // animation window start 250ms animations; the last line lands after it closed, while one still
      // runs. One line per rendered frame keeps that overlap on slow runners.
      update({ isProcessing: true });
      await settle('sixth turn');
      update({ isProcessing: false });
      const ended = performance.now();
      await pause(200);
      let typed = 'one';
      for (let last = false; !last;) {
        last = performance.now() - ended > 380;
        typed += '\\nmore';
        update({ text: typed });
        await frame();
      }
      out.typedAfterEnd = await settle('typed after the turn');

      return out;
    }`

    const script = join(dir, 'run.cjs')
    await writeFile(script, `
const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))});
app.whenReady().then(async () => {
const win = new BrowserWindow({ show: false, width: 360, height: 720, webPreferences: { sandbox: true, offscreen: ${OFFSCREEN} } });
await win.loadURL('data:text/html,' + encodeURIComponent(${JSON.stringify(`<!DOCTYPE html><html><head><style>${LAYOUT_CSS}</style></head><body><div id="root"></div></body></html>`)}));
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
    const collapsed = result.collapsed.container
    const full = (state: { container: number, content: number }) => {
      expect(state.container).toBe(state.content)
      return state.content
    }

    const idle = full(result.idle)
    // Collapsed during the turn: only the bottom bar stays visible, reached through an animation.
    expect(collapsed).toBeLessThan(idle)
    expect(result.collapsed.content).toBe(idle)
    expect(result.collapseAppliedAtOnce).toBe(false)
    // Turn end and stop restore the whole composer.
    expect(full(result.restored)).toBe(idle)
    expect(result.expandAppliedAtOnce).toBe(false)
    expect(result.editorVisible).toBe(true)

    // Content that changes during the turn stays collapsed, and the turn end shows its new height.
    expect(result.grownDuringTurn.container).toBe(collapsed)
    expect(result.grownDuringTurn.content).toBeGreaterThan(idle)
    expect(full(result.restoredGrown)).toBe(result.grownDuringTurn.content)
    expect(result.shrunkDuringTurn.container).toBe(collapsed)
    expect(result.shrunkDuringTurn.content).toBeLessThan(result.grownDuringTurn.content)
    expect(full(result.restoredShrunk)).toBe(result.shrunkDuringTurn.content)

    expect(full(result.endedGrown)).toBe(result.grownDuringTurn.content)
    expect(full(result.endedShrunk)).toBe(idle)
    // An animation still running towards an older height must not overwrite the latest one.
    expect(full(result.typedAfterEnd)).toBeGreaterThan(idle)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 120_000)
