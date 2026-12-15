// input: Built Electron app + isolated writing project fixture with 20 chapters
// output: Real-UI E2E acceptance for enhanced tab strip: 12+ tabs active visibility, overflow search, dirty dot, drag reorder, context menu, middle-click, and Cmd/Ctrl+W
// pos: Offline Electron E2E regression for issue #369 item 1

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchApp, evalOn, waitFor, sleep, type LaunchedApp } from '../perf/launch'
import {
  expandWritingChapterDirectoryExpression,
  openWritingChapterExpression,
  writingChapterLabel,
  writingChapterMountedExpression,
  writingDocumentReadyExpression,
} from '../perf/navigation'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const SHOTS_DIR = process.env.CRAFT_E2E_SCREENSHOTS || ''
const fixture = mkdtempSync(join(tmpdir(), 'storyflow-right-tabs-'))
let app: LaunchedApp | undefined

async function saveShot(live: LaunchedApp, filename: string): Promise<void> {
  if (!SHOTS_DIR) return
  mkdirSync(SHOTS_DIR, { recursive: true })
  const shot = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, live.sid) as { data: string }
  writeFileSync(join(SHOTS_DIR, filename), Buffer.from(shot.data, 'base64'))
}

async function openChapterInNewTab(live: LaunchedApp, chapter: number): Promise<void> {
  const label = writingChapterLabel(chapter)
  await evalOn(
    live,
    `if (!document.querySelector('[data-panel-role="directory"]')) document.querySelector('[data-panel-role="writing-file-tabs"] button[aria-label="展开目录"]')?.click()`,
  )
  await waitFor(live, `!!document.querySelector('[data-panel-role="directory"] [role="treeitem"]')`, 5_000, 'Directory panel visible')
  await evalOn(live, expandWritingChapterDirectoryExpression())
  await waitFor(live, writingChapterMountedExpression(chapter), 10_000, `${label} mounted`)
  const opened = await evalOn<boolean>(live, `(() => {
    const panel = document.querySelector('[data-panel-role="directory"]')
    if (!panel) return false
    const target = Array.from(panel.querySelectorAll('[role="treeitem"]'))
      .find((el) => (el.textContent || '').includes(${JSON.stringify(label)}))
    if (!target) return false
    target.scrollIntoView({ block: 'center' })
    target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }))
    return true
  })()`)
  assert.equal(opened, true, `Should double-click ${label} to open in a new tab`)
  await waitFor(live, writingDocumentReadyExpression(chapter), 15_000, `${label} loaded`)
  await waitFor(live, `Array.from(document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]')).some((el) => (el.textContent || '').includes(${JSON.stringify(label)}))`, 5_000, `${label} tab rendered`)
}

async function assertActiveTabVisibleInViewport(live: LaunchedApp, context: string): Promise<void> {
  const geometry = await evalOn<{
    found: boolean
    title: string | null
    tabLeft: number
    tabRight: number
    listLeft: number
    listRight: number
  }>(live, `(() => {
    const list = document.querySelector('[data-panel-role="writing-file-tabs"] [role="tablist"]')
    const active = document.querySelector('[data-panel-role="writing-file-tabs"] [role="tab"][aria-selected="true"]')
    if (!list || !active) return { found: false, title: null, tabLeft: 0, tabRight: 0, listLeft: 0, listRight: 0 }
    const lr = list.getBoundingClientRect()
    const tr = active.getBoundingClientRect()
    return {
      found: true,
      title: active.textContent,
      tabLeft: tr.left,
      tabRight: tr.right,
      listLeft: lr.left,
      listRight: lr.right,
    }
  })()`)
  assert.equal(geometry.found, true, `${context}: active tab must exist`)
  assert.ok(
    geometry.tabLeft >= geometry.listLeft - 2 && geometry.tabRight <= geometry.listRight + 2,
    `${context}: active tab (${geometry.title}) [${geometry.tabLeft}, ${geometry.tabRight}] must remain visible inside tablist [${geometry.listLeft}, ${geometry.listRight}]`,
  )
}

