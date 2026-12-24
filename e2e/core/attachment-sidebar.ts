// input: Built Electron app, isolated project and files outside its tree
// output: Native attachment drops and file tree remounts preserve the unsent draft
// pos: Offline renderer regression for #566
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchApp, evalOn, waitFor, type LaunchedApp } from '../perf/launch'

const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'storyflow-attachment-sidebar-')))
let app: LaunchedApp | undefined
try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], {
    cwd: resolve(import.meta.dirname, '../..'),
  })
  const { workspaces } = JSON.parse(readFileSync(join(fixture, 'config.json'), 'utf8'))
  app = await launchApp(fixture)
  const live = app
  const editor = `document.querySelector('[contenteditable="true"]')`
  const tree = `document.querySelector('[data-panel-role="directory"] [role="treeitem"]')`
  const expand = `document.querySelector('button[aria-label="展开右侧栏"]')`
  const collapse = `document.querySelector('button[aria-label="收起右侧栏"]')`
  await waitFor(live, `window.electronAPI && document.querySelector('[data-tutorial="activity-profile"]')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b => /继续使用|Continue/.test(b.textContent))?.click()`)
  const id = JSON.stringify(workspaces[0].id)
  await evalOn(live, `window.electronAPI.switchWorkspace(${id})`)
  await evalOn(live, `location.search = new URLSearchParams({ workspaceId: ${id}, ws: ${id}, route: 'writing' })`)
  await waitFor(live, `(${expand} || ${tree}) && ${editor} && !document.querySelector('.z-splash')`)
  await evalOn(live, `${expand}?.click()`)
  await waitFor(live, tree)
  await evalOn(live, `${editor}.focus()`)
  await live.cdp.send('Input.insertText', { text: 'unsent draft' }, live.sid)
  const draft = `${editor}?.textContent.includes('unsent draft')`
  await waitFor(live, draft, 5000)

  async function dropFiles(target: string, names: string[], cancel = false, outerHint?: string) {
    const files = names.map(name => {
      const path = join(fixture, name)
      writeFileSync(path, name)
      return path
    })
    const point = await evalOn<{ x: number; y: number }>(live, `(() => {
      const r = ${target}.getBoundingClientRect()
      // The dialog's top padding, left of the centered drag handle.
      if (${!!outerHint}) return { x: r.left + r.width / 4, y: r.top + 8 }
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    const data = { items: [], files, dragOperationsMask: 1 }
    const drag = (type: string, position = point) =>
      live.cdp.send('Input.dispatchDragEvent', { type, ...position, data }, live.sid)
    await drag('dragEnter')
    await drag('dragOver')
    if (outerHint) await waitFor(live, outerHint, 5000)
    if (cancel) {
      // CDP dragCancel alone does not dispatch dragleave in Electron.
      await drag('dragOver', { x: -10, y: -10 })
      await drag('dragCancel')
    } else {
      await drag('drop')
    }
  }

  const attached: string[] = []
  for (const { names, cancel } of [
    { names: ['a.txt', 'b.txt'], cancel: false },
    { names: ['c.txt'], cancel: false },
    { names: ['cancel.txt'], cancel: true },
  ]) {
    await dropFiles(editor, names, cancel)
    if (!cancel) attached.push(...names)
    for (const name of attached) await waitFor(live, `document.querySelector('[title="${name}"]')`, 5000)
    await evalOn(live, `${collapse}.click()`)
    await waitFor(live, `${expand} && !${tree}`, 5000)
    await evalOn(live, `${expand}.click()`)
    await waitFor(live, tree, 5000)
    assert.ok(await evalOn(live, draft))
    for (const name of attached) assert.ok(await evalOn(live, `!!document.querySelector('[title="${name}"]')`))
    assert.equal(await evalOn(live, `!!document.querySelector('[title="cancel.txt"]')`), false)
  }

  // Unmount the tree so React DnD cannot prevent the default drop on our behalf.
  await evalOn(live, `${collapse}.click()`)
  await waitFor(live, `${expand} && !${tree}`, 5000)

  const dialogEditor = `document.querySelector('[role="dialog"] [contenteditable="true"]')`
  async function dropInDialog(name: string, outerHint: string) {
    await waitFor(live, dialogEditor, 5000)
    // Keep the event from capture so we can check it even if the panel stops propagation.
    await evalOn(live, `window.addEventListener('drop', e => { window.dialogDrop = e }, { capture: true, once: true })`)
    const dialog = `document.querySelector('[role="dialog"]')`
    await dropFiles(dialog, ['blank-' + name], false, outerHint)
    assert.equal(await evalOn(live, 'window.dialogDrop.defaultPrevented'), true, name)
    await waitFor(live, `!(${outerHint})`, 5000)
    await dropFiles(dialogEditor, [name])
    await waitFor(live, `document.querySelector('[role="dialog"] [title="${name}"]')`, 5000)
    assert.equal(await evalOn(live, `document.querySelectorAll('[title="blank-${name}"]').length`), 0)
  }

  await evalOn(live, `${editor}.focus()`)
  await live.cdp.send('Input.insertText', { text: ' #probezzz' }, live.sid)
  await waitFor(live, `document.body.innerText.includes('Add New Label')`, 5000)
  for (const type of ['keyDown', 'keyUp']) {
    await live.cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, live.sid)
  }
  await dropInDialog('label.txt', `${editor}.closest('.ring-2.ring-foreground')`)
  const labelCopies = await evalOn(live, `document.querySelectorAll('[title="label.txt"]').length`)

  await evalOn(live, `location.search = new URLSearchParams({ workspaceId: ${id}, ws: ${id}, route: 'sources' })`)
  const addSource = `document.querySelector('[data-tutorial="add-source-button"]')`
  await waitFor(live, `${addSource} && !document.querySelector('.z-splash')`)
  const sources = `window.electronAPI.getSources(${id}).then(items => items.map(item => item.config.slug))`
  const before = await evalOn(live, sources)
  await evalOn(live, `${addSource}.click()`)
  await dropInDialog('source.txt', `document.body.innerText.includes('松开以添加本地数据源')`)
  assert.deepEqual({ labelCopies, sources: await evalOn(live, sources) }, { labelCopies: 1, sources: before })
} finally {
  await app?.close()
  rmSync(fixture, { recursive: true, force: true })
}
