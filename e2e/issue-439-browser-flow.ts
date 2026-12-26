// Repro for PR #647 / issue #439. Uses a temporary fixture and isolated Electron profile.
// It never reads or writes the system clipboard.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchApp, evalOn, callOn, waitFor, type LaunchedApp } from './perf/launch.ts'

const root = resolve(import.meta.dir, '..')
const evidenceDir = join(root, 'docs/evidence/issue-439')
const fixture = mkdtempSync(join(tmpdir(), 'storyflow-439-browser-flow-'))
const guidePath = join(fixture, '.craft-agent', 'docs', 'browser-tools.md')
const connection = 'browser-flow-fixture'
let app: LaunchedApp | undefined
let requestCount = 0

async function waitForSessionProcessing(live: LaunchedApp, sessionId: string, expected: boolean, timeoutMs: number, label: string) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const processing = await callOn<boolean>(live, `async function(id) { return Boolean((await window.electronAPI.getSessionMessages(id))?.isProcessing) }`, [sessionId])
    if (processing === expected) return
    await Bun.sleep(50)
  }
  throw new Error(`session processing timeout: ${label}`)
}

async function waitForAssistantText(live: LaunchedApp, sessionId: string, text: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = await callOn<boolean>(live, `async function(args) { const session = await window.electronAPI.getSessionMessages(args.id); return (session?.messages ?? []).some(message => JSON.stringify(message.content ?? '').includes(args.text)) }`, [{ id: sessionId, text }])
    if (found) return
    await Bun.sleep(100)
  }
  throw new Error(`assistant text timeout: ${text}`)
}

