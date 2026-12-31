// input: Built Electron app + isolated writing project fixture with 20 chapters
// output: Real-UI E2E acceptance for enhanced tab strip: 12+ tabs active visibility, overflow search, dirty dot, drag reorder, context menu, middle-click, and Cmd/Ctrl+W
// pos: Offline Electron E2E regression for issue #369 item 1

import { rendererLanguage } from './renderer-language'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'storyflow-right-tabs-')))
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
    `if (!document.querySelector('[data-panel-role="directory"]')) document.querySelector('[data-panel-role="writing-file-tabs"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`,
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
  const novelSessionsDir = join(novelWs.rootPath, '.craft-agent', 'sessions')
  const novelSessionId = readdirSync(novelSessionsDir).sort().find(id => existsSync(join(novelSessionsDir, id, 'session.jsonl')))!
  const novelSessionFile = join(novelSessionsDir, novelSessionId, 'session.jsonl')
  const novelSessionLines = readFileSync(novelSessionFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const ch4Path = join(novelWs.rootPath, '正文', '第004章.md')
  const ch8Path = join(novelWs.rootPath, '正文', '第008章.md')
  novelSessionLines[0].messageCount = (novelSessionLines[0].messageCount ?? novelSessionLines.length - 1) + 1
  novelSessionLines[0].lastFinalMessageId = 'project-file-link-msg'
  novelSessionLines[0].lastMessageRole = 'assistant'
  novelSessionLines.push({
    id: 'project-file-link-msg',
    type: 'assistant',
    content: `请查看 [打开第004章](${ch4Path}) 和 [打开第008章](${ch8Path})。`,
    timestamp: Date.now(),
    isIntermediate: false,
  })
  writeFileSync(novelSessionFile, novelSessionLines.map(entry => JSON.stringify(entry)).join('\n') + '\n')

  app = await launchApp(fixture)
  const live = app
  const { t, literal } = await rendererLanguage(live)
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, live.sid)

  await waitFor(live, `window.electronAPI && document.querySelector('[data-tutorial="activity-profile"]')`, 30_000, 'ActivityRail ready')
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b => /继续使用|Continue/.test(b.textContent || ''))?.click()`)
  await evalOn(live, `window.electronAPI.switchWorkspace(${JSON.stringify(novelWs.id)})`)
  await evalOn(live, `(() => { const u = new URL(location.href); u.search = new URLSearchParams({ workspaceId: ${JSON.stringify(novelWs.id)}, ws: ${JSON.stringify(novelWs.id)}, route: 'writing' }).toString(); location.href = u.href })()`)

  await waitFor(live, `!!document.querySelector('button[data-testid="expand-right-workspace"], [data-panel-role="directory"]')`, 30_000, 'Writing workspace ready')
  await evalOn(live, `document.querySelector('button[data-testid="expand-right-workspace"]')?.click()`)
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
  assert.ok(menuLabels.some((l) => l === t('common.close')), `Context menu has Close: ${menuLabels}`)
  assert.ok(menuLabels.some((l) => l === t('tabStrip.closeOthers')), `Context menu has Close Others: ${menuLabels}`)
  assert.ok(menuLabels.some((l) => l === t('tabStrip.closeAll')), `Context menu has Close All: ${menuLabels}`)
  const fileManager = process.platform === 'darwin' ? 'Finder' : process.platform === 'win32' ? 'Explorer' : 'File Manager'
  const revealLabel = t('chat.showInFileManager', { fileManager })
  assert.ok(menuLabels.includes(revealLabel), `Context menu has Reveal in Finder: ${menuLabels}`)
  await saveShot(live, 'after-03-tabs-context-menu.png')

  // Click "在 Finder 中显示"
  await evalOn(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => el.textContent.trim() === ${JSON.stringify(revealLabel)}).click()`)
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
  await evalOn(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => el.textContent.trim() === ${literal('tabStrip.closeOthers')}).click()`)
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
  await evalOn(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => el.textContent.trim() === ${literal('tabStrip.closeAll')}).click()`)
  await waitFor(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length === 0`, 5_000, 'Close all removes all tabs')
  console.log('PASS: Close others, Cmd/Ctrl+W tab-first close, and Close all verified')

  // 7. Unified RightWorkspaceHost integration in AppShell: maximize/return, capability persistence,
  // narrow-maximized directory policy, outward drag collapse, and narrow-window yield order
  await openChapterInNewTab(live, 1)
  await openChapterInNewTab(live, 2)
  await waitFor(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length === 2`, 5_000, '2 tabs opened for host integration')

  // In 1440×900 default is already wide 680px dual-column; ensure sash drag stays >= 660px
  const expandSash = await evalOn<{ x: number; y: number }>(live, `(() => {
    const r = document.querySelector('[data-panel-role="document-resize-sash"]').getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: expandSash.x, y: expandSash.y, button: 'left', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: expandSash.x - 40, y: expandSash.y, button: 'left' }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: expandSash.x - 40, y: expandSash.y, button: 'left' }, live.sid)
  await waitFor(live, `(() => {
    const dir = document.querySelector('[data-panel-role="directory"]')
    const doc = document.querySelector('[data-panel-role="document"]')
    const sash = document.querySelector('[data-panel-role="directory-resize-sash"]')
    const textDoc = document.querySelector('[data-testid="text-document"]')
    return !!dir && !!doc && !!sash && !!textDoc && Math.round(doc.getBoundingClientRect().width) >= 660 && dir.getBoundingClientRect().left >= textDoc.getBoundingClientRect().right - 1
  })()`, 5_000, 'Wide >=640px shows settled docked right-edge directory in AppShell')
  await saveShot(live, 'after-04-right-workspace-split.png')

  // P1 #1 regression: collapsing directory in wide mode (>= 640px) and reopening MUST restore docked two-column + sash (not overlay)
  await evalOn(live, `document.querySelector('[data-panel-role="writing-file-tabs"] button[data-testid="toggle-directory"][aria-expanded="true"]')?.click()`)
  await waitFor(live, `!document.querySelector('[data-panel-role="directory"]')`, 5_000, 'Wide directory collapsed')
  await evalOn(live, `document.querySelector('[data-panel-role="writing-file-tabs"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
  await waitFor(live, `(() => {
    const dir = document.querySelector('[data-panel-role="directory"]')
    const sash = document.querySelector('[data-panel-role="directory-resize-sash"]')
    const textDoc = document.querySelector('[data-testid="text-document"]')
    if (!dir || !sash || !textDoc) return false
    return dir.getBoundingClientRect().left >= textDoc.getBoundingClientRect().right - 1
  })()`, 5_000, 'Wide directory reopened as docked right-edge column with resize sash')
  assert.equal(await evalOn<string | null>(live, `localStorage.getItem('craft-workspace-directory-visible')`), 'true', 'Reopening wide directory persists workspaceDirectoryVisible=true')

  // Capability switch roundtrip retains open tabs & order (when diff changes exist, diff tab is visible on demand)
  const hasDiffTab = await evalOn<boolean>(live, `!!document.querySelector('[data-capability="diff"]')`)
  if (hasDiffTab) {
    await evalOn(live, `document.querySelector('[data-capability="diff"]')?.click()`)
    await waitFor(live, `document.querySelector('[data-capability-panel="diff"]')?.getAttribute('aria-hidden') === 'false'`, 5_000, 'Switched to diff capability')
    await evalOn(live, `document.querySelector('[data-capability="files"]')?.click()`)
    await waitFor(live, `document.querySelector('[data-capability-panel="files"]')?.getAttribute('aria-hidden') === 'false'`, 5_000, 'Switched back to files capability')
  }
  assert.equal(await evalOn<number>(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length`), 2)

  // One-click maximize in RightWorkspaceHost headerTrailingSlot -> fills main area, hides panel-stack-host, shows Return to chat
  await evalOn(live, `document.querySelector('[data-testid="right-workspace-maximize-toggle"]')?.click()`)
  await waitFor(live, `(() => {
    const inset = document.querySelector('[data-testid="panel-stack-inset"]')
    const docCol = document.querySelector('[data-panel-role="document"]')
    return inset?.getAttribute('data-right-maximized') === 'true' && Math.round(docCol?.getBoundingClientRect().width || 0) >= 1180
  })()`, 5_000, 'AppShell RightWorkspaceHost maximized')
  const appMaxState = await evalOn<{ chatHidden: boolean; hasReturn: boolean; rightWidth: number; dirDocked: boolean }>(live, `(() => {
    const stackHost = document.querySelector('[data-testid="panel-stack-host"]')
    const docCol = document.querySelector('[data-panel-role="document"]')
    const ret = document.querySelector('[data-testid="right-workspace-return-to-chat"]')
    const dir = document.querySelector('[data-panel-role="directory"]')
    return {
      chatHidden: stackHost ? getComputedStyle(stackHost).display === 'none' : false,
      hasReturn: !!ret,
      rightWidth: docCol ? Math.round(docCol.getBoundingClientRect().width) : 0,
      dirDocked: !!dir,
    }
  })()`)
  assert.equal(appMaxState.chatHidden, true, 'Chat host hidden while maximized')
  assert.equal(appMaxState.hasReturn, true, 'Return to chat button visible while maximized')
  assert.ok(appMaxState.rightWidth >= 1180, `Maximized right pane should fill main area (>=1180px), got ${appMaxState.rightWidth}`)
  assert.equal(appMaxState.dirDocked, true, 'Wide maximized viewport shows docked directory')
  await saveShot(live, 'after-05-right-workspace-maximized.png')

  // Narrow maximized (780px shell -> ~540px main < 640px) keeps single-column overlay directory instead of crushing editor
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 780, height: 800, deviceScaleFactor: 2, mobile: false }, live.sid)
  await waitFor(live, `!document.querySelector('[data-panel-role="directory"]')`, 5_000, 'Narrow maximized (<640px main) collapses docked directory')

  // Return to wide 1440px and click Return to chat -> restores split view with docked directory
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, live.sid)
  await evalOn(live, `document.querySelector('[data-testid="right-workspace-return-to-chat"]')?.click()`)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-maximized') === 'false'`, 5_000, 'Returned from maximized to split view')
  assert.equal(await evalOn<boolean>(live, `getComputedStyle(document.querySelector('[data-testid="panel-stack-host"]')).display !== 'none'`), true)

  // Narrow window yield chain on AppShell (with 680px wide dock + 240px rail):
  // 1440 expanded -> 1200 directory-collapsed -> 1040 right-pane-shrunk -> 900 right-pane-collapsed
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 900, deviceScaleFactor: 2, mobile: false }, live.sid)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-yield-stage') === 'directory-collapsed'`, 5_000, 'AppShell Stage 1: directory-collapsed')

  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1040, height: 900, deviceScaleFactor: 2, mobile: false }, live.sid)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-yield-stage') === 'right-pane-shrunk'`, 5_000, 'AppShell Stage 2: right-pane-shrunk')

  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 900, deviceScaleFactor: 2, mobile: false }, live.sid)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-yield-stage') === 'right-pane-collapsed'`, 5_000, 'AppShell Stage 3: right-pane-collapsed')

  // Clicking expand while auto-collapsed at 900px opens maximized, returning keeps preference, widening to 1440px restores expanded!
  await evalOn(live, `document.querySelector('button[data-testid="expand-right-workspace"]')?.click()`)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-maximized') === 'true'`, 5_000, 'Auto-collapsed expand enters maximized')
  await evalOn(live, `document.querySelector('[data-testid="right-workspace-return-to-chat"]')?.click()`)
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, live.sid)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-yield-stage') === 'expanded'`, 5_000, 'Widening restores AppShell expanded split view')

  // Wait for spring animation to settle completely so sash position and docWidth match the target expanded width
  await waitFor(live, `(() => {
    const doc = document.querySelector('[data-panel-role="document"]')
    const sash = document.querySelector('[data-panel-role="document-resize-sash"]')
    if (!doc || !sash) return false
    const w = Math.round(doc.getBoundingClientRect().width)
    const l = Math.round(sash.getBoundingClientRect().left)
    const prev = window.__settledDragCheck
    window.__settledDragCheck = { w, l }
    return w >= 670 && !!prev && prev.w === w && prev.l === l
  })()`, 5_000, 'Right pane spring animation settled before outward drag')
  // Wait one extra frame so the animated element isn't moving between rect read and mousePressed
  await evalOn(live, `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)

  // Outward drag past minWidth on real AppShell sash with continuous mousemove events:
  // P2 #3a: drag continuously through valid widths (650..320) into previewCollapse (~280px) -> hint shows -> drag back (~350px) -> hint clears -> release stays open
  const dragWidthStart = await evalOn<{ sashX: number; sashY: number; docWidth: number; hitSash: boolean }>(live, `(() => {
    const sash = document.querySelector('[data-panel-role="document-resize-sash"]')
    const r = sash.getBoundingClientRect()
    const d = document.querySelector('[data-panel-role="document"]').getBoundingClientRect()
    const sashX = Math.round(r.left + r.width / 2)
    const sashY = Math.round(r.top + r.height / 2)
    const hit = document.elementFromPoint(sashX, sashY)
    return { sashX, sashY, docWidth: Math.round(d.width), hitSash: !!hit && (hit === sash || sash.contains(hit)) }
  })()`)
  assert.equal(dragWidthStart.hitSash, true, `Sash hitbox must be topmost at (${dragWidthStart.sashX}, ${dragWidthStart.sashY})`)
  const dragBackCancelX = dragWidthStart.sashX + (dragWidthStart.docWidth - 350)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dragWidthStart.sashX, y: dragWidthStart.sashY, button: 'left', clickCount: 1 }, live.sid)
  for (const targetWidth of [650, 560, 440, 320, 300, 280]) {
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragWidthStart.sashX + (dragWidthStart.docWidth - targetWidth), y: dragWidthStart.sashY, button: 'left' }, live.sid)
  }
  await waitFor(live, `document.querySelector('[data-testid="right-workspace-collapse-hint"]')?.textContent?.includes(${literal('tabStrip.releaseToCollapse')})`, 5_000, 'AppShell shows release-to-collapse hint at 280px')
  assert.equal(await evalOn<boolean>(live, `!!document.querySelector('[data-panel-role="document"]')`), true, 'Panel remains visible while in preview-collapse zone before release')
  for (const targetWidth of [300, 350]) {
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragWidthStart.sashX + (dragWidthStart.docWidth - targetWidth), y: dragWidthStart.sashY, button: 'left' }, live.sid)
  }
  await waitFor(live, `!document.querySelector('[data-testid="right-workspace-collapse-hint"]')`, 5_000, 'Collapse hint hides when dragged back above threshold')
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dragBackCancelX, y: dragWidthStart.sashY, button: 'left' }, live.sid)
  await sleep(150)
  const cancelledWidth = await evalOn<number>(live, `Math.round(document.querySelector('[data-panel-role="document"]')?.getBoundingClientRect().width || 0)`)
  assert.ok(cancelledWidth >= 340 && cancelledWidth <= 370, `Drag-back cancel should keep right pane open near 350px, got ${cancelledWidth}`)

  // Widen back to >= 680px, then continuously drag through 650, 640 ... 320, 310, 300 down to previewCollapse (~280px)
  // and release -> MUST collapse AND preserve >= 660px pre-drag width (never overwritten to 320px)!
  const reExpandSash = await evalOn<{ x: number; y: number }>(live, `(() => {
    const r = document.querySelector('[data-panel-role="document-resize-sash"]').getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: reExpandSash.x, y: reExpandSash.y, button: 'left', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: reExpandSash.x - 331, y: reExpandSash.y, button: 'left' }, live.sid)
  await evalOn(live, `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: reExpandSash.x - 331, y: reExpandSash.y, button: 'left' }, live.sid)
  await waitFor(live, `(() => {
    const doc = document.querySelector('[data-panel-role="document"]')
    const sash = document.querySelector('[data-panel-role="document-resize-sash"]')
    if (!doc || !sash) return false
    const w = Math.round(doc.getBoundingClientRect().width)
    const l = Math.round(sash.getBoundingClientRect().left)
    const prev = window.__settledReexpandCheck
    window.__settledReexpandCheck = { w, l }
    return w >= 675 && !!prev && prev.w === w && prev.l === l
  })()`, 5_000, 'Widened back to >=675px and settled before continuous preview-release collapse')
  await evalOn(live, `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)

  const previewCollapseSash = await evalOn<{ sashX: number; sashY: number; docWidth: number }>(live, `(() => {
    const r = document.querySelector('[data-panel-role="document-resize-sash"]').getBoundingClientRect()
    const d = document.querySelector('[data-panel-role="document"]').getBoundingClientRect()
    return { sashX: Math.round(r.left + r.width / 2), sashY: Math.round(r.top + r.height / 2), docWidth: Math.round(d.width) }
  })()`)
  const releaseAt280X = previewCollapseSash.sashX + (previewCollapseSash.docWidth - 280)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: previewCollapseSash.sashX, y: previewCollapseSash.sashY, button: 'left', clickCount: 1 }, live.sid)
  for (const targetWidth of [650, 640, 560, 480, 400, 320, 310, 300, 280]) {
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: previewCollapseSash.sashX + (previewCollapseSash.docWidth - targetWidth), y: previewCollapseSash.sashY, button: 'left' }, live.sid)
  }
  await waitFor(live, `!!document.querySelector('[data-testid="right-workspace-collapse-hint"]')`, 5_000, 'Preview collapse hint shown before mouseup at 280px after continuous drag')
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: releaseAt280X, y: previewCollapseSash.sashY, button: 'left' }, live.sid)
  await waitFor(live, `!document.querySelector('[data-panel-role="document"]')`, 5_000, 'Releasing in preview-collapse zone collapses right workspace')
  const savedWidthAfterPreviewCollapse = await evalOn<number>(live, `Number(JSON.parse(localStorage.getItem('craft-right-workspace-width') || '0'))`)
  assert.ok(savedWidthAfterPreviewCollapse >= 660, `Continuous drag preview-zone collapse must preserve pre-drag wide width (>=660), got ${savedWidthAfterPreviewCollapse}`)
  await evalOn(live, `document.querySelector('button[data-testid="expand-right-workspace"]')?.click()`)
  await waitFor(live, `(() => {
    const doc = document.querySelector('[data-panel-role="document"]')
    const dir = document.querySelector('[data-panel-role="directory"]')
    const sash = document.querySelector('[data-panel-role="directory-resize-sash"]')
    return !!doc && !!dir && !!sash && Math.round(doc.getBoundingClientRect().width) >= 660
  })()`, 5_000, 'Expand after continuous preview-zone collapse restores wide two-column layout')
  await evalOn(live, `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)

  // Outward drag past full collapse threshold (<=256px) on real AppShell sash also auto-collapses right panel and preserves >= 660px
  const collapseSash = await evalOn<{ x: number; y: number; docWidth: number }>(live, `(() => {
    const r = document.querySelector('[data-panel-role="document-resize-sash"]').getBoundingClientRect()
    const d = document.querySelector('[data-panel-role="document"]').getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), docWidth: Math.round(d.width) }
  })()`)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: collapseSash.x, y: collapseSash.y, button: 'left', clickCount: 1 }, live.sid)
  for (const targetWidth of [600, 480, 320, 290, 250]) {
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: collapseSash.x + (collapseSash.docWidth - targetWidth), y: collapseSash.y, button: 'left' }, live.sid)
  }
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: collapseSash.x + (collapseSash.docWidth - 250), y: collapseSash.y, button: 'left' }, live.sid)
  await waitFor(live, `!document.querySelector('[data-panel-role="document"]')`, 5_000, 'AppShell outward drag collapsed right workspace')
  const savedWidthAfterFullCollapse = await evalOn<number>(live, `Number(JSON.parse(localStorage.getItem('craft-right-workspace-width') || '0'))`)
  assert.ok(savedWidthAfterFullCollapse >= 660, `Continuous drag full collapse must preserve pre-drag wide width (>=660), got ${savedWidthAfterFullCollapse}`)
  await evalOn(live, `document.querySelector('button[data-testid="expand-right-workspace"]')?.click()`)
  await waitFor(live, `!!document.querySelector('[data-panel-role="document"]')`, 5_000, 'AppShell expand restored right workspace after drag collapse')

  // P1 #2 regression (both immediate click after shrink AND settled click at 900px):
  // 1) Collapse at 1440px -> shrink to 900px -> click file link IMMEDIATELY without waiting for ResizeObserver settle
  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="collapse-right-workspace"]')?.click()`)
  await waitFor(live, `!document.querySelector('[data-panel-role="document"]')`, 5_000, 'Right workspace collapsed before narrow file-open check')
  await evalOn(live, `window.dispatchEvent(new CustomEvent('craft-agent-navigate', { detail: { route: ${JSON.stringify(`allSessions/session/${novelSessionId}`)} } }))`)
  await waitFor(live, `Array.from(document.querySelectorAll('a')).some(a => a.textContent === '打开第004章')`, 10_000, 'Seeded project file link rendered in chat')
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 900, deviceScaleFactor: 2, mobile: false }, live.sid)
  await evalOn(live, `Array.from(document.querySelectorAll('a')).find(a => a.textContent === '打开第004章').click()`)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-maximized') === 'true'`, 5_000, 'Immediate 900px project file click maximizes right workspace on first click')
  await waitFor(live, writingDocumentReadyExpression(4), 10_000, '第004章 visible immediately after 900px immediate click')

  // 2) Return -> widen to 1440px -> collapse -> shrink to 900px and wait for layout rect to settle -> click 打开第008章 -> maximizes on first click
  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="collapse-right-workspace"]')?.click()`)
  await waitFor(live, `!document.querySelector('[data-panel-role="document"]')`, 5_000, 'Collapsed before settled 900px check')
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, live.sid)
  await waitFor(live, `Math.round(document.querySelector('[data-testid="panel-stack-inset"]')?.getBoundingClientRect().width || 0) >= 1180`, 5_000, 'Widened back to 1440px before settled shrink check')
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 900, deviceScaleFactor: 2, mobile: false }, live.sid)
  await waitFor(live, `Math.round(document.querySelector('[data-testid="panel-stack-inset"]')?.getBoundingClientRect().width || 9999) <= 665`, 5_000, '900px main area geometry settled')
  await evalOn(live, `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
  await evalOn(live, `Array.from(document.querySelectorAll('a')).find(a => a.textContent === '打开第008章').click()`)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-maximized') === 'true'`, 5_000, 'Settled 900px project file click maximizes right workspace on first click')
  await waitFor(live, writingDocumentReadyExpression(8), 10_000, '第008章 visible immediately after settled 900px click')

  // 3) Widening to 1440px and opening another file preserves existing maximized state
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, live.sid)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-maximized') === 'true'`, 5_000, 'Maximized preserved after widening to 1440px')
  await openChapterInNewTab(live, 3)
  assert.equal(await evalOn<string | null>(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-maximized')`), 'true', 'Opening another file preserves existing maximized state')
  console.log('PASS: AppShell RightWorkspaceHost maximize, narrow yield, drag collapse, wide dir restore, narrow file-open, and capability persistence verified')
} finally {
  await app?.close()
  rmSync(fixture, { recursive: true, force: true })
}
