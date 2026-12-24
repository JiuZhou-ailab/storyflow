// input: The TipTap editor, mounted in an offline Electron renderer
// output: Browser-only checks for asynchronous paste, HTML parsing and search selection
// pos: Run from the repo root with bunx electron e2e/core/manuscript-editor.cjs
const { app, BrowserWindow } = require('electron')
const { buildSync } = require('esbuild')
const assert = require('node:assert/strict')

async function run() {
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
  await win.loadURL('about:blank')
  const { outputFiles } = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import { TiptapMarkdownEditor } from './packages/ui/src/components/markdown/TiptapMarkdownEditor'
        // about:blank has no secure origin. Search needs a unique marker per request.
        let marker = 0
        crypto.randomUUID ??= () => 'test' + ++marker
        const root = createRoot(document.body.appendChild(document.createElement('div')))
        const ref = React.createRef()
        window.snapshot = () => ref.current.getMarkdownSnapshot()
        window.openFile = async (path, content, query) => {
          window.changes = 0
          window.hit = null
          root.render(<TiptapMarkdownEditor ref={ref} contentIdentity={path} content={content}
            editable={!query} onDocumentChanged={() => window.changes++}
            searchTarget={query && { requestId: path, query, snippet: '', lineNumber: 1 }}
            onSearchLocation={location => window.hit = location.status} />)
          for (let frame = 0; frame < 120; frame++) {
            await new Promise(requestAnimationFrame)
            if (document.querySelector('[data-editor-synced-path]')?.dataset.editorSyncedPath === path) return
          }
          throw Error('Editor did not load ' + path)
        }
      `,
    },
    bundle: true, write: false, minify: true, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const evaluate = code => win.webContents.executeJavaScript(code)
  await evaluate(outputFiles[0].text)
  const open = (...args) => evaluate(`openFile(...${JSON.stringify(args)})`)

  const money = '¤5 $5 `$6` [价格](https://example.org/$7)'
  await open('money', money)
  assert.equal(await evaluate('snapshot()'), money)
  assert.equal(await evaluate("document.querySelector('.ProseMirror').textContent"), '¤5 $5 $6 价格')
  assert.equal(await evaluate("document.querySelector('.ProseMirror a').getAttribute('href')"), 'https://example.org/$7')

  for (const tag of ['<a name="x"></a>', '<span id="x"></span>', '<b></b>']) {
    const source = tag + '\n\n正文'
    await open(tag, source)
    assert.equal(await evaluate('snapshot()'), source)
  }

  await open('A', '甲')
  await evaluate(`(() => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File(['png'], 'a.png', { type: 'image/png' }))
    const Image = window.Image
    window.Image = class {
      set src(value) {
        window.Image = Image
        window.finishPaste = async () => {
          this.onerror()
          await new Promise(requestAnimationFrame)
        }
      }
    }
    document.querySelector('.ProseMirror').dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true }))
  })()`)
  await evaluate(`(async () => {
    for (let frame = 0; frame < 120 && !window.finishPaste; frame++) await new Promise(requestAnimationFrame)
    if (!window.finishPaste) throw Error('Paste did not start')
  })()`)
  await open('B', '乙')
  await evaluate('finishPaste()')
  assert.deepEqual(await evaluate('[snapshot(), changes]'), ['乙', 0])

  for (const [path, source, query, expected] of [
    ['amount', '¤5 花了$5，剩下$三块', '$5', 'located'],
    ['comment', '正文 <!-- note -->', '正文', 'located'],
    ['footnote', '正文[^1]\n\n[^1]: note', '正文', 'located'],
    ['hidden', '正文 <!-- note -->', 'note', 'not-visible'],
    ['image', '文中 ![图](a.png) 图尾', '图尾', 'located'],
  ]) {
    await open(path, source, query)
    assert.equal(await evaluate('hit'), expected, path)
    if (expected === 'located') {
      await evaluate('new Promise(requestAnimationFrame)')
      assert.equal(await evaluate('getSelection().toString()'), query)
    }
  }
}

app.whenReady().then(run).then(() => app.exit(0), error => {
  console.error(error)
  app.exit(1)
})
