// input: The real toolbar and blank page entries of browser windows, bundled locales and a stubbed preload bridge
// output: Checks that button names, menu entries and the blank page are translated in every language
// pos: Renderer integration test for the app's own pages inside standalone browser windows

import { expect, test } from 'bun:test'
import { build } from 'esbuild'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { LOCALE_REGISTRY } from '@craft-agent/shared/i18n'

const renderer = resolve(import.meta.dir, '..')
const languages = JSON.stringify(Object.keys(LOCALE_REGISTRY))
const expected = (keys: string[]) => Object.fromEntries(Object.entries(LOCALE_REGISTRY).map(([code, { messages }]) =>
  [code, keys.map(key => (messages as Record<string, string>)[key])]))

/** Mounts an entry in Electron after `stub` has run, then returns what `probe` reads from the page. */
async function runPage(entry: string, stub: string, probe: string): Promise<unknown> {
  const bundle = await build({
    entryPoints: [join(renderer, entry)],
    bundle: true, write: false, jsx: 'automatic', outdir: 'out',
    alias: { '@': renderer },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' },
    // The package root also exports PDF and Markdown viewers that only Vite can bundle.
    plugins: [{
      name: 'browser-components-only',
      setup(builder) {
        builder.onResolve({ filter: /^@craft-agent\/ui$/ }, args => ({ path: args.path, namespace: 'components' }))
        builder.onLoad({ filter: /.*/, namespace: 'components' }, () => ({
          resolveDir: resolve(renderer, '../../../../packages/ui/src/components'),
          contents: "export * from './ui/BrowserControls'; export * from './ui/BrowserEmptyStateCard'; export * from './tooltip'",
        }))
      },
    }],
  })
  const dir = await mkdtemp(join(tmpdir(), 'browser-window-'))
  try {
    await writeFile(join(dir, 'index.html'), '<div id="root"></div>')
    const script = join(dir, 'run.cjs')
    await writeFile(script, `
      const { app, BrowserWindow } = require('electron')
      app.dock?.hide()
      app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))})
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
        await win.loadFile(${JSON.stringify(join(dir, 'index.html'))})
        await win.webContents.executeJavaScript(${JSON.stringify(stub + '\n;0')})
        await win.webContents.executeJavaScript(${JSON.stringify(bundle.outputFiles[0]!.text + '\n;0')})
        console.log('RESULT ' + JSON.stringify(await win.webContents.executeJavaScript(${JSON.stringify(probe)})))
        app.quit()
      }).catch(error => { console.error(error); app.exit(1) })
    `)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const result = Bun.spawnSync([require('electron') as string, ...(process.platform === 'linux' ? ['--no-sandbox'] : []), script], { env, timeout: 30000 })
    const output = result.stdout.toString()
    expect(result.exitCode, output + result.stderr.toString()).toBe(0)
    return JSON.parse(output.match(/^RESULT (.*)$/m)![1]!)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('names toolbar buttons and the window menu in every supported language', async () => {
  // The bridge is stubbed first because the entry mounts as soon as it is evaluated.
  const result = await runPage('browser-toolbar.tsx', `window.browserToolbar = {
    setMenuGeometry: async () => {}, onThemeColor: () => () => {}, onForceCloseMenu: () => () => {},
    onStateUpdate: push => { window.pushState = push; return () => {} },
  }`, `(async () => {
    const labels = () => [...document.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))
    const read = async (language, isLoading) => {
      window.pushState({ url: 'about:blank', title: '', isLoading, canGoBack: true, canGoForward: true, themeColor: null, language })
      await new Promise(done => setTimeout(done, 50))
      return labels()
    }
    for (let i = 0; i < 200 && !(window.pushState && labels().length); i++) await new Promise(done => setTimeout(done, 20))
    // The menu stays open, so its entries have to follow the language too.
    document.querySelector('[aria-haspopup="menu"]').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    const result = {}
    for (const language of ${languages}) {
      const [back, forward, reload, options] = await read(language, false)
      const stop = (await read(language, true))[2]
      const menu = [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent.trim())
      result[language] = [back, forward, reload, stop, document.querySelector('input').placeholder, options, ...menu]
    }
    return result
  })()`)
  expect(result).toEqual(expected([
    'common.back', 'common.forward', 'common.reload', 'browser.stopLoading', 'browser.urlPlaceholder',
    'browser.windowOptions', 'browser.hideWindow', 'browser.closeWindowEntirely',
  ]))
}, 40000)

test('translates the blank page in every supported language', async () => {
  const result = await runPage('browser-empty-state.tsx', '', `(async () => {
    const result = {}
    for (const language of ${languages}) {
      // The main process makes the same call.
      window.setAppLanguage?.(language)
      await new Promise(done => setTimeout(done, 50))
      result[language] = [...document.querySelectorAll('h3, p')].map(node => node.textContent.trim())
    }
    return result
  })()`)
  expect(result).toEqual(expected(['browser.readyTitle', 'browser.readyDescription', 'browser.safetyHint']))
}, 40000)
