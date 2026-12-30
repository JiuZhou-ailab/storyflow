// input: Built Electron app, a temporary fixture, local pages, and a local scripted model
// output: Pass/fail for clicking Stop, Send and the composer menus while or after AI uses a webpage (#718)
// pos: Real Electron flow; prerequisite `bun run electron:build`. Set EVIDENCE_DIR to keep screenshots.
// Every checked click is a real mouse event at the control's position, so anything covering it fails the case.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchApp, evalOn, callOn, waitFor, type LaunchedApp } from './perf/launch.ts'
import { expandFixtureProjectExpression } from './perf/navigation.ts'

const root = resolve(import.meta.dir, '..')
const evidenceDir = process.env.EVIDENCE_DIR
const fixture = mkdtempSync(join(tmpdir(), 'storyflow-718-composer-'))
const guidePath = join(fixture, '.craft-agent', 'docs', 'browser-tools.md')
const connection = 'composer-fixture'
const PANEL = `document.querySelector('[data-capability-panel=browser]')`
const COMPOSER = `document.querySelector('form:has([data-tutorial="chat-input"])')`
const STOP = `${COMPOSER}?.querySelector('button.send-btn[type=button]')`
const SEND = `${COMPOSER}?.querySelector('[data-tutorial="send-button"]')`
const MODEL = `${COMPOSER}?.querySelector('button.input-toolbar-btn[aria-haspopup=menu]:not([data-tutorial])')`
const PERMISSION = `${COMPOSER}?.querySelector('[data-tutorial="permission-mode-dropdown"]')`
const ATTACH = `${COMPOSER}?.querySelector('[data-tutorial="source-selector-button"]')`
/** The status shown for a page in its own window. */
const STATUS = `Array.from(${COMPOSER}?.querySelectorAll('button') ?? []).find(button => /^(使用|Using) /.test(button.textContent.trim()))`
const panelButton = (label: RegExp) => `Array.from(${PANEL}?.querySelectorAll('[role=status] button') ?? []).find(button => ${label}.test(button.textContent.trim()))`
const TAKE_OVER = panelButton(/^(人工接管|Take over)$/)
const GIVE_BACK = panelButton(/^(交还 AI|Return control to AI)$/)
const WAITING = /已交还 AI。当前操作停下后|Control returned\. AI will continue/
const DONE = 'Browser steps finished.'
const REPLY = 'Follow-up received.'

type Plan = 'wait' | 'finish' | 'window'
const seen = new Map<string, { busy: boolean; continuations: number; followUps: number }>()
const caseState = (name: string) => {
  const state = seen.get(name) ?? { busy: false, continuations: 0, followUps: 0 }
  seen.set(name, state)
  return state
}
let windowId = ''