try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.05'], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
  })
  const config = JSON.parse(readFileSync(join(fixture, 'config.json'), 'utf8'))
  const novelWs = config.workspaces[0]
  assert.ok(novelWs, 'Writing project workspace must exist in fixture')

  app = await launchApp(fixture)
  const live = app
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, live.sid)

  await waitFor(live, `window.electronAPI && document.querySelector('[data-tutorial="activity-profile"]')`, 30_000, 'ActivityRail ready')
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b => /继续使用|Continue/.test(b.textContent || ''))?.click()`)
  await evalOn(live, `window.electronAPI.switchWorkspace(${JSON.stringify(novelWs.id)})`)
  await evalOn(live, `(() => { const u = new URL(location.href); u.search = new URLSearchParams({ workspaceId: ${JSON.stringify(novelWs.id)}, ws: ${JSON.stringify(novelWs.id)}, route: 'writing' }).toString(); location.href = u.href })()`)

  await waitFor(live, `!!document.querySelector('button[aria-label="展开右侧栏"], [data-panel-role="directory"]')`, 30_000, 'Writing workspace ready')
  await evalOn(live, `document.querySelector('button[aria-label="展开右侧栏"]')?.click()`)
  await waitFor(live, `!!document.querySelector('[data-panel-role="directory"]')`, 15_000, 'Directory panel open')
  await evalOn(live, expandWritingChapterDirectoryExpression())

  // 1. Open 12 tabs and verify overflow dropdown + active tab always visible
  for (let ch = 1; ch <= 12; ch += 1) {
    await openChapterInNewTab(live, ch)
  }
  const tabCount = await evalOn<number>(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length`)
  assert.equal(tabCount, 12, '12 distinct tabs should be open')

  await waitFor(live, `!!document.querySelector('[data-testid="tab-overflow-trigger"]')`, 5_000, 'Overflow trigger appears when 12 tabs exceed width')
  await assertActiveTabVisibleInViewport(live, 'chapter 12 active')

  // Scroll horizontally all the way left while chapter 12 is active — sticky must keep chapter 12 visible
  await evalOn(live, `(() => { const l = document.querySelector('[data-panel-role="writing-file-tabs"] [role="tablist"]'); if (l) l.scrollLeft = 0 })()`)
  await sleep(100)
  await assertActiveTabVisibleInViewport(live, 'chapter 12 sticky after scrollLeft=0')

  // Open overflow popover, search "005", press Enter -> chapter 5 becomes active and visible
  await evalOn(live, `document.querySelector('[data-testid="tab-overflow-trigger"]').click()`)
  await waitFor(live, `!!document.querySelector('[data-testid="tab-overflow-search"]')`, 5_000, 'Tab overflow search input open')
  await saveShot(live, 'after-01-tabs-overflow-search.png')

  await evalOn(live, `document.querySelector('[data-testid="tab-overflow-search"]').focus()`)
  await live.cdp.send('Input.insertText', { text: '005' }, live.sid)
  await waitFor(live, `document.querySelectorAll('[data-tab-overflow-item]').length === 1`, 3_000, 'Search filters down to chapter 5')
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' }, live.sid)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' }, live.sid)
  await waitFor(live, `document.querySelector('[data-panel-role="writing-file-tabs"] [aria-selected="true"]')?.textContent?.includes('第005章')`, 5_000, 'Chapter 5 activated from search')
  await assertActiveTabVisibleInViewport(live, 'chapter 5 after search selection')
  console.log('PASS: 12 tabs open, overflow search works, active tab always visible')

  // 2. Unsaved dot appears immediately on edit and clears after autosave
  await waitFor(live, writingDocumentReadyExpression(5), 10_000, 'Chapter 5 editor ready')
  await evalOn(live, `(() => {
    const pm = document.querySelector('[data-testid="text-document"] [contenteditable="true"]')
    if (!pm) throw new Error('ProseMirror editor missing')
    pm.focus()
    const r = document.createRange()
    r.selectNodeContents(pm)
    r.collapse(false)
    const s = getSelection()
    s.removeAllRanges()
    s.addRange(r)
  })()`)
  await live.cdp.send('Input.insertText', { text: ' 新增未保存草稿' }, live.sid)
  await waitFor(live, `!!document.querySelector('[data-tab-id*="005"] [data-testid="tab-dirty-dot"]')`, 2_000, 'Unsaved dot appears on active edited tab')
  await saveShot(live, 'after-02-tabs-dirty-dot.png')
  await waitFor(live, `!document.querySelector('[data-tab-id*="005"] [data-testid="tab-dirty-dot"]')`, 6_000, 'Unsaved dot clears after autosave')
  console.log('PASS: unsaved dot reflects live edits and clears after autosave')

  // 3. Drag reorder (drag chapter 1 onto chapter 3)
  const beforeOrder = await evalOn<string[]>(live, `Array.from(document.querySelectorAll('[data-panel-role="writing-file-tabs"] [data-tab-id]')).map(el => el.getAttribute('data-tab-id'))`)
  await evalOn(live, `(() => {
    const tabs = Array.from(document.querySelectorAll('[data-panel-role="writing-file-tabs"] [data-tab-id]'))
    const src = tabs[0]
    const dst = tabs[2]
    const rect = dst.getBoundingClientRect()
    const dt = new DataTransfer()
    src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
    dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: rect.right - 4, clientY: rect.top + rect.height / 2, dataTransfer: dt }))
    dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: rect.right - 4, clientY: rect.top + rect.height / 2, dataTransfer: dt }))
    src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }))
  })()`)
  await sleep(100)
  const afterOrder = await evalOn<string[]>(live, `Array.from(document.querySelectorAll('[data-panel-role="writing-file-tabs"] [data-tab-id]')).map(el => el.getAttribute('data-tab-id'))`)
  assert.notDeepEqual(afterOrder, beforeOrder, 'Tab order must change after drag reorder')
  assert.equal(afterOrder[2], beforeOrder[0], 'First tab moved after third tab')
  console.log('PASS: drag reorder updates tab order')

  // 4. Right-click context menu (关闭 / 关闭其他 / 关闭全部 / 在 Finder 显示) + preload capture for showInFolder
  const contexts: Array<{ id: number; name: string }> = []
  live.cdp.on('Runtime.executionContextCreated', (event) => contexts.push(event.context))
  await live.cdp.send('Runtime.disable', {}, live.sid)
  await live.cdp.send('Runtime.enable', {}, live.sid)
  const preload = contexts.find((ctx) => ctx.name === 'Electron Isolated Context')
  assert.ok(preload, 'Preload context must be available')
  await live.cdp.send('Runtime.evaluate', {
    contextId: preload.id,
    expression: `(() => {
      globalThis.__revealedPaths = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
        const msg = JSON.parse(data);
        if (msg.type === 'request' && msg.channel === 'shell:showInFolder') {
          globalThis.__revealedPaths.push(msg.args[0]);
          queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, type: 'response', result: undefined }) })));
          return;
        }
        return send.call(this, data);
      };
    })()`,
  }, live.sid)

  const activeTabCenter = await evalOn<{ x: number; y: number; path: string }>(live, `(() => {
    const el = document.querySelector('[data-panel-role="writing-file-tabs"] [role="tab"][aria-selected="true"]')
    const wrap = el.closest('[data-tab-id]')
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), path: wrap.getAttribute('data-tab-id') }
  })()`)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: activeTabCenter.x, y: activeTabCenter.y, button: 'right', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: activeTabCenter.x, y: activeTabCenter.y, button: 'right', clickCount: 1 }, live.sid)
  await waitFor(live, `document.querySelectorAll('[role="menuitem"]').length >= 4`, 5_000, 'Tab context menu items visible')
  const menuLabels = await evalOn<string[]>(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).map(el => el.textContent.trim())`)
  assert.ok(menuLabels.some((l) => l === '关闭' || l === 'Close'), `Context menu has Close: ${menuLabels}`)
  assert.ok(menuLabels.some((l) => /关闭其他|Close others/.test(l)), `Context menu has Close Others: ${menuLabels}`)
  assert.ok(menuLabels.some((l) => /关闭全部|Close all/.test(l)), `Context menu has Close All: ${menuLabels}`)
  assert.ok(menuLabels.some((l) => /Finder|文件管理器|Explorer/.test(l)), `Context menu has Reveal in Finder: ${menuLabels}`)
  await saveShot(live, 'after-03-tabs-context-menu.png')

  // Click "在 Finder 中显示"
  await evalOn(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => /Finder|文件管理器|Explorer/.test(el.textContent || '')).click()`)
  await sleep(100)
  const revealed = await live.cdp.send('Runtime.evaluate', { contextId: preload.id, expression: 'globalThis.__revealedPaths', returnByValue: true }, live.sid)
  assert.deepEqual(revealed.result.value, [activeTabCenter.path], 'Reveal in Finder sends exact file path')

  // 5. Middle-click closes a tab
  const midTarget = await evalOn<{ x: number; y: number; path: string } | null>(live, `(() => {
    const list = document.querySelector('[data-panel-role="writing-file-tabs"] [role="tablist"]')
    if (!list) return null
    const candidates = Array.from(list.querySelectorAll('[role="tab"][aria-selected="false"]'))
    const findHitTarget = () => {
      const lr = list.getBoundingClientRect()
      for (const el of candidates) {
        const r = el.getBoundingClientRect()
        const left = Math.max(r.left, lr.left)
        const right = Math.min(r.right, lr.right)
        if (right - left < 12) continue
        const x = Math.round((left + right) / 2)
        const y = Math.round(r.top + r.height / 2)
        const hit = document.elementFromPoint(x, y)
        if (hit && (el === hit || el.contains(hit))) {
          const wrap = el.closest('[data-tab-id]')
          return { x, y, path: wrap?.getAttribute('data-tab-id') || '' }
        }
      }
      return null
    }
    let found = findHitTarget()
    if (!found && candidates[0]) {
      candidates[0].scrollIntoView({ block: 'nearest', inline: 'center' })
      found = findHitTarget()
    }
    return found
  })()`)
  assert.ok(midTarget && midTarget.path, 'Visible inactive tab must exist for middle-click')
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: midTarget.x, y: midTarget.y, button: 'middle', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: midTarget.x, y: midTarget.y, button: 'middle', clickCount: 1 }, live.sid)
  await waitFor(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length === 11`, 5_000, 'Middle-click closes tab (12 -> 11)')
  console.log('PASS: context menu + reveal in Finder + middle-click close')

  // 5b. P2-1 regression: closing tabs one-by-one from overflow down to 2 tabs must cleanly exit overflow state
  for (let remaining = 10; remaining >= 2; remaining -= 1) {
    await evalOn(live, `(() => {
      const closeBtns = document.querySelectorAll('[data-panel-role="writing-file-tabs"] [data-tab-close="true"]')
      closeBtns[closeBtns.length - 1]?.click()
    })()`)
    await waitFor(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length === ${remaining}`, 5_000, `Closed tab down to ${remaining}`)
  }
  await waitFor(live, `!document.querySelector('[data-testid="tab-overflow-trigger"]')`, 5_000, 'Overflow trigger disappears when only 2 tabs remain')
  console.log('PASS: overflow trigger cleanly exits when tabs shrink to 2')

  // Open 2 extra tabs so Close Others operates across multiple tabs (2 -> 4 -> 1)
  await openChapterInNewTab(live, 6)
  await openChapterInNewTab(live, 7)
  await waitFor(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length === 4`, 5_000, '4 tabs open before Close Others')

  // 6. Context menu Close Others -> leaves 1 tab; open 2 more -> Cmd/Ctrl+W closes active right tab first while keeping window open; Close All clears all
  const reRight = await evalOn<{ x: number; y: number }>(live, `(() => {
    const el = document.querySelector('[data-panel-role="writing-file-tabs"] [role="tab"][aria-selected="true"]')
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: reRight.x, y: reRight.y, button: 'right', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: reRight.x, y: reRight.y, button: 'right', clickCount: 1 }, live.sid)
  await waitFor(live, `document.querySelectorAll('[role="menuitem"]').length >= 4`, 5_000, 'Context menu opens for Close Others')
  await evalOn(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => /关闭其他|Close others/.test(el.textContent || '')).click()`)
  await waitFor(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length === 1`, 8_000, 'Close others leaves 1 active tab')

  await openChapterInNewTab(live, 2)
  await openChapterInNewTab(live, 3)
  assert.equal(await evalOn<number>(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length`), 3)

  // Dispatch Cmd/Ctrl+W -> must close active tab (3 -> 2) and keep app window alive
  const isDarwin = process.platform === 'darwin'
  const modifiers = isDarwin ? 4 : 2 // CDP: Meta=4, Ctrl=2
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'w', code: 'KeyW', modifiers }, live.sid)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'w', code: 'KeyW', modifiers }, live.sid)
  await waitFor(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length === 2`, 5_000, 'Cmd/Ctrl+W closes active right tab first (3 -> 2)')
  assert.equal(await evalOn<boolean>(live, `!!document.querySelector('[data-panel-role="writing-file-tabs"]')`), true, 'Window stays open after closing right tab')

  // Context menu Close All -> 0 tabs
  const remainingCenter = await evalOn<{ x: number; y: number }>(live, `(() => {
    const el = document.querySelector('[data-panel-role="writing-file-tabs"] [role="tab"][aria-selected="true"]')
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: remainingCenter.x, y: remainingCenter.y, button: 'right', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: remainingCenter.x, y: remainingCenter.y, button: 'right', clickCount: 1 }, live.sid)
  await waitFor(live, `document.querySelectorAll('[role="menuitem"]').length >= 4`, 5_000, 'Context menu opens for Close All')
  await evalOn(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => /关闭全部|Close all/.test(el.textContent || '')).click()`)
  await waitFor(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length === 0`, 5_000, 'Close all removes all tabs')
  console.log('PASS: Close others, Cmd/Ctrl+W tab-first close, and Close all verified')
} finally {
  await app?.close()
  rmSync(fixture, { recursive: true, force: true })
}
