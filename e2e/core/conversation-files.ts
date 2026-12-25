// input: Built Electron app and an isolated, projectless session filesystem
// output: Conversation file panel, preview, refresh and ownership acceptance checks
// pos: Offline UI-to-RPC regression for Spec #38; no external model calls
import { rendererLanguage } from './renderer-language'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { launchApp, evalOn, waitFor, type LaunchedApp } from '../perf/launch'

const fixture = mkdtempSync(join(tmpdir(), 'storyflow-conversation-files-'))
let app: LaunchedApp | undefined
try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: resolve(import.meta.dirname, '../..'), stdio: 'pipe' })
  const configPath = join(fixture, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  config.workspaces = []
  delete config.activeWorkspaceId
  writeFileSync(configPath, JSON.stringify(config))
  app = await launchApp(fixture)
  let live = app
  const { t, literal } = await rendererLanguage(live)
  await waitFor(live, `window.electronAPI && document.querySelector('[data-tutorial="activity-profile"]')`)
  await evalOn(live, `window.electronAPI.switchWorkspace('__storyflow_free__')`)
  await evalOn(live, `(() => { const url = new URL(location.href); url.search = '?workspaceId=__storyflow_free__&ws=__storyflow_free__&route=allSessions'; location.href = url.href })()`)
  await waitFor(live, `document.querySelector('[contenteditable="true"]')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/继续使用|Continue/.test(b.textContent))?.click()`)
  const toggle = `document.querySelector('button[data-testid="expand-right-workspace"]')`
  await waitFor(live, toggle, 8000, 'Free conversations expose the right panel toggle without a project')
  assert.equal(await evalOn(live, `!!document.querySelector('[data-testid="conversation-files"]')`), false)
  await evalOn(live, `${toggle}.click()`)
  await waitFor(live, `document.querySelector('[data-testid="conversation-files"]')?.textContent.includes(${literal('conversationFiles.empty')})`)
  const sessions = await evalOn<Array<{id: string; workingDirectory: string}>>(live, `window.electronAPI.getSessions()`)
  assert.equal(sessions.length, 1)
  const session = sessions[0]!
  await evalOn(live, `window.electronAPI.sessionCommand(${JSON.stringify(session.id)}, {type:'rename',name:'文件验收A'})`)
  await waitFor(live, `document.body.textContent.includes('文件验收A')`)
  const file = join(session.workingDirectory, '验收报告.md')
  writeFileSync(file, '# 第一版报告\n\n**重要说明**\n\n- 第一项\n- 第二项\n')
  const collapseRightPanel = `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="collapse-right-workspace"]')`
  await waitFor(live, collapseRightPanel)
  assert.equal(await evalOn(live, `document.querySelectorAll('button[data-testid="collapse-right-workspace"]').length`), 1, 'Right workspace renders only a single collapse button')
  const fileButton = `Array.from(document.querySelectorAll('[data-testid="conversation-files"] [role="treeitem"]')).find(e=>e.textContent==='验收报告.md')`
  await waitFor(live, fileButton, 5000, 'A new work file appears without reopening')
  await evalOn(live, `${fileButton}.click()`)
  await waitFor(live, `document.querySelector('[data-testid="conversation-preview"]')?.textContent.includes('第一版报告')`)
  assert.equal(await evalOn(live, `document.querySelector('[data-testid="text-source"]')?.value`), '# 第一版报告\n\n**重要说明**\n\n- 第一项\n- 第二项\n', 'Generic text opens as original source')
  assert.equal(await evalOn(live, `document.querySelector('[data-testid="text-source"]')?.readOnly`), false)
  // Preview header must show clean relative/group label, never system temp absolute paths.
  const previewHeaderText = await evalOn<string>(live, `document.querySelector('[data-testid="conversation-preview"] p')?.textContent || ''`)
  assert.ok(previewHeaderText.includes('验收报告.md'), `Expected preview label to contain filename, got: ${previewHeaderText}`)
  assert.equal(/\/(private\/)?var\/|\/tmp\//.test(previewHeaderText), false, `Preview header leaked temp path: ${previewHeaderText}`)
  // Check directory layout: right-edge docked in wide mode, non-modal right-edge overlay in narrow mode.
  const narrowFirst = await evalOn<boolean>(live, `!document.querySelector('[data-testid="conversation-files"] [data-panel-role="directory"]')`)
  const expandDirectory = `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="toggle-directory"][aria-expanded="false"]')`
  assert.equal(await evalOn(live, `!!document.querySelector('[data-panel-role="right-workspace-header"] [data-panel-role="writing-file-tabs"]')`), true)
  if (narrowFirst) {
    await waitFor(live, expandDirectory)
    await evalOn(live, `${expandDirectory}.click()`)
    await waitFor(live, `document.querySelector('[data-testid="conversation-files"] [data-panel-role="directory"]')`)
    assert.equal(await evalOn(live, `document.querySelector('[data-testid="conversation-files"] [data-panel-role="directory"]').getBoundingClientRect().right >= document.querySelector('[data-testid="conversation-preview"]').getBoundingClientRect().right - 1`), true, 'Right directory overlays on the right of preview without covering left prose')
  }
  // Ensure narrow (<640px) first when testing widening back to >= 640px, then verify wide docked right directory + left resize sash.
  if (!await evalOn<boolean>(live, `document.querySelector('[data-testid="conversation-files"]')?.getBoundingClientRect().width < 640`)) {
    const preShrinkSash = await evalOn<{x: number; y: number}>(live, `(() => { const r=document.querySelector('[data-panel-role="document-resize-sash"]').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2} })()`)
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...preShrinkSash, button: 'left', clickCount: 1 }, live.sid)
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: preShrinkSash.x + 220, y: preShrinkSash.y }, live.sid)
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: preShrinkSash.x + 220, y: preShrinkSash.y, button: 'left', clickCount: 1 }, live.sid)
    await waitFor(live, `document.querySelector('[data-testid="conversation-files"]')?.getBoundingClientRect().width < 640`, 5000, 'Shrink right sidebar below 640px')
  }
  const outerSashRect = await evalOn<{x: number; y: number}>(live, `(() => { const r=document.querySelector('[data-panel-role="document-resize-sash"]').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2} })()`)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...outerSashRect, button: 'left', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: outerSashRect.x - 220, y: outerSashRect.y }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: outerSashRect.x - 220, y: outerSashRect.y, button: 'left', clickCount: 1 }, live.sid)
  await waitFor(live, `document.querySelector('[data-testid="conversation-files"] [data-panel-role="directory-resize-sash"]')`, 5000, 'Widening right sidebar switches directory to resizable docked column')
  assert.equal(await evalOn(live, `document.querySelector('[data-testid="conversation-files"] [data-panel-role="directory"]').getBoundingClientRect().left >= document.querySelector('[data-testid="conversation-preview"]').getBoundingClientRect().right - 1`), true, 'The wide layout places its directory to the right of preview')
  const dirWidthBefore = await evalOn<number>(live, `document.querySelector('[data-testid="conversation-files"] [data-panel-role="directory"]').getBoundingClientRect().width`)
  const dirSashRect = await evalOn<{x: number; y: number}>(live, `(() => { const r=document.querySelector('[data-panel-role="directory-resize-sash"]').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2} })()`)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...dirSashRect, button: 'left', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dirSashRect.x - 60, y: dirSashRect.y }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dirSashRect.x - 60, y: dirSashRect.y, button: 'left', clickCount: 1 }, live.sid)
  await waitFor(live, `document.querySelector('[data-testid="conversation-files"] [data-panel-role="directory"]').getBoundingClientRect().width > ${dirWidthBefore + 20}`, 5000, 'Right directory in conversation files is resizable from its left edge')
  // Collapse and restore directory toggle in wide mode (must restore docked column with resize sash, not overlay).
  const directoryToggle = `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="toggle-directory"][aria-expanded="true"]')`
  const previewWidth = await evalOn<number>(live, `document.querySelector('[data-testid="conversation-preview"]').getBoundingClientRect().width`)
  await evalOn(live, `${directoryToggle}.click()`)
  await waitFor(live, `!document.querySelector('[data-testid="conversation-files"] [data-panel-role="directory"]')`)
  assert.equal(await evalOn(live, `document.querySelector('[data-testid="conversation-preview"]').getBoundingClientRect().width > ${previewWidth}`), true)
  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="toggle-directory"][aria-expanded="false"]').click()`)
  await waitFor(live, `!!document.querySelector('[data-testid="conversation-files"] [data-panel-role="directory-resize-sash"]')`, 5000, 'Reopening wide conversation directory restores docked resize sash')
  assert.equal(await evalOn(live, `document.querySelector('[data-testid="conversation-files"] [data-panel-role="directory"]').getBoundingClientRect().left >= document.querySelector('[data-testid="conversation-preview"]').getBoundingClientRect().right - 1`), true, 'Reopened wide conversation directory remains docked to the right of preview')
  await waitFor(live, fileButton)
  // Shrink back below 640px so subsequent checks also exercise narrow mode.
  const wideOuterSash = await evalOn<{x: number; y: number}>(live, `(() => { const r=document.querySelector('[data-panel-role="document-resize-sash"]').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2} })()`)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...wideOuterSash, button: 'left', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: wideOuterSash.x + 220, y: wideOuterSash.y }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: wideOuterSash.x + 220, y: wideOuterSash.y, button: 'left', clickCount: 1 }, live.sid)
  await waitFor(live, `document.querySelector('[data-testid="conversation-files"]')?.getBoundingClientRect().width < 640`)
  writeFileSync(file, '第二版报告')
  await waitFor(live, `document.querySelector('[data-testid="conversation-preview"]')?.textContent.includes('第二版报告')`)
  rmSync(file)
  await waitFor(live, `document.querySelector('[data-testid="conversation-preview"]')?.textContent.includes(${literal('textDocument.notFound')})`)
  assert.equal(await evalOn(live, `!!document.querySelector('[data-testid="conversation-preview"] [contenteditable="true"]')`), false)
  console.log('PASS: projectless empty panel, right resizable directory, single collapse button, clean label → refresh → deletion')

  const sessionFolder = dirname(session.workingDirectory)
  const original = join(sessionFolder, 'attachments', 'source.txt')
  writeFileSync(original, '不可变的原始材料')
  writeFileSync(join(sessionFolder, 'attachments', 'converted.txt'), '不展示转换副本')
  writeFileSync(join(sessionFolder, 'plans', 'internal.md'), '不展示内部计划')
  await new Promise(resolve => setTimeout(resolve, 700))
  assert.equal(await evalOn(live, `document.querySelector('[data-testid="conversation-files"]').textContent.includes('source.txt')`), false, 'Unsent attachments stay out')
  const transcript = join(sessionFolder, 'session.jsonl')
  const stored = { id: 'attachment-source', type: 'text', name: '原始材料.txt', storedPath: original, size: 27, mimeType: 'text/plain' }
  appendFileSync(transcript, [
    { id: 'without-material', type: 'user', content: '没有附件', timestamp: Date.now(), attachments: null },
    { id: 'sent-material', type: 'user', content: '查看材料', timestamp: Date.now(), attachments: [null, stored, stored] },
  ].map(message => JSON.stringify(message)).join('\n') + '\n')
  const clickActionsTrigger = async () => {
    const pt = await evalOn<{x: number; y: number}>(live, `(() => { const r = document.querySelector('[data-testid="workspace-file-actions-trigger"]').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pt, button: 'left', clickCount: 1 }, live.sid)
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...pt, button: 'left', clickCount: 1 }, live.sid)
  }
  const originalButton = `Array.from(document.querySelectorAll('[data-testid="conversation-files"] [role="treeitem"]')).find(e=>e.textContent==='原始材料.txt')`
  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
  await waitFor(live, originalButton, 5000, 'Persisting a user message exposes the already-created original')
  assert.equal(await evalOn(live, `Array.from(document.querySelectorAll('[data-testid="conversation-files"] [role="treeitem"]')).filter(e=>e.textContent==='原始材料.txt').length`), 1)
  await evalOn(live, `${originalButton}.click()`)
  await waitFor(live, `document.querySelector('[data-testid="conversation-preview"]')?.textContent.includes('不可变的原始材料')`)
  await clickActionsTrigger()
  await waitFor(live, `document.querySelector('[role="menu"]')`)
  assert.equal(await evalOn(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).some(e=>e.textContent.trim()===${literal('common.open')})`), false)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' }, live.sid)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' }, live.sid)
  await waitFor(live, `!document.querySelector('[role="menu"]')`)
  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
  await waitFor(live, originalButton)
  const originalPoint = await evalOn<{x: number; y: number}>(live, `(() => { const r=${originalButton}.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2} })()`)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...originalPoint, button: 'right', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...originalPoint, button: 'right', clickCount: 1 }, live.sid)
  await waitFor(live, `document.querySelector('[role="menuitem"]')`)
  assert.deepEqual(await evalOn(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).map(e=>e.textContent.trim())`), [t('conversationFiles.reveal')], 'The reused tree never offers mutations for conversation files')
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' }, live.sid)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' }, live.sid)
  assert.equal(await evalOn(live, `/converted|internal/.test(document.querySelector('[data-testid="conversation-files"]').textContent)`), false)

  const backup = readFileSync(transcript, 'utf8')
  writeFileSync(transcript, '{invalid')
  await waitFor(live, `document.querySelector('[data-testid="conversation-files"] [role="alert"]')`)
  writeFileSync(transcript, backup)
  await evalOn(live, `Array.from(document.querySelectorAll('[data-testid="conversation-files"] button')).find(e=>e.textContent===${literal('textDocument.reloadFile')}).click()`)
  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
  await waitFor(live, originalButton)
  console.log('PASS: sent originals only, deduplication, read-only attachment, error/retry')

  await evalOn(live, `document.querySelector('button[data-testid="activity-new-free"]').click()`)
  await waitFor(live, `document.querySelector('[data-testid="conversation-files"]')?.dataset.sessionId && document.querySelector('[data-testid="conversation-files"]').dataset.sessionId !== ${JSON.stringify(session.id)}`)
  const nextId = await evalOn<string>(live, `document.querySelector('[data-testid="conversation-files"]').dataset.sessionId`)
  const next = (await evalOn<Array<{ id: string; workingDirectory: string }>>(live, `window.electronAPI.getSessions()`)).find(value => value.id === nextId)!
  await evalOn(live, `window.electronAPI.sessionCommand(${JSON.stringify(next.id)}, {type:'rename',name:'文件验收B'})`)
  await waitFor(live, `document.body.textContent.includes('文件验收B')`)
  writeFileSync(join(next.workingDirectory, '会话B.txt'), '仅属于会话B')
  const navigate = async (id: string) => {
    await evalOn(live, `window.dispatchEvent(new CustomEvent('craft-agent-navigate', {detail:{route:'allSessions/session/${id}'}}))`)
    await waitFor(live, `document.querySelector('[data-testid="conversation-files"]')?.dataset.sessionId === ${JSON.stringify(id)}`)
  }
  await navigate(next.id)
  const bButton = `Array.from(document.querySelectorAll('[data-testid="conversation-files"] [role="treeitem"]')).find(e=>e.textContent==='会话B.txt')`
  await waitFor(live, bButton)
  assert.equal(await evalOn(live, `document.querySelector('[data-testid="conversation-files"]').textContent.includes('原始材料')`), false)
  await evalOn(live, `${bButton}.click()`)
  await waitFor(live, `document.querySelector('[data-testid="conversation-preview"]')?.textContent.includes('仅属于会话B')`)
  await navigate(session.id)
  await waitFor(live, `document.querySelector('[data-testid="conversation-preview"]')?.textContent.includes('不可变的原始材料')`, 5000, 'Switching conversations preserves opened tabs per session')
  // Rapid real RPC queries must never repaint an earlier conversation after navigation settles.
  for (let i = 0; i < 4; i++) {
    await navigate(next.id)
    await navigate(session.id)
  }
  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
  await waitFor(live, originalButton)
  await new Promise(resolve => setTimeout(resolve, 800))
  assert.equal(await evalOn(live, `document.querySelector('[data-testid="conversation-files"]').textContent.includes('会话B')`), false)
  assert.equal(readFileSync(original, 'utf8'), '不可变的原始材料')
  console.log('PASS: switch/rapid-switch retains scoped tabs without leaking sibling conversation files')

  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 600, height: 850, deviceScaleFactor: 1, mobile: false }, live.sid)
  const info = `document.querySelector('button[aria-label=${literal('chat.sessionInfo')}]')`
  await waitFor(live, info)
  await evalOn(live, `${info}.click()`)
  await waitFor(live, originalButton)
  assert.equal(await evalOn(live, `!!document.querySelector('[data-panel-role="document"]')`), false)
  console.log('PASS: compact mode reuses the conversation file drawer')

  // Load real persisted chat links through a fresh window, with no agent/provider calls.
  await live.close()
  app = undefined
  writeFileSync(file, '## 链接目标报告\n\n**重点结论**\n\n- 使用项目文档编辑器渲染\n- 保留对话文件归属\n')
  const sibling = join(session.workingDirectory, '旁边文件.json')
  writeFileSync(sibling, '{"name":"旁边内容"}')
  const denied = join(session.workingDirectory, '读取重试.txt')
  writeFileSync(denied, '重试读取成功')
  const messages = backup.trim().split('\n').map(line => JSON.parse(line))
  messages[0].messageCount = 3
  messages[0].lastFinalMessageId = 'file-link-reply'
  messages.push({ id: 'file-link-reply', type: 'assistant', content: `[打开报告](${file})`, timestamp: Date.now(), isIntermediate: false })
  writeFileSync(transcript, messages.map(message => JSON.stringify(message)).join('\n') + '\n')
  app = await launchApp(fixture)
  live = app
  await waitFor(live, `window.electronAPI && document.querySelector('[data-tutorial="activity-profile"]')`)
  await evalOn(live, `(() => { const url = new URL(location.href); url.search = '?workspaceId=__storyflow_free__&ws=__storyflow_free__&route=allSessions/session/${session.id}'; location.href = url.href })()`)
  const link = `Array.from(document.querySelectorAll('a')).find(e=>e.textContent==='打开报告')`
  await waitFor(live, link)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/继续使用|Continue/.test(b.textContent))?.click()`)
  // Capture only OS action RPCs at the preload transport, so the test never launches an editor/Finder.
  const contexts: Array<{ id: number; name: string }> = []
  live.cdp.on('Runtime.executionContextCreated', event => contexts.push(event.context))
  await live.cdp.send('Runtime.disable', {}, live.sid)
  await live.cdp.send('Runtime.enable', {}, live.sid)
  const preload = contexts.find(context => context.name === 'Electron Isolated Context')
  assert.ok(preload, 'The real preload execution context is available')
  const capture = await live.cdp.send('Runtime.evaluate', { contextId: preload.id, expression: `(() => {
    globalThis.__fileActions = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function(data) {
      const message = JSON.parse(data);
      if (message.type === 'request' && ['shell:openFile','shell:showInFolder'].includes(message.channel)) {
        globalThis.__fileActions.push({channel:message.channel,args:message.args});
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {data:JSON.stringify({id:message.id,type:'response',result:undefined})})));
        return;
      }
      return send.call(this,data);
    };
  })()` }, live.sid)
  assert.equal(capture.exceptionDetails, undefined)
  assert.equal(await evalOn(live, `!!document.querySelector('[data-testid="conversation-files"]')`), false, 'A fresh window defaults closed')
  await evalOn(live, `${link}.click()`)
  const reportVisible = `document.querySelector('[data-testid="conversation-preview"]')?.textContent.includes('链接目标报告')`
  await waitFor(live, reportVisible)
  const siblingButton = `Array.from(document.querySelectorAll('[data-testid="conversation-files"] [role="treeitem"]')).find(e=>e.textContent==='旁边文件.json')`
  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
  await waitFor(live, siblingButton)
  await evalOn(live, `${siblingButton}.click()`)
  await waitFor(live, `document.querySelector('[data-testid="conversation-preview"]')?.textContent.includes('旁边内容')`)
  await clickActionsTrigger()
  await waitFor(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).some(e=>e.textContent.trim()===${literal('common.open')})`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).find(e=>e.textContent.trim()===${literal('common.open')}).click()`)
  await evalOn(live, `new Promise(resolve=>setTimeout(resolve,100))`)
  await clickActionsTrigger()
  await waitFor(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).some(e=>e.textContent.trim()===${literal('conversationFiles.reveal')})`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).find(e=>e.textContent.trim()===${literal('conversationFiles.reveal')}).click()`)
  const actions = await live.cdp.send('Runtime.evaluate', { contextId: preload.id, expression: 'globalThis.__fileActions', returnByValue: true }, live.sid)
  assert.deepEqual(actions.result.value, [{channel:'shell:openFile',args:[sibling]}, {channel:'shell:showInFolder',args:[sibling]}])
  // Closing a link-opened tab and switching sessions back must not replay the old request or steal active selection.
  await evalOn(live, `document.querySelector('[data-panel-role="writing-file-tabs"] [data-tab-id*="验收报告"] [data-tab-close="true"]')?.click()`)
  await waitFor(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length === 1 && document.querySelector('[data-testid="conversation-preview"]')?.textContent.includes('旁边内容')`)
  const peerSession = (await evalOn<Array<{ id: string }>>(live, `window.electronAPI.getSessions()`)).find(s => s.id !== session.id)
  assert.ok(peerSession, 'A sibling conversation exists for round-trip switch verification')
  await navigate(peerSession.id)
  await navigate(session.id)
  await waitFor(live, `document.querySelector('[data-testid="conversation-preview"]')?.textContent.includes('旁边内容')`)
  assert.equal(await evalOn(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length`), 1, 'Closed chat-link tab stays closed across conversation switches')
  assert.equal(await evalOn(live, `document.querySelector('[data-panel-role="writing-file-tabs"] [role="tab"][aria-selected="true"]')?.textContent.includes('旁边文件')`), true, 'Existing active tab retains focus across conversation switches')
  assert.equal(await evalOn(live, `document.querySelector('[data-panel-role="writing-file-tabs"]')?.textContent.includes('验收报告')`), false)
  // Clicking the same message link again still opens and focuses the target file.
  await evalOn(live, `${link}.click()`)
  await waitFor(live, reportVisible, 5000, 'Repeated chat link reselects the original file')

  await evalOn(live, `void (window.__previewBeforeRefresh = document.querySelector('[data-file-viewer-kind]'))`)
  writeFileSync(sibling, '{"name":"新旁边内容"}')
  writeFileSync(join(session.workingDirectory, '刷新标记.txt'), '仅刷新目录')
  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
  await waitFor(live, `document.querySelector('[data-testid="conversation-files"]').textContent.includes('刷新标记.txt')`)
  assert.equal(await evalOn(live, `window.__previewBeforeRefresh === document.querySelector('[data-file-viewer-kind]')`), true, 'Sibling changes preserve the active preview instance')

  chmodSync(denied, 0)
  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
  await waitFor(live, `Array.from(document.querySelectorAll('[data-testid="conversation-files"] [role="treeitem"]')).find(e=>e.textContent==='读取重试.txt')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[data-testid="conversation-files"] [role="treeitem"]')).find(e=>e.textContent==='读取重试.txt').click()`)
  await waitFor(live, `document.querySelector('[data-testid="conversation-preview"]')?.textContent.includes(${literal('textDocument.permission')})`)
  chmodSync(denied, 0o600)
  await clickActionsTrigger()
  await waitFor(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).some(e=>e.textContent.trim()===${literal('textDocument.reloadFile')})`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).find(e=>e.textContent.trim()===${literal('textDocument.reloadFile')}).click()`)
  await waitFor(live, `document.querySelector('[data-testid="conversation-preview"]')?.textContent.includes('重试读取成功')`)
  console.log('PASS: repeated chat link, JSON system-open action, stable preview, filesystem read retry')

  await evalOn(live, `${link}.click()`)
  await waitFor(live, reportVisible)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/继续使用|Continue/.test(b.textContent))?.click()`)
  await waitFor(live, `!document.querySelector('[role="dialog"]')`)
  const shot = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, live.sid) as { data: string }
  writeFileSync('/tmp/storyflow-38-conversation-files.png', Buffer.from(shot.data, 'base64'))
  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="collapse-right-workspace"]').click()`)
  await waitFor(live, `document.querySelector('button[data-testid="expand-right-workspace"]')`, 5000, 'Desktop right panel collapses after clicking collapse button')
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 600, height: 850, deviceScaleFactor: 1, mobile: false }, live.sid)
  await waitFor(live, info)
  assert.equal(await evalOn(live, `!!document.querySelector('[data-testid="conversation-files"]')`), false, 'Layout changes never replay an already-consumed link intent')
  await evalOn(live, `${link}.click()`)
  await waitFor(live, reportVisible)
  assert.equal(await evalOn(live, `!!document.querySelector('[data-panel-role="document"]')`), false)
  assert.equal(await evalOn(live, `!!document.querySelector('[role="dialog"] [data-testid="conversation-preview"]')`), true)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' }, live.sid)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' }, live.sid)
  await live.cdp.send('Emulation.clearDeviceMetricsOverride', {}, live.sid)
  await waitFor(live, toggle)
  assert.equal(await evalOn(live, `!!document.querySelector('[data-testid="conversation-files"]')`), false, 'Closing the compact drawer does not open the desktop dock')
  console.log('PASS: compact chat link opens the drawer and selects its target')

  // Narrow desktop (900px with activity rail) conversation file link must directly maximize right workspace
  // both immediately after shrink AND once the 900px layout has settled.
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 850, deviceScaleFactor: 1, mobile: false }, live.sid)
  await evalOn(live, `document.querySelector('[data-testid="activity-rail-titlebar-actions"] button[aria-expanded="false"]')?.click()`)
  await waitFor(live, `!!document.querySelector('[data-testid="activity-rail-titlebar-actions"] button[aria-expanded="true"]') && !!document.querySelector('button[data-testid="expand-right-workspace"]')`, 5000, '900px desktop with activity rail ready')
  await evalOn(live, `${link}.click()`)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-maximized') === 'true'`, 5000, 'Immediate 900px conversation file link maximizes right workspace')
  await waitFor(live, reportVisible, 5000, 'Immediate 900px conversation file link renders file content')
  await evalOn(live, `document.querySelector('[data-testid="right-workspace-return-to-chat"]')?.click()`)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-yield-stage') === 'right-pane-collapsed'`, 5000, 'Returning from narrow maximized conversation file restores collapsed dock')

  // Also test: 1440px collapsed -> shrink to 900px -> immediate click AND settled click
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 850, deviceScaleFactor: 1, mobile: false }, live.sid)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-yield-stage') === 'expanded' && Math.round(document.querySelector('[data-testid="panel-stack-inset"]')?.getBoundingClientRect().width || 0) >= 1180`, 5000, 'Widened to 1440px expanded before narrow conversation-file shrink')
  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="collapse-right-workspace"]')?.click()`)
  await waitFor(live, `!!document.querySelector('button[data-testid="expand-right-workspace"]')`, 5000, '1440px right pane collapsed')
  await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 850, deviceScaleFactor: 1, mobile: false }, live.sid)
  await evalOn(live, `${link}.click()`)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-maximized') === 'true'`, 5000, '1440->900 immediate conversation file click maximizes on first click')
  await waitFor(live, reportVisible, 5000, '1440->900 immediate click renders report')

  await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="collapse-right-workspace"]')?.click()`)
  await waitFor(live, `!!document.querySelector('button[data-testid="expand-right-workspace"]') && Math.round(document.querySelector('[data-testid="panel-stack-inset"]')?.getBoundingClientRect().width || 9999) <= 665`, 5000, '900px collapsed and main area settled')
  await evalOn(live, `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
  await evalOn(live, `${link}.click()`)
  await waitFor(live, `document.querySelector('[data-testid="panel-stack-inset"]')?.getAttribute('data-right-maximized') === 'true'`, 5000, 'Settled 900px conversation file link maximizes on first click')
  await waitFor(live, reportVisible, 5000, 'Settled 900px conversation file link renders report')
  console.log('PASS: 900px narrow conversation file link opens maximized preview directly (immediate & settled)')
} catch (error) {
  if (app) console.error(await evalOn(app, `document.body.innerText.slice(-5000)`))
  throw error
} finally {
  await app?.close()
  rmSync(fixture, { recursive: true, force: true })
}