const html = (body: string) => new Response(`<!doctype html><title>Fixture</title>${body}`, { headers: { 'content-type': 'text/html; charset=utf-8' } })
const contentText = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => (part as { text?: string }).text ?? '').join('') : ''

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(request) {
  const { pathname } = new URL(request.url)
  const origin = `http://127.0.0.1:${server.port}`
  if (pathname === '/page') return html('<h1>Fixture page</h1><a href="/page">Link</a>')
  if (!pathname.endsWith('/chat/completions')) return new Response('not found', { status: 404 })

  const body = await request.json() as { tools?: Array<{ function?: { name?: string } }>; messages: Array<{ role: string; content: unknown }> }
  const toolName = (suffix: string) => body.tools?.map(tool => tool.function?.name ?? '').find(name => name === suffix || name.endsWith(suffix)) ?? suffix
  const [, name, plan] = JSON.stringify(body.messages).match(/case=([\w-]+) plan=([\w-]+)/) ?? []
  const lastUser = body.messages.findLastIndex(message => message.role === 'user')
  const prompt = contentText(body.messages[lastUser]?.content)
  const step = body.messages.slice(lastUser + 1).filter(message => message.role === 'assistant').length
  const sse = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'composer', object: 'chat.completion.chunk', model: connection, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const reply = (chunks: string[]) => new Response([sse({ role: 'assistant' }), ...chunks, 'data: [DONE]\n\n'].join(''), { headers: { 'content-type': 'text/event-stream' } })
  const say = (text: string) => reply([sse({ content: text }), sse({}, 'stop')])
  const call = (tool: string, args: object) => reply([sse({ tool_calls: [{ index: 0, id: `call_${crypto.randomUUID().slice(0, 8)}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }), sse({}, 'tool_calls')])
  const browse = (command: string) => call(toolName('browser_tool'), { command })
  if (!name || !body.tools?.length) return say('Fixture')

  const state = caseState(name)
  if (/从当前页面继续浏览器任务|Continue the browser task from the current page/.test(prompt)) {
    state.continuations += 1
    return say('The AI went on.')
  }
  if (prompt.includes('FOLLOW-UP')) {
    state.followUps += 1
    return say(REPLY)
  }
  if (step === 0) return call(toolName('read'), { path: guidePath })
  if (plan === 'window') {
    if (step === 1) return browse(`focus ${windowId}`)
    state.busy = true
    if (step === 2) return browse('snapshot')
    await Bun.sleep(30_000)
    return say('Too late')
  }
  if (step === 1) return browse(`navigate ${origin}/page`)
  if (plan === 'finish') return say(DONE)
  if (step > 2) return say('The interrupted turn went on by itself.')
  state.busy = true
  return browse('wait text __storyflow_never__ 20000')
} })

let app: LaunchedApp | undefined
let live!: LaunchedApp
let workspaceId = ''

async function until(check: () => boolean | Promise<boolean>, timeoutMs: number, label: string) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(50)
  }
  throw new Error(`timeout: ${label}`)
}
const isProcessing = (id: string) => callOn<boolean>(live, `async id => Boolean((await window.electronAPI.getSessionMessages(id))?.isProcessing)`, [id])
const send = (id: string, text: string) => callOn(live, `async (id, text) => { await window.electronAPI.sendMessage(id, text) }`, [id, text])
const pageText = () => evalOn<string>(live, `document.body.innerText`)
async function shot(name: string) {
  if (!evidenceDir) return
  mkdirSync(evidenceDir, { recursive: true })
  const image = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, live.sid)
  writeFileSync(join(evidenceDir, `${name}.png`), Buffer.from(image.data, 'base64'))
}

/** Click with the mouse where the control is drawn, and first name whatever covers it. */
async function mouseClick(expression: string, label: string) {
  await until(() => evalOn<boolean>(live, `Boolean(${expression}) && !${expression}.disabled`), 15_000, `${label} is available`)
  const probe = () => evalOn<{ x: number; y: number; hit: boolean; top: string }>(live, `(() => {
    const target = ${expression}
    const box = target.getBoundingClientRect()
    const x = box.x + box.width / 2, y = box.y + box.height / 2
    const top = document.elementFromPoint(x, y)
    return { x, y, hit: target.contains(top), top: (top?.closest('button, [role]') ?? top)?.textContent?.trim().slice(0, 40) ?? '' }
  })()`)
  let point = await probe()
  // Panels slide open and shut; read the position again once it stops moving.
  for (let previous = { x: -1, y: -1 }; previous.x !== point.x || previous.y !== point.y;) {
    previous = point
    await Bun.sleep(200)
    point = await probe()
  }
  assert.ok(point.hit, `${label} is covered by "${point.top}"`)
  const { x, y } = point
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, live.sid)
}

async function show(id: string) {
  await callOn(live, `async (workspaceId, id) => {
    const url = new URL(location.href)
    url.search = new URLSearchParams({ workspaceId, ws: workspaceId, route: 'allSessions/session/' + id }).toString()
    location.href = url.href
  }`, [workspaceId, id])
  await Bun.sleep(300)
  await waitFor(live, `location.search.includes(${JSON.stringify(id)}) && ${COMPOSER} && window.electronAPI?.sendMessage`)
}
const create = (name: string) => callOn<string>(live, `async (workspaceId, connection, name) =>
  (await window.electronAPI.createSession(workspaceId, { name, permissionMode: 'allow-all', llmConnection: connection, model: connection })).id`, [workspaceId, connection, name])
async function open(name: string, plan: Plan): Promise<string> {
  const id = await create(name)
  await show(id)
  await send(id, `case=${name} plan=${plan}`)
  if (plan === 'finish') return id
  await until(() => caseState(name).busy, 45_000, `${name}: command started`)
  await Bun.sleep(1_500)
  return id
}
async function stopWithMouse(id: string, name: string) {
  assert.equal(await isProcessing(id), true, `${name}: AI is still working`)
  await mouseClick(STOP, `${name}: Stop`)
  await until(async () => !await isProcessing(id), 10_000, `${name}: Stop ends the turn`)
  await Bun.sleep(3_000)
  assert.equal(caseState(name).continuations, 0, `${name}: AI must not go on`)
}
async function sendWithMouse(name: string) {
  // Only Send is under test. In a narrow window the composer keeps its collapsed height after a turn and clips the text box.
  await evalOn(live, `${COMPOSER}.querySelector('[data-tutorial="chat-input"]').focus()`)
  await live.cdp.send('Input.insertText', { text: 'FOLLOW-UP' }, live.sid)
  await mouseClick(SEND, `${name}: Send`)
  await until(() => caseState(name).followUps === 1, 15_000, `${name}: the message reaches the model`)
  await until(async () => (await pageText()).includes(REPLY), 15_000, `${name}: the message is answered`)
}
async function openMenuWithMouse(expression: string, label: string) {
  const menu = `document.querySelector('[data-radix-popper-content-wrapper] :is([role=menu], [role=dialog])')`
  await mouseClick(expression, label)
  await until(() => evalOn<boolean>(live, `Boolean(${menu})`), 5_000, `${label} opens`)
  // The menu starts listening for outside clicks one task after it mounts; a scripted click can arrive before that.
  await Bun.sleep(100)
  // Escape would ask to interrupt a running turn, so close the menu by clicking the empty part of the chat.
  const { x, y } = await evalOn<{ x: number; y: number }>(live, `(() => { const box = ${COMPOSER}.getBoundingClientRect(); return { x: box.x + 20, y: box.y - 200 } })()`)
  for (const type of ['mousePressed', 'mouseReleased']) await live.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, live.sid)
  await until(() => evalOn<boolean>(live, `!${menu}`), 5_000, `${label} closes`)
}
async function finished(id: string, name: string) {
  await until(async () => (await pageText()).includes(DONE) && !await isProcessing(id), 45_000, `${name}: AI finishes`)
  await Bun.sleep(1_000)
}

const cases: Array<[string, () => Promise<void>]> = [
  ['stop-operating', async () => {
    const name = 'stop-operating'
    const id = await open(name, 'wait')
    await shot(name)
    await stopWithMouse(id, name)
  }],
  ['stop-collapsed', async () => {
    const name = 'stop-collapsed'
    const id = await open(name, 'wait')
    await mouseClick(`document.querySelector('[data-testid=collapse-right-workspace]')`, `${name}: collapse the sidebar`)
    await Bun.sleep(500)
    await shot(name)
    await stopWithMouse(id, name)
  }],
  ['stop-expanded-again', async () => {
    const name = 'stop-expanded-again'
    const id = await open(name, 'wait')
    await mouseClick(`document.querySelector('[data-testid=collapse-right-workspace]')`, `${name}: collapse the sidebar`)
    await mouseClick(`document.querySelector('button[data-testid=expand-right-workspace]')`, `${name}: expand the sidebar`)
    await stopWithMouse(id, name)
  }],
  ['stop-takeover', async () => {
    const name = 'stop-takeover'
    const id = await open(name, 'wait')
    await mouseClick(TAKE_OVER, `${name}: Take over`)
    await waitFor(live, GIVE_BACK)
    await shot(name)
    await stopWithMouse(id, name)
  }],
  ['stop-return-wait', async () => {
    const name = 'stop-return-wait'
    const id = await open(name, 'wait')
    await mouseClick(TAKE_OVER, `${name}: Take over`)
    await Bun.sleep(1_000)
    await mouseClick(GIVE_BACK, `${name}: Return control`)
    await until(async () => WAITING.test(await pageText()), 3_000, `${name}: waiting notice`)
    await shot(name)
    await stopWithMouse(id, name)
  }],
  ['switch-conversation', async () => {
    const name = 'switch-conversation'
    const other = await create('Other conversation')
    const id = await open(name, 'wait')
    const row = (session: string) => `document.querySelector('[data-testid="activity-project-conversations"] [data-session-id="${session}"] button')`
    await evalOn(live, expandFixtureProjectExpression('writing'))
    await mouseClick(row(other), `${name}: the other conversation`)
    await waitFor(live, `!${STOP}`)
    await mouseClick(row(id), `${name}: back to the conversation`)
    await waitFor(live, STOP)
    await stopWithMouse(id, name)
  }],
  ['after-finish', async () => {
    const name = 'after-finish'
    // Stay on this conversation: switching away refreshes the page list and would hide a leftover.
    await finished(await open(name, 'finish'), name)
    await shot(name)
    await openMenuWithMouse(MODEL, `${name}: model menu`)
    await openMenuWithMouse(PERMISSION, `${name}: permission menu`)
    await openMenuWithMouse(ATTACH, `${name}: attachment menu`)
    await sendWithMouse(name)
  }],
  ['page-never-opens', async () => {
    const name = 'page-never-opens'
    // Too narrow for the sidebar, so the page the AI asked for is never created.
    await live.cdp.send('Emulation.setDeviceMetricsOverride', { width: 600, height: 800, deviceScaleFactor: 1, mobile: false }, live.sid)
    try {
      const id = await open(name, 'finish')
      await finished(id, name)
      const pages = await callOn<Array<{ ownerSessionId: string | null }>>(live, `async () => window.electronAPI.browserPane.list()`)
      assert.ok(!pages.some(page => page.ownerSessionId === id), `${name}: the page must not exist`)
      await shot(name)
      await sendWithMouse(name)
    } finally {
      await live.cdp.send('Emulation.clearDeviceMetricsOverride', {}, live.sid)
    }
  }],
  ['separate-window', async () => {
    const name = 'separate-window'
    windowId = await callOn<string>(live, `async () => window.electronAPI.browserPane.create({ show: true })`)
    try {
      await until(() => callOn<boolean>(live, `async (id, url) => window.electronAPI.browserPane.navigate(id, url).then(() => true, () => false)`,
        [windowId, `http://127.0.0.1:${server.port}/page`]), 15_000, `${name}: page in its own window`)
      // The AI works in a conversation that is not on screen, so it gets the window instead of the sidebar.
      const id = await create(name)
      await show(await create('Conversation on screen'))
      await send(id, `case=${name} plan=window`)
      type Page = { id: string; agentControlActive: boolean; isVisible: boolean }
      await until(async () => (await callOn<Page[]>(live, `async () => window.electronAPI.browserPane.list()`))
        .some(page => page.id === windowId && page.agentControlActive && page.isVisible), 45_000, `${name}: AI controls the window`)
      await show(id)
      await waitFor(live, STATUS, 10_000, `${name}: status for the window`)
      await Bun.sleep(500)
      await shot(name)
      await openMenuWithMouse(MODEL, `${name}: model menu`)
      await openMenuWithMouse(PERMISSION, `${name}: permission menu`)
      await openMenuWithMouse(ATTACH, `${name}: attachment menu`)
      await stopWithMouse(id, name)
      await waitFor(live, `!${STATUS}`, 5_000, `${name}: status goes away`)
    } finally {
      await callOn(live, `async id => { await window.electronAPI.browserPane.destroy(id) }`, [windowId])
    }
  }],
]

const only = process.argv.slice(2)
const failures: string[] = []
try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: root, stdio: 'pipe' })
  const configPath = join(fixture, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  workspaceId = config.workspaces[0].id
  config.llmConnections = [{ slug: connection, name: 'Composer fixture', providerType: 'pi_compat', baseUrl: `http://127.0.0.1:${server.port}/v1`, authType: 'none', models: [connection], defaultModel: connection, customEndpoint: { api: 'openai-completions' }, createdAt: Date.now() }]
  config.defaultLlmConnection = connection
  writeFileSync(configPath, JSON.stringify(config))
  mkdirSync(join(fixture, '.craft-agent', 'docs'), { recursive: true })
  writeFileSync(guidePath, '# Browser tools\nUse browser_tool for browser automation.\n')
  app = await launchApp(fixture, { userDataDir: join(fixture, 'electron-profile') })
  // app.sid follows the newest page, including the AI's webpage. Stay on the app window.
  live = { ...app, sid: app.sid }
  await waitFor(live, `document.querySelector('[data-tutorial="activity-profile"]')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(button => /继续使用|Continue/.test(button.textContent))?.click()`)
  await callOn(live, `async id => { await window.electronAPI.switchWorkspace(id) }`, [workspaceId])

  for (const [name, run] of cases) {
    if (only.length && !only.includes(name)) continue
    const startedAt = Date.now()
    try {
      await run()
      console.log(`PASS ${name} (${Date.now() - startedAt}ms)`)
    } catch (error) {
      failures.push(name)
      console.log(`FAIL ${name} (${Date.now() - startedAt}ms) ${error instanceof Error ? error.message : String(error)}`)
      await shot(`${name}-failed`).catch(() => {})
    }
  }
} finally {
  await app?.close()
  server.stop(true)
  rmSync(fixture, { recursive: true, force: true })
}
assert.deepEqual(failures, [], 'failed cases')
