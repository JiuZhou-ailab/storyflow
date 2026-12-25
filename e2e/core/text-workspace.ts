// input: Built Electron app and an isolated conversation with real text files
// output: Raw text, autosave, conflict choice, multi-file navigation and Markdown snapshot acceptance
// pos: Offline Electron acceptance for the file workspace; no provider calls
import { rendererLanguage } from './renderer-language'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchApp, evalOn, waitFor, type LaunchedApp } from '../perf/launch'

async function preloadTransport(live: LaunchedApp) {
  const contexts: Array<{ id: number; name: string }> = []
  live.cdp.on('Runtime.executionContextCreated', event => contexts.push(event.context))
  await live.cdp.send('Runtime.disable', {}, live.sid)
  await live.cdp.send('Runtime.enable', {}, live.sid)
  const preload = contexts.find(context => context.name === 'Electron Isolated Context')!
  assert.ok(preload)
  return async (expression: string) => {
    const result = await live.cdp.send('Runtime.evaluate', { contextId: preload.id, expression, returnByValue: true }, live.sid)
    assert.equal(result.exceptionDetails, undefined)
    return result.result?.value
  }
}

const fixture = mkdtempSync(join(tmpdir(), 'storyflow-text-workspace-'))
let app: LaunchedApp | undefined
const connection = 'perf-fixture-connection'
let command = ''
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const body = await request.json() as { tools?: { function: { name: string } }[] }
  const shell = body.tools?.find(tool => /^bash$/i.test(tool.function.name))
  const run = shell && command.length > 0
  const delta = run ? { tool_calls: [{ index: 0, id: 'edit_' + Date.now(), type: 'function',
    function: { name: shell.function.name, arguments: JSON.stringify({ command }) },
  }] } : { content: '完成' }
  if (run) command = ''
  const sse = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({
    id: 'offline-edit', model: connection, choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`
  return new Response(sse(delta, null) + sse({}, run ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
} })
try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: resolve(import.meta.dirname, '../..'), stdio: 'pipe' })
  const configPath = join(fixture, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  config.workspaces = []; delete config.activeWorkspaceId
  writeFileSync(configPath, JSON.stringify(config))
  app = await launchApp(fixture)
  let live = app
  const { t, literal } = await rendererLanguage(live)
  await waitFor(live, `window.electronAPI && document.querySelector('[data-tutorial="activity-profile"]')`)
  await evalOn(live, `window.electronAPI.switchWorkspace('__storyflow_free__')`)
  await evalOn(live, `(() => { const u = new URL(location.href); u.search = '?workspaceId=__storyflow_free__&ws=__storyflow_free__&route=allSessions'; location.href = u.href })()`)
  await waitFor(live, `document.querySelector('[contenteditable="true"]')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/继续使用|Continue/.test(b.textContent))?.click()`)
  await waitFor(live, `document.querySelector('button[data-testid="expand-right-workspace"]')`)
  await evalOn(live, `document.querySelector('button[data-testid="expand-right-workspace"]').click()`)
  const sessions = await evalOn<Array<{id: string; workingDirectory: string}>>(live, 'window.electronAPI.getSessions()')
  const session = sessions[0]!
  const original = '# 原文\n**不能变粗体**\n'
  const path = join(session.workingDirectory, 'source.txt')
  writeFileSync(path, original)
  const clickFile = async (name: string) => {
    const button = `Array.from(document.querySelectorAll('[data-testid="conversation-files"] [role="treeitem"]')).find(e=>e.textContent===${JSON.stringify(name)})`
    await evalOn(live, `document.querySelector('[data-panel-role="right-workspace-header"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
    await waitFor(live, button)
    await evalOn(live, `${button}.click()`)
  }
  await clickFile('source.txt')
  await waitFor(live, `document.querySelector('[data-testid="text-source"]')?.value === ${JSON.stringify(original)}`)
  assert.equal(await evalOn(live, `document.querySelector('[data-testid="text-source"]').value`), original)
  assert.equal(await evalOn(live, `!!document.querySelector('[data-testid="conversation-preview"] .ProseMirror')`), false)
  assert.equal(readFileSync(path, 'utf8'), original)
  writeFileSync(join(session.workingDirectory, 'data.json'), '{ invalid json\n')
  await clickFile('data.json')
  await waitFor(live, `document.querySelector('[data-testid="text-source"]')?.value === '{ invalid json\\n'`)
  assert.equal(await evalOn(live, `document.querySelectorAll('[data-panel-role="right-workspace-header"] [role="tab"][data-tab-id], [data-panel-role="writing-file-tabs"] [role="tab"]').length`), 2)
  await clickFile('source.txt')
  assert.equal(await evalOn(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length`), 2)
  console.log('PASS: raw text, invalid JSON, unchanged bytes and tab identity')
  await waitFor(live, `document.querySelector('[data-testid="text-source"]')?.value === ${JSON.stringify(original)}`)
  await evalOn(live, `(() => { const e=document.querySelector('[data-testid="text-source"]'); e.focus(); e.setSelectionRange(0,e.value.length) })()`)
  await live.cdp.send('Input.insertText', { text: '# 用户修改\n' }, live.sid)
  const status = `document.querySelector('[data-testid="text-document"] [role="status"]')?.textContent`
  const waitDisk = async (file: string, content: string) => {
    const deadline = Date.now() + 5000
    while (readFileSync(file, 'utf8') !== content) {
      if (Date.now() > deadline) throw new Error(`autosave did not reach ${file}: ${readFileSync(file, 'utf8')}`)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
  const selectSource = `(() => { const e=document.querySelector('[data-testid="text-source"]'); e.focus(); e.setSelectionRange(0,e.value.length) })()`
  const alertText = `document.querySelector('[data-testid="text-document"] [role="alert"]')?.textContent`
  const clickBar = (label: string) => evalOn(live, `Array.from(document.querySelectorAll('[data-testid="text-document"] button')).find(e=>e.textContent===${JSON.stringify(label)}).click()`)
  // The external write lands inside the autosave delay, so the draft always meets a newer disk version.
  const typeAgainstExternalWrite = async (file: string, draft: string, external: string) => {
    await evalOn(live, selectSource)
    await live.cdp.send('Input.insertText', { text: draft }, live.sid)
    writeFileSync(file, external)
    await waitFor(live, `${alertText}?.includes(${literal('textDocument.conflict')})`)
    assert.equal(readFileSync(file, 'utf8'), external)
  }
  await waitDisk(path, '# 用户修改\n')
  await waitFor(live, `${status} === ${literal('textDocument.saved')}`)
  // Delay real RPC responses at the transport boundary to control race ordering.
  const transport = await preloadTransport(live)
  await transport(`(() => {
    const send=WebSocket.prototype.send;
    WebSocket.prototype.send=function(data) {
      const request=JSON.parse(data);
      if (request.type==='request' && request.channel===globalThis.__holdChannel) {
        globalThis.__holdChannel=null;
        const socket=this;
        const intercept=event=>{
          const response=JSON.parse(event.data);
          if(response.id!==request.id)return;
          event.stopImmediatePropagation();socket.removeEventListener('message',intercept,true);
          globalThis.__releaseReply=()=>socket.dispatchEvent(new MessageEvent('message',{data:event.data}));
        };
        socket.addEventListener('message',intercept,true);
      }
      return send.call(this,data);
    };
  })()`)
  const waitReply = async () => {
    for(let i=0;i<100;i++) { if(await transport('!!globalThis.__releaseReply'))return; await new Promise(r=>setTimeout(r,50)) }
    throw new Error('Delayed RPC response did not arrive')
  }
  const releaseReply = () => transport('globalThis.__releaseReply(); globalThis.__releaseReply=null')
  await transport("globalThis.__holdChannel='file:readDocument'")
  const menuPt = await evalOn<{x: number; y: number}>(live, `(() => { const r = document.querySelector('[data-testid="workspace-file-actions-trigger"]').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...menuPt, button: 'left', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...menuPt, button: 'left', clickCount: 1 }, live.sid)
  await waitFor(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).some(e=>e.textContent.trim()===${literal('textDocument.reloadFile')})`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="menuitem"]')).find(e=>e.textContent.trim()===${literal('textDocument.reloadFile')}).click()`)
  await waitReply()
  await evalOn(live, `(() => {const e=document.querySelector('[data-testid="text-source"]');e.focus();e.setSelectionRange(0,e.value.length)})()`)
  await live.cdp.send('Input.insertText',{text:'保存后的新版本'},live.sid)
  await waitFor(live, `${status} === ${literal('textDocument.saved')}`)
  await releaseReply()
  await new Promise(r=>setTimeout(r,100))
  assert.equal(await evalOn(live, `document.querySelector('[data-testid="text-source"]').value`),'保存后的新版本')
  console.log('PASS: late read cannot roll back a newer saved version')

  await typeAgainstExternalWrite(path, '未保存的草稿', 'Agent 的新版本')
  await clickFile('data.json')
  await waitFor(live, `document.querySelector('[role="dialog"]')?.textContent.includes(${literal('textDocument.unsaved')})`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(e=>e.textContent===${literal('common.cancel')}).click()`)
  assert.equal(await evalOn(live, `document.querySelector('[data-testid="text-source"]').value`), '未保存的草稿')
  assert.equal(readFileSync(path,'utf8'),'Agent 的新版本')
  await clickBar(t('textDocument.keepDraft'))
  await waitDisk(path, '未保存的草稿')
  await waitFor(live, `${status} === ${literal('textDocument.saved')} && !${alertText}`)
  await typeAgainstExternalWrite(path, '要放弃的草稿', 'Agent 的第二版')
  await clickFile('data.json')
  await waitFor(live, `document.querySelector('[role="dialog"]')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(e=>e.textContent===${literal('textDocument.discard')}).click()`)
  await waitFor(live, `document.querySelector('[data-testid="text-source"]')?.value === '{ invalid json\\n'`)
  assert.equal(readFileSync(path,'utf8'),'Agent 的第二版')
  console.log('PASS: native input, autosave, conflict keeps both sides until the user chooses, keep/discard')
  const dataPath = join(session.workingDirectory, 'data.json')
  await typeAgainstExternalWrite(dataPath, '窗口关闭草稿', '{ agent json }\n')
  await evalOn(live, `void window.electronAPI.closeWindow()`)
  await waitFor(live, `document.querySelector('[role="dialog"]')?.textContent.includes(${literal('textDocument.unsaved')})`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(e=>e.textContent===${literal('common.cancel')}).click()`)
  await new Promise(resolve => setTimeout(resolve, 3200))
  assert.equal(await evalOn(live, `document.querySelector('[data-testid="text-source"]').value`), '窗口关闭草稿')
  await clickBar(t('textDocument.keepDraft'))
  await waitDisk(dataPath, '窗口关闭草稿')
  console.log('PASS: native window close cancel survives the close timeout')

  await live.close(); app = undefined
  const projectFixture = join(fixture,'project-run')
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', projectFixture, '--scale', '0.01'], { cwd: resolve(import.meta.dirname, '../..'), stdio: 'pipe' })
  const projectConfigPath = join(projectFixture, 'config.json')
  const projectConfig = JSON.parse(readFileSync(projectConfigPath, 'utf8'))
  const project = projectConfig.workspaces[0]
  projectConfig.llmConnections = [{ slug: connection, name: 'Offline edit', providerType: 'pi_compat',
    baseUrl: `http://127.0.0.1:${server.port}/v1`, authType: 'none', models: [connection], defaultModel: connection,
    customEndpoint: { api: 'openai-completions' }, createdAt: Date.now() }]
  projectConfig.defaultLlmConnection = connection
  writeFileSync(projectConfigPath, JSON.stringify(projectConfig))
  const initial = '开头\n\n这里有春风吹过。'
  for (const name of ['remove.md', 'remove.txt', 'move.md', 'move.txt', 'miss.md', 'miss.txt', 'writing.md', 'tracked-writing.md', 'tracked-source.md', 'tracked.txt']) {
    writeFileSync(join(project.rootPath, name), initial)
  }
  const headFile = join(project.rootPath, 'head.md')
  const projectFile = join(project.rootPath,'editor-acceptance.txt')
  writeFileSync(projectFile,'# Project 原文\n')
  const chapterFile = join(project.rootPath,'chapter.md')
  writeFileSync(chapterFile,'# 第一章\n\n开头\n')
  const paragraphs = '长章节正文，记录阅读位置。\n'.repeat(500)
  const longText = paragraphs + '这里有春风吹过。\n'
  writeFileSync(join(project.rootPath, 'long.txt'), longText)
  writeFileSync(join(project.rootPath, 'long.md'), longText)
  const pendingFile = join(project.rootPath, 'pending.txt')
  writeFileSync(pendingFile, paragraphs + '等待跳转')
  writeFileSync(join(project.rootPath, 'directory.txt'), paragraphs + '目录跳转')
  writeFileSync(join(project.rootPath, 'pending.md'), paragraphs + '写作跳转')
  for (const title of ['重建标题', '直接重建', '外删新建', '导入标题']) {
    writeFileSync(join(project.rootPath, title + '.md'), '开头\n\n旧文中的' + title)
  }
  const projectSessions = join(project.rootPath,'.craft-agent','sessions')
  const projectSession = readdirSync(projectSessions)[0]!
  const transcript = join(projectSessions,projectSession,'session.jsonl')
  const header = JSON.parse(readFileSync(transcript,'utf8').split('\n')[0]!)
  const message = {id:'file-link',type:'assistant',content:'[editor-acceptance.txt]('+projectFile+')',timestamp:Date.now()}
  writeFileSync(transcript,JSON.stringify({...header,model:connection,permissionMode:'ask',messageCount:1,lastFinalMessageId:'file-link',lastMessageRole:'assistant'})+'\n'+JSON.stringify(message)+'\n')
  app = await launchApp(projectFixture); live = app
  await waitFor(live, `document.querySelector('[data-tutorial="activity-profile"]')`)
  await evalOn(live, `window.electronAPI.switchWorkspace(${JSON.stringify(project.id)})`)
  await evalOn(live, `(() => { const u=new URL(location.href); u.search=new URLSearchParams({workspaceId:${JSON.stringify(project.id)},ws:${JSON.stringify(project.id)},route:'allSessions/session/${projectSession}'}).toString(); location.href=u.href })()`)
  await waitFor(live, `Array.from(document.querySelectorAll('a')).find(a=>a.textContent==='editor-acceptance.txt')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/继续使用|Continue/.test(b.textContent))?.click()`)
  await evalOn(live, `document.querySelector('button[data-testid="expand-right-workspace"]')?.click()`)
  const clickProjectFile = async (name: string) => {
    const row = `Array.from(document.querySelectorAll('[role="treeitem"]')).find(e=>e.textContent.includes(${JSON.stringify(name)}))`
    await evalOn(live, `document.querySelector('[data-panel-role="writing-file-tabs"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
    await waitFor(live, row)
    await evalOn(live, `${row}.click()`)
  }
  const doc = `document.querySelector('[data-testid="text-document"]')`
  const writingEditor = `${doc}?.querySelector('[contenteditable="true"]')`
  const source = `${doc}.querySelector('[data-testid="text-source"]')`
  const findHit = async (name: string, query = '春风') => {
    await evalOn(live, `document.querySelector('[data-tutorial="activity-search"]').click()`)
    await waitFor(live, `document.activeElement.matches('[cmdk-input]')`)
    await live.cdp.send('Input.insertText', { text: query }, live.sid)
    const hit = `Array.from(document.querySelectorAll('[cmdk-item]')).find(item => item.dataset.value?.startsWith('file:') && item.textContent?.includes(${JSON.stringify(name)}))`
    await waitFor(live, hit, 5000)
    return hit
  }
  const visitFreeChat = async () => {
    await evalOn(live, `document.querySelector('button[aria-label="新建自由对话"]').click()`)
    await waitFor(live, `!document.querySelector('[data-testid="chat-project-badge"]') && !${doc}`)
    await evalOn(live, `document.querySelector('[data-testid="activity-projects"] button[title="新建任务"]').click()`)
    await waitFor(live, `document.querySelector('[data-testid="chat-project-badge"]')`)
    await evalOn(live, `document.querySelector('button[aria-label="展开右侧栏"]')?.click()`)
  }
  const capturePosition = async (name: string) => {
    if (!process.env.CRAFT_E2E_SCREENSHOTS) return
    const shot = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, live.sid)
    writeFileSync(join(process.env.CRAFT_E2E_SCREENSHOTS, name + '.png'), Buffer.from(shot.data, 'base64'))
  }
  const searchState = `${doc}?.querySelector('[data-document-search-state]')?.dataset.documentSearchState`
  const clickTab = async (name: string) => {
    const tab = `document.querySelector('[data-panel-role="writing-file-tabs"] [data-tab-id$="/${name}"] [role="tab"]')`
    await waitFor(live, tab)
    await evalOn(live, `${tab}.click()`)
  }
  // Hold outgoing reads until the search tab is inactive or deleted, including any refresh
  // triggered by a file watcher while the first read is pending.
  const projectTransport = await preloadTransport(live)
  await projectTransport(`(() => {
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function(data) {
      if (globalThis.importPath && JSON.parse(data).channel === 'file:openDialog') {
        const reply = { ...JSON.parse(data), type: 'response', result: [globalThis.importPath] }
        delete globalThis.importPath
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) })))
        return
      }
      if (globalThis.heldReads && data.includes(globalThis.heldFile) && JSON.parse(data).channel === 'file:readDocument') {
        globalThis.heldReads.push(() => send.call(this, data))
        return
      }
      return send.call(this, data)
    }
  })()`)
  const otherReady = `${doc} && ${source}?.value.startsWith('# Project')`
  const pendingReady = `${doc} && ${source}?.value.endsWith('等待跳转')`
  await clickProjectFile('editor-acceptance.txt')
  await waitFor(live, otherReady)
  const holdSearch = async (name: string, query: string) => {
    const hit = await findHit(name, query)
    // A filename match can appear before the content hit has a line number.
    await waitFor(live, `${hit}?.textContent.includes('${name}:')`)
    await projectTransport(`globalThis.heldFile = ${JSON.stringify(name)}; globalThis.heldReads = []`)
    await evalOn(live, `${hit}.click()`)
    // Two Markdown files can share the same mounted editor while the second loads.
    const deadline = Date.now() + 5000
    while (!await projectTransport('globalThis.heldReads.length')) {
      if (Date.now() > deadline) throw new Error(`No pending read for ${name}`)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    await waitFor(live, `${doc} && !${source}`, 5000)
  }
  const releaseReads = () => projectTransport('globalThis.heldReads.forEach(send => send()); globalThis.heldReads = null')
  const leavePendingSearch = async (name: string, query: string) => {
    await holdSearch(name, query)
    await clickTab('editor-acceptance.txt')
    await waitFor(live, otherReady)
    await releaseReads()
  }
  await leavePendingSearch('pending.txt', '等待跳转')
  await clickTab('pending.txt')
  await waitFor(live, pendingReady)
  const selection = `${source}.value.slice(${source}.selectionStart, ${source}.selectionEnd)`
  await waitFor(live, `${selection} === '等待跳转' && ${source}.scrollTop > 1000`, 5000, 'tab return resumes pending search')
  await capturePosition('pending-return')
  await evalOn(live, `${source}.setSelectionRange(103,103); ${source}.scrollTop = 1000`)
  await clickTab('editor-acceptance.txt')
  await waitFor(live, otherReady)
  await clickTab('pending.txt')
  await waitFor(live, pendingReady)
  assert.deepEqual(await evalOn(live, `[${source}.selectionStart, ${source}.selectionEnd, ${source}.scrollTop]`), [103, 103, 1000])
  await evalOn(live, `${source}.focus()`)
  await live.cdp.send('Input.insertText', { text: '续写' }, live.sid)
  await waitDisk(pendingFile, paragraphs.slice(0, 103) + '续写' + paragraphs.slice(103) + '等待跳转')
  console.log('PASS: tab return resumes pending search once and preserves typing position')

  await leavePendingSearch('pending.md', '写作跳转')
  await clickTab('pending.md')
  const writingSelection = `((state) => state && state.doc.textBetween(state.selection.from, state.selection.to))(${writingEditor}?.editor.state)`
  await waitFor(live, `${writingSelection} === '写作跳转'`, 5000, 'writing view resumes pending search')
  await evalOn(live, `${writingEditor}.editor.commands.setTextSelection(103)`)
  await clickTab('editor-acceptance.txt')
  await waitFor(live, otherReady)
  await clickTab('pending.md')
  await waitFor(live, `${writingEditor}?.textContent.endsWith('写作跳转') && ${writingEditor}.editor.state.selection.from === 103`)
  assert.equal(await evalOn(live, writingSelection), '')
  console.log('PASS: writing view resumes a delayed search only once')

  for (const [title, switchTabs] of [['重建标题', true], ['直接重建', false]] as const) {
    const name = title + '.md'
    if (switchTabs) await leavePendingSearch(name, title)
    else await holdSearch(name, title)
    await evalOn(live, `document.querySelector('[data-panel-role="writing-file-tabs"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
    const row = `document.querySelector('[role="treeitem"] [title="${name}"]')`
    await waitFor(live, row)
    await evalOn(live, `${row}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }))`)
    const remove = `Array.from(document.querySelectorAll('[role="menuitem"]')).find(item => item.textContent.trim() === ${literal('writing.deleteFile.title')})`
    await waitFor(live, remove)
    await evalOn(live, `(() => {
      const confirm = window.confirm
      window.confirm = () => true
      try { ${remove}.click() } finally { window.confirm = confirm }
    })()`)
    await waitFor(live, `!document.querySelector('[data-tab-id$="/${name}"]') && !${row}`)
    if (!switchTabs) await releaseReads()
    await evalOn(live, `document.querySelector('[data-workspace-action="create-file"]').click()`)
    await waitFor(live, `document.activeElement.matches('[role="dialog"] input')`)
    await live.cdp.send('Input.insertText', { text: name }, live.sid)
    await evalOn(live, `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`)
    await waitFor(live, `${writingEditor}?.textContent === '${title}' && !document.querySelector('[role="dialog"]')`)
    assert.equal(await evalOn(live, writingSelection), '', name + ' must not inherit a search selection')
    assert.equal(await evalOn(live, searchState), undefined)
    assert.equal(await evalOn(live, `${writingEditor}.contains(document.activeElement)`), false)
    console.log('PASS: deleted search target does not select a new title', name)
  }

  // External deletion leaves the inactive tab and its pending search intact.
  const replacements = []
  for (const title of ['外删新建', '导入标题']) {
    const name = title + '.md'
    await leavePendingSearch(name, title)
    await evalOn(live, `document.querySelector('[data-panel-role="writing-file-tabs"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
    const row = `document.querySelector('[role="treeitem"] [title="${name}"]')`
    await waitFor(live, row)
    rmSync(join(project.rootPath, name))
    await evalOn(live, `window.dispatchEvent(new Event('focus'))`)
    await waitFor(live, `!${row}`)
    assert.ok(await evalOn(live, `!!document.querySelector('[data-tab-id$="/${name}"]')`), name + ' tab must remain open')

    if (title === '外删新建') {
      await evalOn(live, `document.querySelector('[data-workspace-action="create-file"]').click()`)
      await waitFor(live, `document.activeElement.matches('[role="dialog"] input')`)
      await live.cdp.send('Input.insertText', { text: name }, live.sid)
      await evalOn(live, `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`)
    } else {
      // Supply a real File through the attachment bridge and stub only the native picker reply.
      const input = await evalOn(live, `(() => {
        const e = document.body.appendChild(document.createElement('input'))
        e.type = 'file'
        e.hidden = true
        e.id = 'import-source'
        return e.id
      })()`)
      const sourcePath = join(fixture, name)
      writeFileSync(sourcePath, '# ' + title + '\n')
      const { root } = await live.cdp.send('DOM.getDocument', {}, live.sid)
      const { nodeId } = await live.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#' + input }, live.sid)
      await live.cdp.send('DOM.setFileInputFiles', { nodeId, files: [sourcePath] }, live.sid)
      const picked = await evalOn(live, `(() => {
        const e = document.getElementById('import-source')
        const path = window.electronAPI.getFilePath(e.files[0])
        e.remove()
        return path
      })()`)
      assert.ok(picked)
      await projectTransport(`globalThis.importPath = ${JSON.stringify(picked)}`)
      await evalOn(live, `document.querySelector('[data-tutorial="writing-catalog"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }))`)
      const action = `Array.from(document.querySelectorAll('[role="menuitem"]')).find(item => item.textContent.trim() === ${literal('writing.importFile.menu')})`
      await waitFor(live, action)
      await evalOn(live, `${action}.click()`)
    }
    await waitFor(live, `${writingEditor}?.textContent === '${title}' && !document.querySelector('[role="dialog"], [role="menuitem"]')`)
    await capturePosition(name + '-before-typing')
    const selected = await evalOn(live, writingSelection)
    const focused = await evalOn(live, `${writingEditor}.contains(document.activeElement)`)
    const search = await evalOn(live, searchState)
    await live.cdp.send('Input.insertText', { text: '直接输入' }, live.sid)
    const afterTyping = await evalOn(live, `${writingEditor}.textContent`)
    replacements.push({ name, selected, focused, search, afterTyping })
  }
  assert.deepEqual(replacements, ['外删新建', '导入标题'].map(title => ({
    name: title + '.md', selected: '', focused: false, search: undefined, afterTyping: title,
  })), 'external deletion followed by create/import must preserve the title and focus')
  console.log('PASS: external deletion followed by create/import preserves the title and focus')

  // Use a fresh file so the previous edit cannot satisfy the read from a cached draft.
  await leavePendingSearch('directory.txt', '目录跳转')
  await clickProjectFile('directory.txt')
  await waitFor(live, `${doc} && ${source}?.value.endsWith('目录跳转')`)
  assert.equal(await evalOn(live, selection), '', 'directory open cancels pending search')
  assert.equal(await evalOn(live, searchState), undefined)
  console.log('PASS: explicit directory open cancels pending search')

  for (const name of ['remove.md', 'remove.txt', 'move.md', 'move.txt']) {
    const file = join(project.rootPath, name)
    await clickProjectFile(name)
    if (name.endsWith('.md')) {
      await waitFor(live, `${writingEditor}?.textContent.includes('春风')`)
      await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent==='原文').click()`)
    }
    await waitFor(live, `${source}?.value === ${JSON.stringify(initial)}`)
    const removed = name.startsWith('remove')
    const next = removed ? initial.replace('春风', '微风') : '新增段落\n\n' + initial
    await capturePosition(name + '-before')
    let hit = removed ? await findHit(name) : ''
    if (name === 'remove.md' || name === 'move.txt') {
      await evalOn(live, `window.electronAPI.sessionCommand('${projectSession}', {type:'setPermissionMode', mode:'allow-all'})`)
      const edit = `printf '%s' '${next}' > ${name}`
      command = edit
      await evalOn(live, `window.electronAPI.sendMessage('${projectSession}', '修改${name}')`)
      // Model startup and tool execution are separate from the editor's autosave delay.
      const deadline = Date.now() + 30_000
      for (;;) {
        const tool = await evalOn(live, `window.electronAPI.getSessionMessages('${projectSession}').then(session =>
          session.messages.find(message => message.role === 'tool' && message.toolInput?.command === ${JSON.stringify(edit)}))`)
        if (tool?.toolStatus === 'completed') break
        if (tool?.isError || Date.now() > deadline) throw new Error(`Session edit failed for ${name}: ${JSON.stringify(tool)}`)
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.equal(readFileSync(file, 'utf8'), next)
    } else {
      writeFileSync(file, next)
    }
    if (!removed) hit = await findHit(name)
    assert.equal(await evalOn(live, `${source}.value`), initial)
    await evalOn(live, `${hit}.click()`)
    await waitFor(live, `${source}?.value === ${JSON.stringify(next)}`)
    assert.equal(await evalOn(live, searchState), undefined, name)
    assert.equal(await evalOn(live, `${doc}.querySelector('[data-document-search-state] [role="status"]')?.textContent ?? ''`), '', name)
    await capturePosition(name + '-after')
    console.log('PASS: current search notice after disk edit in ' + name)
  }
  await clickProjectFile('editor-acceptance.txt')
  await waitFor(live, `document.querySelector('[data-testid="text-source"]')?.value === ${JSON.stringify('# Project 原文\n')}`).catch(async error => { console.log(await evalOn(live, 'document.body.innerText')); throw error })
  await evalOn(live, `(() => { const e=document.querySelector('[data-testid="text-source"]'); e.focus(); e.setSelectionRange(0,e.value.length) })()`)
  await live.cdp.send('Input.insertText', {text:'Project 已保存\n'},live.sid)
  await waitDisk(projectFile,'Project 已保存\n')
  await waitFor(live, `${status} === ${literal('textDocument.saved')}`)
  console.log('PASS: Project tree opens original text and saves through the same editor')

  await clickProjectFile('chapter.md')
  await waitFor(live, `${doc}?.dataset.documentView === 'writing' && ${doc}.querySelector('[contenteditable="true"]')?.textContent.includes('开头')`)
  await evalOn(live, `${writingEditor}.editor.commands.setTextSelection(${writingEditor}.editor.state.doc.content.size - 1); ${writingEditor}.editor.view.focus()`)
  await live.cdp.send('Input.insertText', {text:'写作视图输入'},live.sid)
  // Writing view autosaves; no explicit save is needed.
  const deadline = Date.now() + 5000
  while (!readFileSync(chapterFile,'utf8').includes('写作视图输入')) {
    if (Date.now() > deadline) throw new Error('writing view did not autosave: '+readFileSync(chapterFile,'utf8'))
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent===${literal('textDocument.viewSource')}).click()`)
  await waitFor(live, `${doc}.dataset.documentView === 'source' && document.querySelector('[data-testid="text-source"]')?.value.includes('写作视图输入')`)
  writeFileSync(chapterFile,'# 第一章\n\nagent 改写\n')
  // Project trees resync from disk when the window regains focus.
  await evalOn(live, `window.dispatchEvent(new Event('focus'))`)
  await waitFor(live, `document.querySelector('[data-testid="text-source"]')?.value === ${JSON.stringify('# 第一章\n\nagent 改写\n')}`)
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent===${literal('textDocument.viewWriting')}).click()`)
  await waitFor(live, `${doc}.querySelector('[contenteditable="true"]')?.textContent.includes('agent 改写')`)
  console.log('PASS: Markdown writing and source views share one autosaved draft that follows disk changes')

  const projectFileRow = (name: string) =>
    `Array.from(document.querySelectorAll('[role="treeitem"]')).find(e=>e.textContent.includes(${JSON.stringify(name)}))`
  const clearChapter = `(() => {
    const editor = ${writingEditor}.editor;
    editor.view.dom.focus();
    if (!editor.isFocused || !editor.chain().selectAll().deleteSelection().run() || !editor.isEmpty) {
      throw new Error('Could not clear chapter with the writing editor focused');
    }
  })()`
  // Issue #168: repeat the first edit of a saved chapter via both persistence paths.
  for (const saveBeforeSwitch of [true, false]) {
    const originalChapter = '# 第一章\n\n清空前有正文\n'
    writeFileSync(chapterFile, originalChapter)
    await evalOn(live, `window.dispatchEvent(new Event('focus'))`)
    await waitFor(live, `${writingEditor}?.textContent.includes('清空前有正文')`)
    await evalOn(live, `document.querySelector('[data-panel-role="writing-file-tabs"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
    await waitFor(live, projectFileRow('editor-acceptance.txt'))
    await evalOn(live, saveBeforeSwitch ? `${clearChapter}; ${projectFileRow('editor-acceptance.txt')}.click()` : clearChapter)
    if (!saveBeforeSwitch) {
      await waitDisk(chapterFile, '')
      await clickProjectFile('editor-acceptance.txt')
    }
    await waitFor(live, `document.querySelector('[data-testid="text-source"]')?.value === 'Project 已保存\\n'`)
    assert.equal(readFileSync(chapterFile, 'utf8'), '', 'Clearing a chapter must save zero bytes')
    await clickProjectFile('chapter.md')
    await waitFor(live, `${writingEditor}?.textContent === '' && ${doc}.querySelector('[data-editor-synced-path]')?.dataset.editorSyncedPath === ${JSON.stringify(realpathSync(chapterFile))}`)
  }
  console.log('PASS: clearing Markdown persists on immediate switch and autosave, and reopening reads an empty file')

  // A live draft must survive a failed Markdown serialization and remain retryable.
  await evalOn(live, `(() => {
    const editor = ${writingEditor}.editor;
    const original = editor.getMarkdown;
    window.__restoreMarkdownSerializer = () => { editor.getMarkdown = original; delete window.__restoreMarkdownSerializer };
    editor.getMarkdown = () => { throw new Error('snapshot unavailable') };
    editor.view.dom.focus();
  })()`)
  await live.cdp.send('Input.insertText', {text:'序列化失败时的草稿'}, live.sid)
  await evalOn(live, `${writingEditor}.dispatchEvent(new KeyboardEvent('keydown', {key: 's', metaKey: true, bubbles: true}))`)
  await waitFor(live, `${alertText}?.includes(${literal('writing.snapshotSaveBlocked')})`)
  assert.equal(await evalOn(live, `window.requestDocumentLeave()`), false)
  await clickProjectFile('editor-acceptance.txt')
  await waitFor(live, `${status} === ${literal('textDocument.unsaved')}`)
  assert.equal(await evalOn(live, `${writingEditor}?.textContent`), '序列化失败时的草稿')
  assert.equal(readFileSync(chapterFile, 'utf8'), '')
  await evalOn(live, `window.__restoreMarkdownSerializer()`)
  assert.equal(await evalOn(live, `window.requestDocumentLeave()`), true)
  assert.equal(readFileSync(chapterFile, 'utf8'), '序列化失败时的草稿')
  await waitFor(live, `!${alertText} && ${status} === ${literal('textDocument.saved')}`)
  console.log('PASS: an unavailable Markdown snapshot blocks save and leave, retains the draft and can be retried')

  // Opening, switching views and following a disk change must never rewrite untouched bytes.
  const irregular = 'Setext 标题\n===\n\n* 星号列表\n+ 加号列表\n\n*强调* 与 __粗体__  \n行尾两个空格\n\n| a | b |\n|---|:-:|\n| 1 | 2 |\n\n<div>原样 HTML</div>\n'
  const irregularFile = join(project.rootPath,'irregular.md')
  writeFileSync(irregularFile, irregular)
  await evalOn(live, `window.dispatchEvent(new Event('focus'))`)
  await waitFor(live, `document.querySelector('[data-panel-role="writing-file-tabs"]')`)
  await evalOn(live, `document.querySelector('[data-panel-role="writing-file-tabs"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
  await waitFor(live, `Array.from(document.querySelectorAll('[role="treeitem"]')).find(e=>e.textContent.includes('irregular.md'))`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="treeitem"]')).find(e=>e.textContent.includes('irregular.md')).click()`)
  await waitFor(live, `${doc}?.dataset.documentView === 'writing' && ${doc}.querySelector('[contenteditable="true"]')?.textContent.includes('星号列表')`)
  await new Promise(resolve => setTimeout(resolve, 2000))
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent===${literal('textDocument.viewSource')}).click()`)
  await waitFor(live, `${doc}.dataset.documentView === 'source'`)
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent===${literal('textDocument.viewWriting')}).click()`)
  const irregularExternal = irregular + '\n外部追加\n'
  writeFileSync(irregularFile, irregularExternal)
  await evalOn(live, `window.dispatchEvent(new Event('focus'))`)
  await waitFor(live, `${doc}.querySelector('[contenteditable="true"]')?.textContent.includes('外部追加')`)
  await new Promise(resolve => setTimeout(resolve, 2000))
  assert.equal(readFileSync(irregularFile,'utf8'), irregularExternal)
  console.log('PASS: viewing irregular Markdown in either view never rewrites its bytes')

  const openSource = async (name: string) => {
    await clickProjectFile(name)
    await waitFor(live, `${source}?.getAttribute('aria-label').endsWith('/${name}') && ${source}.value.startsWith('长章节')`)
  }
  const sourcePosition = `[${source}.selectionStart, ${source}.scrollTop]`
  await clickProjectFile('long.md')
  await waitFor(live, `${writingEditor}?.textContent.includes('长章节')`)
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent==='原文').click()`)
  await waitFor(live, `${source}?.value.startsWith('长章节')`)
  await evalOn(live, `${source}.setSelectionRange(2712,2712); ${source}.scrollTop = 4000`)
  await openSource('long.txt')
  await evalOn(live, `${source}.setSelectionRange(2095,2095); ${source}.scrollTop = 3000`)
  await openSource('long.md')
  const markdownPosition = await evalOn(live, sourcePosition)
  await openSource('long.txt')
  const txtPosition = await evalOn(live, sourcePosition)
  assert.deepEqual({ markdownPosition, txtPosition }, { markdownPosition: [2712, 4000], txtPosition: [2095, 3000] })
  console.log('PASS: Markdown source and txt independently restore caret and scroll on chapter switches')

  await openSource('long.md')
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent==='写作').click()`)
  const longChapter = `${writingEditor}?.textContent.includes('长章节')`
  await waitFor(live, longChapter)
  const scroller = `(${writingEditor}).closest('.tiptap-editor-content')`
  await evalOn(live, `${writingEditor}.editor.commands.setTextSelection(703); ${scroller}.scrollTop = 3000`)
  await visitFreeChat()
  await clickProjectFile('long.md')
  await waitFor(live, longChapter)
  assert.deepEqual(await evalOn(live, `[${writingEditor}.editor.state.selection.head, ${scroller}.scrollTop]`), [703, 3000])
  console.log('PASS: writing caret and scroll survive a trip to free chat')

  const search = async (name: string, writing: boolean) => {
    const hit = await findHit(name)
    await evalOn(live, `${hit}.click()`)
    await waitFor(live, writing
      ? `((state) => state && state.doc.textBetween(state.selection.from, state.selection.to) === '春风')(${writingEditor}?.editor.state) && ${scroller}.scrollTop > 1000`
      : `${source}?.value.slice(${source}.selectionStart, ${source}.selectionEnd) === '春风' && ${source}.scrollTop > 1000`, 5000)
  }
  const switchView = async (label: string) => {
    await waitFor(live, `${doc} && Array.from(${doc}.querySelectorAll('[role="radio"]')).some(e=>e.textContent==='${label}')`)
    await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent==='${label}').click()`)
    await waitFor(live, label === '写作' ? longChapter : `${source}?.value.startsWith('长章节')`)
  }
  for (const view of ['写作', '原文', 'txt']) {
    const writing = view === '写作'
    const name = view === 'txt' ? 'long.txt' : 'long.md'
    if (view === '原文') await switchView('原文')
    const move = writing
      ? `${writingEditor}.editor.commands.setTextSelection(103); ${scroller}.scrollTop = 1000`
      : `${source}.setSelectionRange(103,103); ${source}.scrollTop = 1000`
    const position = writing
      ? `[${writingEditor}.editor.state.selection.from, ${writingEditor}.editor.state.selection.to, ${scroller}.scrollTop]`
      : `[${source}.selectionStart, ${source}.selectionEnd, ${source}.scrollTop]`
    await search(name, writing)
    await capturePosition(view + '-hit')
    await evalOn(live, move)
    await visitFreeChat()
    await waitFor(live, writing ? longChapter : `${doc} && ${source}?.value.startsWith('长章节')`, 5000)
    assert.deepEqual(await evalOn(live, position), [103, 103, 1000], view + ' after free chat')
    await capturePosition(view + '-return')
    await search(name, writing)
    await evalOn(live, move)
    if (view !== 'txt') {
      await switchView(writing ? '原文' : '写作')
      await switchView(view)
    } else {
      await visitFreeChat()
      await waitFor(live, `${doc} && ${source}?.value.startsWith('长章节')`)
    }
    assert.deepEqual(await evalOn(live, position), [103, 103, 1000], view + ' after second search and return')
    await evalOn(live, writing ? `${writingEditor}.editor.view.focus()` : `${source}.focus()`)
    const inserted = view + '新字'
    await live.cdp.send('Input.insertText', { text: inserted }, live.sid)
    const body = writing ? `${writingEditor}.textContent` : `${source}.value`
    await waitFor(live, `${body}.includes('${inserted}') && ${body}.includes('这里有春风吹过')`, 5000)
    const diskDeadline = Date.now() + 5000
    while (!readFileSync(join(project.rootPath, name), 'utf8').includes(inserted)) {
      if (Date.now() > diskDeadline) throw new Error(`search return edit did not save ${name}`)
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.match(readFileSync(join(project.rootPath, name), 'utf8'), /这里有春风吹过/)
    console.log('PASS: one jump per search and safe typing after return in ' + view)
  }

  // A Markdown hit hidden in frontmatter is consumed by writing view as a
  // not-visible result, then consumed once by source view. A later round trip
  // restores the source position instead of selecting the hit again.
  writeFileSync(headFile, '---\ntitle: 春风渡\n---\n正文\n')
  await evalOn(live, `window.dispatchEvent(new Event('focus'))`)
  await waitFor(live, `Array.from(document.querySelectorAll('[role="treeitem"]')).some(e=>e.textContent.includes('head.md'))`)
  await clickProjectFile('head.md')
  await waitFor(live, `${writingEditor}?.textContent.includes('正文')`)
  const headHit = await findHit('head.md', '春风渡')
  await evalOn(live, `${headHit}.click()`)
  await waitFor(live, `${doc}?.querySelector('[data-document-search-state]')?.dataset.documentSearchState === 'not-visible'`)
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent==='原文').click()` )
  await waitFor(live, `${doc}?.dataset.documentView === 'source' && ${source}?.value.includes('title: 春风渡')`)
  await waitFor(live, `${source}?.value.slice(${source}.selectionStart, ${source}.selectionEnd) === '春风渡'`)
  assert.equal(await evalOn(live, searchState), 'located')
  await evalOn(live, `(() => { const e=${source}; e.focus(); e.setSelectionRange(0,0); e.scrollTop=0 })()`)
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent==='写作').click()` )
  await waitFor(live, `${doc}?.dataset.documentView === 'writing' && ${writingEditor}?.textContent.includes('正文')`)
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent==='原文').click()` )
  await waitFor(live, `${doc}?.dataset.documentView === 'source' && ${source}?.value.includes('title: 春风渡')`)
  assert.deepEqual(await evalOn(live, `[${source}.selectionStart, ${source}.selectionEnd, ${source}.scrollTop]`), [0, 0, 0])
  console.log('PASS: hidden frontmatter search jumps once in source view and preserves its position')

  // Search status is a snapshot of the jump. Any later edit hides it without
  // changing the selection or the document content. Keep one real check per view.
  const snapshotFiles = {
    '写作': 'long.md',
    '原文': 'long.md',
    txt: 'long.txt',
  } as const
  for (const view of ['写作', '原文', 'txt'] as const) {
    const writing = view === '写作'
    const name = snapshotFiles[view]
    await clickProjectFile(name)
    if (view === '写作') {
      await switchView('写作')
    } else if (view === '原文') {
      await switchView('原文')
    }
    await waitFor(live, writing ? longChapter : `${source}?.value.startsWith('长章节')`)
    const hit = await findHit(name)
    await evalOn(live, `${hit}.click()`)
    await waitFor(live, writing
      ? `((state) => state && state.doc.textBetween(state.selection.from, state.selection.to) === '春风')(${writingEditor}?.editor.state)`
      : `${source}?.value.slice(${source}.selectionStart, ${source}.selectionEnd) === '春风'`)
    assert.equal(await evalOn(live, searchState), 'located', view)
    if (writing) {
      await evalOn(live, `${writingEditor}.editor.commands.insertContentAt(${writingEditor}.editor.state.doc.content.size - 1, '字')`)
    } else {
      await evalOn(live, `(() => { const e=${source}; e.focus(); e.setSelectionRange(e.value.length,e.value.length) })()`)
      await live.cdp.send('Input.insertText', { text: '字' }, live.sid)
    }
    await waitFor(live, writing ? `${writingEditor}?.textContent.includes('字')` : `${source}?.value.endsWith('字')`)
    assert.equal(await evalOn(live, searchState), undefined, view + ' hides notice after edit')
    const body = writing ? `${writingEditor}?.textContent` : `${source}?.value`
    assert.equal(await evalOn(live, `${body}.includes('春风')`), true, view + ' keeps text')
    console.log('PASS: search notice snapshot hides after an edit in ' + view)
  }

  // Once a source view declines a stale jump, later edits must not make it
  // consume that same search and replace the file header.
  writeFileSync(headFile, '---\ntitle: 春风渡\n---\n正文\n')
  await evalOn(live, `window.dispatchEvent(new Event('focus'))`)
  await clickProjectFile('head.md')
  await waitFor(live, `${doc} && Array.from(${doc}.querySelectorAll('[role="radio"]')).some(e=>e.textContent==='写作')`)
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent==='写作').click()`)
  await waitFor(live, `${writingEditor}?.textContent.includes('正文')`)
  const editedHeadHit = await findHit('head.md', '春风渡')
  await evalOn(live, `${editedHeadHit}.click()`)
  await waitFor(live, `${searchState} === 'not-visible'`)
  await evalOn(live, `${writingEditor}.editor.commands.insertContentAt(${writingEditor}.editor.state.doc.content.size - 1, '字')`)
  await waitFor(live, `${writingEditor}?.textContent.includes('字')`)
  const editedHeadDeadline = Date.now() + 5000
  while (!readFileSync(headFile, 'utf8').includes('字')) {
    if (Date.now() > editedHeadDeadline) throw new Error('edited frontmatter search did not save')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  await waitFor(live, `${doc} && Array.from(${doc}.querySelectorAll('[role="radio"]')).some(e=>e.textContent==='原文')`)
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent==='原文').click()`)
  await waitFor(live, `${doc}?.dataset.documentView === 'source' && ${source}?.value.includes('字')`)
  const addedCharacter = await evalOn<number>(live, `${source}.value.indexOf('字')`)
  await evalOn(live, `(() => { const e=${source}; e.focus(); e.setSelectionRange(${addedCharacter}, ${addedCharacter + 1}) })()`)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, live.sid)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, live.sid)
  assert.deepEqual(await evalOn(live, `[${source}.selectionStart, ${source}.selectionEnd]`), [addedCharacter, addedCharacter], 'cursor stays after deleting the added character')
  const sourcePositionAfterDelete = await evalOn<[number, number, number]>(live, `[${source}.selectionStart, ${source}.selectionEnd, ${source}.scrollTop]`)
  const assertHandledSourceState = async (label: string) => {
    assert.deepEqual(await evalOn(live, `[${source}.selectionStart, ${source}.selectionEnd, ${source}.scrollTop]`), sourcePositionAfterDelete, label + ' restores source position')
    assert.notEqual(await evalOn(live, `${source}.value.slice(${source}.selectionStart, ${source}.selectionEnd)`), '春风渡', label + ' does not select the hit')
    assert.equal(await evalOn(live, searchState), undefined, label + ' hides handled not-visible notice')
  }
  assert.equal(await evalOn(live, `${source}.value.includes('title: 春风渡')`), true)
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent==='写作').click()`)
  await waitFor(live, `${writingEditor}?.textContent.includes('正文')`)
  assert.equal(await evalOn(live, searchState), undefined, 'writing view hides handled not-visible notice')
  await evalOn(live, `Array.from(${doc}.querySelectorAll('[role="radio"]')).find(e=>e.textContent==='原文').click()`)
  await waitFor(live, `${doc}?.dataset.documentView === 'source' && ${source}?.value.includes('title: 春风渡')`)
  await assertHandledSourceState('writing/source round trip')
  await visitFreeChat()
  await clickProjectFile('head.md')
  await waitFor(live, `${doc} && ${source}?.value.includes('title: 春风渡')`)
  assert.equal(await evalOn(live, searchState), undefined, 'free chat return hides handled not-visible notice')
  await assertHandledSourceState('free chat round trip')
  assert.equal(await evalOn(live, `${source}.value.includes('title: 春风渡')`), true)
  assert.equal(readFileSync(headFile, 'utf8').includes('title: 春风渡'), true)
  console.log('PASS: handled not-visible search stays silent across view and free chat remounts')

} finally {
  server.stop(true)
  await app?.close()
  rmSync(fixture, { recursive: true, force: true })
}