async function settleRenderer(live: LaunchedApp, label: string) {
  const deadline = Date.now() + 8_000
  let state = { hasBrowserLabel: false, hasBanner: false, width: 0 }
  while (Date.now() < deadline) {
    await Bun.sleep(100)
    state = await evalOn<typeof state>(live, `(() => {
      const text = document.body.innerText
      const browserLabel = /浏览器|Browser/.test(text)
      const banner = /AI 正在操作此网页|AI is operating|已接管网页|AI tool calls are paused|人工接管/.test(text)
      const widths = Array.from(document.querySelectorAll('*'))
        .filter(element => /浏览器|Browser/.test(element.textContent ?? ''))
        .map(element => element.getBoundingClientRect().width)
      return { hasBrowserLabel: browserLabel, hasBanner: banner, width: Math.max(0, ...widths) }
    })()`)
    if (state.hasBrowserLabel && state.hasBanner) return state
  }
  throw new Error(`${label} layout did not settle: ${JSON.stringify(state)}`)
}

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  if (!new URL(request.url).pathname.endsWith('/chat/completions')) return new Response('not found', { status: 404 })
  const body = await request.json() as { tools?: Array<{ function?: { name?: string } }>; messages?: Array<{ role?: string }> }
  const browserTool = body.tools?.find(tool => tool.function?.name === 'browser_tool' || tool.function?.name?.endsWith('browser_tool'))?.function?.name ?? 'browser_tool'
  const readTool = body.tools?.find(tool => tool.function?.name === 'read')?.function?.name ?? 'read'
  const toolResults = body.messages?.filter(message => message.role === 'tool').length ?? 0
  requestCount += 1
  const sse = (delta: object, finishReason: string | null) => `data: ${JSON.stringify({ id: 'browser-flow', model: connection, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
  let command: string | null = null
  if (toolResults === 0) {
    return new Response([sse({ role: 'assistant' }, null), sse({ tool_calls: [{ index: 0, id: `read_${requestCount}`, type: 'function', function: { name: readTool, arguments: JSON.stringify({ path: guidePath }) } }] }, null), sse({}, 'tool_calls'), 'data: [DONE]\n\n'].join(''), { headers: { 'content-type': 'text/event-stream' } })
  }
  if (toolResults === 1) command = 'navigate https://example.com'
  else if (toolResults === 2) command = 'wait text __storyflow_never__ 500'
  else if (toolResults === 3) command = 'snapshot'
  else if (toolResults === 4) command = 'screenshot --png'
  if (command) {
    return new Response([sse({ role: 'assistant' }, null), sse({ tool_calls: [{ index: 0, id: `browser_call_${requestCount}`, type: 'function', function: { name: browserTool, arguments: JSON.stringify({ command }) } }] }, null), sse({}, 'tool_calls'), 'data: [DONE]\n\n'].join(''), { headers: { 'content-type': 'text/event-stream' } })
  }
  return new Response(sse({ role: 'assistant', content: 'Browser flow complete.' }, null) + sse({}, 'stop') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
} })

try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: root, stdio: 'pipe' })
  const configPath = join(fixture, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const workspace = config.workspaces[0]
  config.llmConnections = [{ slug: connection, name: 'Browser flow fixture', providerType: 'pi_compat', baseUrl: `http://127.0.0.1:${server.port}/v1`, authType: 'none', models: [connection], defaultModel: connection, customEndpoint: { api: 'openai-completions' }, createdAt: Date.now() }]
  config.defaultLlmConnection = connection
  writeFileSync(configPath, JSON.stringify(config))
  mkdirSync(join(fixture, '.craft-agent', 'docs'), { recursive: true })
  writeFileSync(guidePath, '# Browser tools\nUse browser_tool for browser automation.\n')
  app = await launchApp(fixture, { userDataDir: join(fixture, 'electron-profile') })
  const live = { ...app, sid: app.sid }
  await waitFor(live, `document.querySelector('[data-tutorial="activity-profile"]')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/继续使用|Continue/.test(b.textContent))?.click()`)
  const session = await callOn<{ id: string }>(live, `async function(workspaceId, connection) {
    await window.electronAPI.switchWorkspace(workspaceId)
    const session = await window.electronAPI.createSession(workspaceId, { name: 'Browser flow', permissionMode: 'allow-all', llmConnection: connection, model: connection })
    const u = new URL(location.href); u.search = new URLSearchParams({ workspaceId, ws: workspaceId, route: 'allSessions/session/' + session.id }).toString(); location.href = u.href
    return session
  }`, [workspace.id, connection])
  await waitFor(live, `document.querySelector('[contenteditable="true"]')`)
  await waitFor(live, `location.search.includes(${JSON.stringify(session.id)}) && window.electronAPI?.sendMessage`)
  await callOn(live, `async function(id) { await window.electronAPI.sendMessage(id, 'Open example.com and wait for my handoff') }`, [session.id])

  let browserInstance: { id: string; agentControlActive?: boolean; url?: string } | undefined
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const instances = await evalOn<Array<{ id: string; agentControlActive?: boolean; url?: string }>>(live, `(async () => await window.electronAPI.browserPane.list())()`)
    browserInstance = instances.find(instance => instance.agentControlActive && instance.url?.includes('example.com'))
    if (browserInstance) break
    await Bun.sleep(50)
  }
  assert.ok(browserInstance?.id, 'AI browser overlay did not appear')
  const aiLayout = await settleRenderer(live, 'ai-operating')
  const aiShot = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, live.sid)
  writeFileSync(join(evidenceDir, 'ai-operating.png'), Buffer.from(aiShot.data, 'base64'))

  const sidebarTabId = Number(browserInstance.id.replace(/^sidebar-/, ''))
  assert.ok(Number.isInteger(sidebarTabId), `invalid sidebar tab id ${browserInstance.id}`)
  await callOn(live, `async function(id) { await window.sidebarBrowser.command(id, { type: 'takeover', active: true }) }`, [sidebarTabId])
  const takeoverLayout = await settleRenderer(live, 'browser-sidebar-takeover')
  const takeoverShot = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, live.sid)
  writeFileSync(join(evidenceDir, 'browser-sidebar-takeover.png'), Buffer.from(takeoverShot.data, 'base64'))
  await waitForSessionProcessing(live, session.id, false, 20_000, 'interrupted turn')
  await callOn(live, `function(id) { void window.sidebarBrowser.command(id, { type: 'takeover', active: false }); return true }`, [sidebarTabId])
  await waitForSessionProcessing(live, session.id, true, 10_000, 'continuation turn')
  await waitForAssistantText(live, session.id, 'Browser flow complete.', 30_000)

  const sessionSnapshot = await callOn<any>(live, `async function(id) { return await window.electronAPI.getSessionMessages(id) }`, [session.id])
  const sessionDownloads = join(sessionSnapshot.sessionFolderPath, 'downloads')
  const guestShots = readdirSync(sessionDownloads).filter(name => /^browser-screenshot.*\.PNG$/i.test(name)).sort()
  const guestShot = guestShots.at(-1)
  assert.ok(guestShot, `browser_tool screenshot was not saved in ${sessionDownloads}`)
  writeFileSync(join(evidenceDir, 'browser-page-example-domain.png'), readFileSync(join(sessionDownloads, guestShot)))

  await evalOn(live, `(() => { const url = new URL(location.href); const params = new URLSearchParams(url.search); params.set('settings', 'app'); url.search = params.toString(); location.href = url.href })()`)
  await waitFor(live, `document.body.innerText.includes('网页诊断日志') || document.body.innerText.includes('Browser diagnostics')`, 20_000, 'diagnostics settings')
  await Bun.sleep(700)
  const settingsShot = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, live.sid)
  writeFileSync(join(evidenceDir, 'settings-diagnostics-off.png'), Buffer.from(settingsShot.data, 'base64'))

  const log = [
    'command: bun run e2e/issue-439-browser-flow.ts',
    'user-data: temporary isolated Electron profile under the system temp directory',
    `model_requests: ${requestCount}`,
    `ai_operating_layout: ${JSON.stringify(aiLayout)}`,
    `takeover_layout: ${JSON.stringify(takeoverLayout)}`,
    'flow: Read -> browser_tool navigate -> takeover -> processing stopped -> return -> wait -> snapshot -> screenshot -> final response',
    'page evidence: browser_tool screenshot saved as browser-page-example-domain.png after navigating to https://example.com',
    'clipboard: system clipboard was not read or written',
  ].join('\n') + '\n'
  writeFileSync(join(evidenceDir, 'browser-flow.log'), log)
  console.log(log.trim())
} finally {
  await app?.close()
  server.stop(true)
  rmSync(fixture, { recursive: true, force: true })
}
