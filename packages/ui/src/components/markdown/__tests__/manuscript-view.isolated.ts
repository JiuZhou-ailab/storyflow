// input: Bundled editor and its actual stylesheet in a hidden Electron window
// output: Regression checks for narrow panes and file switches across asynchronous loads
// pos: Runs separately from headless TipTap tests
import { expect, it } from 'bun:test'
import { buildSync } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

it('keeps the manuscript accessible and restores the loaded chapter', () => {
  const dir = mkdtempSync(join(tmpdir(), 'manuscript-'))
  try {
    buildSync({
      entryPoints: [join(import.meta.dirname, 'manuscript-view.probe.tsx')],
      bundle: true, minify: true, globalName: 'manuscript', outfile: join(dir, 'view.js'),
      loader: { '.woff': 'empty', '.woff2': 'empty', '.ttf': 'empty' },
    })
    writeFileSync(join(dir, 'index.html'), `
      <meta charset="utf-8"><link rel="stylesheet" href="view.css">
      <style>* { box-sizing: border-box } .tiptap-editor { height: 400px }</style>
      <script src="view.js"></script>`)
    const script = join(dir, 'main.cjs')
    writeFileSync(script, `
      const { app, BrowserWindow } = require('electron')
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
        await win.loadFile(require('path').join(__dirname, 'index.html'))
        console.log(JSON.stringify(await win.webContents.executeJavaScript('manuscript.probe()')))
        app.exit()
      }).catch(error => { console.error(error); app.exit(1) })
    `)
    const args = process.platform === 'linux' ? ['--no-sandbox'] : []
    const result = spawnSync(require('electron') as string, [...args, script, `--user-data-dir=${dir}/profile`], {
      encoding: 'utf8', timeout: 45000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1)!)).toEqual({
      undoVisible: true, toolbarOverflowX: 'auto', toolbarScrollable: true,
      narrow: true, wide: true, role: 'textbox', multiline: 'true',
      other: ['人物.md', 0, 1], restored: ['第一章.md', 3000, 703],
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 60000)
