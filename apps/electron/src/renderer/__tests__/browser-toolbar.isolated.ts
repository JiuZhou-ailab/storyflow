// input: The real browser window toolbar entry, bundled locales and a stubbed preload bridge
// output: Checks that button names are translated in every language and follow the app language
// pos: Renderer integration test for the page shown above standalone browser windows

import { expect, test } from 'bun:test'
import { build } from 'esbuild'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { LOCALE_REGISTRY } from '@craft-agent/shared/i18n'

const renderer = resolve(import.meta.dir, '..')
const expected = Object.fromEntries(Object.entries(LOCALE_REGISTRY).map(([code, { messages }]) => {
  const text = messages as Record<string, string>
  return [code, ['common.back', 'common.forward', 'common.reload', 'browser.stopLoading', 'browser.urlPlaceholder'].map(key => text[key])]
}))

// Runs in the page. The bridge is stubbed first because the entry mounts as soon as it is evaluated.
const probe = `(async () => {
  const labels = () => [...document.querySelectorAll('button')].slice(0, 3).map(button => button.getAttribute('aria-label'))
  const read = async (language, isLoading) => {
    window.pushState({ url: 'about:blank', title: '', isLoading, canGoBack: true, canGoForward: true, themeColor: null, language })
    await new Promise(done => setTimeout(done, 50))
    return labels()
  }
  for (let i = 0; i < 200 && !(window.pushState && labels().length); i++) await new Promise(done => setTimeout(done, 20))
  const result = {}
  for (const language of ${JSON.stringify(Object.keys(expected))}) {
    const [back, forward, reload] = await read(language, false)
    const stop = (await read(language, true))[2]
    result[language] = [back, forward, reload, stop, document.querySelector('input').placeholder]
  }
  return result
})()`

test('names toolbar buttons in every supported language', async () => {
  const bundle = await build({
    entryPoints: [join(renderer, 'browser-toolbar.tsx')],
    bundle: true, write: false, jsx: 'automatic', outdir: 'out',
    alias: { '@': renderer },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' },
    // The package root also exports PDF and Markdown viewers that only Vite can bundle.
    plugins: [{
      name: 'toolbar-controls-only',
      setup(builder) {
        builder.onResolve({ filter: /^@craft-agent\/ui$/ }, args => ({ path: args.path, namespace: 'controls' }))
        builder.onLoad({ filter: /.*/, namespace: 'controls' }, () => ({
          resolveDir: resolve(renderer, '../../../../packages/ui/src/components'),
          contents: "export * from './ui/BrowserControls'; export * from './tooltip'",
        }))
      },
    }],
  })
  const dir = await mkdtemp(join(tmpdir(), 'browser-toolbar-'))
  try {
    await writeFile(join(dir, 'index.html'), '<div id="root"></div>')
    const script = join(dir, 'run.cjs')
    const stub = `window.browserToolbar = {
      setMenuGeometry: async () => {}, onThemeColor: () => () => {}, onForceCloseMenu: () => () => {},
      onStateUpdate: push => { window.pushState = push; return () => {} },
    }; 0`
    await writeFile(script, `
      const { app, BrowserWindow } = require('electron')
      app.dock?.hide()
      app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))})
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
        await win.loadFile(${JSON.stringify(join(dir, 'index.html'))})
        await win.webContents.executeJavaScript(${JSON.stringify(stub)})
        await win.webContents.executeJavaScript(${JSON.stringify(bundle.outputFiles[0]!.text + '\n;0')})
        console.log('LABELS ' + JSON.stringify(await win.webContents.executeJavaScript(${JSON.stringify(probe)})))
        app.quit()
      }).catch(error => { console.error(error); app.exit(1) })
    `)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const result = Bun.spawnSync([require('electron') as string, ...(process.platform === 'linux' ? ['--no-sandbox'] : []), script], { env, timeout: 30000 })
    const output = result.stdout.toString()
    expect(result.exitCode, output + result.stderr.toString()).toBe(0)
    expect(JSON.parse(output.match(/^LABELS (.*)$/m)![1]!)).toEqual(expected)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 40000)
