import { expect, it } from 'bun:test'
import { buildSync } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

it('keeps menu actions separate from row clicks and fits filtered results', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-tree-'))
  try {
    const bundle = buildSync({
      entryPoints: [join(import.meta.dirname, 'workspace-file-tree.probe.tsx')],
      bundle: true, minify: true, write: false, globalName: 'treeProbe',
    }).outputFiles[0].text
    const script = join(dir, 'main.cjs')
    writeFileSync(script, `
      const { app, BrowserWindow } = require('electron')
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
        await win.loadURL('about:blank')
        const result = await win.webContents.executeJavaScript(${JSON.stringify(bundle + '\ntreeProbe.probe()')})
        console.log(JSON.stringify(result))
        app.exit()
      }).catch(error => { console.error(error); app.exit(1) })
    `)
    const args = process.platform === 'linux' ? ['--no-sandbox'] : []
    const result = spawnSync(require('electron') as string, [...args, script, `--user-data-dir=${dir}/profile`], {
      encoding: 'utf8', timeout: 45000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1)!)).toEqual({
      events: ['delete', '第二章 相遇.md'], cleared: true, selection: 2, height: 14 * 30, empty: 'fileViewer.noMatchingFiles',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 50000)
