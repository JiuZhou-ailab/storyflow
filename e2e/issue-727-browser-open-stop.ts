// input: Built Electron app, a temporary fixture, local pages, and a local scripted model
// output: Pass/fail for AI opening a page in a narrow window, Stop during a page command, and AI using a separate window (#727)
// pos: Real Electron flow; prerequisite `bun run electron:build`. Set EVIDENCE_DIR to keep screenshots.
// The app window is really resized, and every checked click is a real mouse event at a position nothing else covers.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchApp, evalOn, callOn, waitFor, type LaunchedApp } from './perf/launch.ts'

const root = resolve(import.meta.dir, '..')
const evidenceDir = process.env.EVIDENCE_DIR
const fixture = mkdtempSync(join(tmpdir(), 'storyflow-727-browser-'))
const guidePath = join(fixture, '.craft-agent', 'docs', 'browser-tools.md')
const connection = 'browser-fixture'
const PANEL = `document.querySelector('[data-capability-panel=browser]')`
const COMPOSER = `document.querySelector('form:has([data-tutorial="chat-input"])')`
const STOP = `${COMPOSER}?.querySelector('button.send-btn[type=button]')`
const HINT = `${COMPOSER}?.querySelector('[data-testid="browser-opened-hint"]')`
const COLLAPSE = `document.querySelector('[data-testid=collapse-right-workspace]')`
const EXPAND = `document.querySelector('button[data-testid=expand-right-workspace]')`
const RETURN_TO_CHAT = `document.querySelector('[data-testid=right-workspace-return-to-chat]')`
/** The status shown for a page in its own window. */
const WINDOW_STATUS = `Array.from(${COMPOSER}?.querySelectorAll('button') ?? []).find(button => /^(使用|Using) /.test(button.textContent.trim()))`
const COVERED = `Boolean(document.querySelector('[data-right-maximized="true"]'))`
const PANEL_SHOWN = `${PANEL}?.getAttribute('aria-hidden') === 'false'`
const BANNER = `(${PANEL}?.querySelector('[role=status] span')?.textContent ?? '')`
/** The user cannot type an address while AI holds the page. */
const LOCKED = `Boolean(${PANEL}?.querySelector('fieldset:not([hidden])')?.disabled)`
const OPERATING = /AI 正在操作此网页|AI is operating this page/
const STOPPING = /正在停止|Stopping/
const DONE = 'Browser steps finished.'
const REPLY = 'Follow-up received.'
/** Stop has to show within this time; the old behaviour needed about 10 seconds. */
const PROMPT_MS = 2_500

type Plan = 'talk' | 'wait' | 'foreground' | 'loading' | 'stuck' | 'batch' | 'read' | 'window' | 'pay'
type State = { busy: boolean; followUps: number; results: string[] }
const seen = new Map<string, State>()
const caseState = (name: string) => {
  const state = seen.get(name) ?? { busy: false, followUps: 0, results: [] }
  seen.set(name, state)
  return state
}
const visits: Array<{ path: string; at: number }> = []
const visited = (path: string) => visits.filter(visit => visit.path === path)
let windowId = ''

const html = (body: string) => new Response(`<!doctype html><title>Fixture</title>${body}`, { headers: { 'content-type': 'text/html; charset=utf-8' } })
const contentText = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => (part as { text?: string }).text ?? '').join('') : ''

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(request) {
  const { pathname, search } = new URL(request.url)
  const origin = `http://127.0.0.1:${server.port}`
  if (request.method === 'GET') visits.push({ path: pathname + search, at: Date.now() })
  if (pathname === '/page') return html(`<h1>Fixture page</h1><a href="/second${search}">Next page</a>
<script>window.hold = () => new Promise(done => setTimeout(() => fetch('/stuck-end').then(() => done(1)), 6000))</script>`)
  if (pathname === '/pay') return html('<h1>Checkout</h1><button>Pay now</button>')
  if (pathname === '/second') return html('<h1>Second page</h1>')
  if (pathname === '/slow') { await Bun.sleep(15_000); return html('<h1>Slow page</h1>') }
  if (pathname === '/stuck-end') return new Response('ok')
  if (!pathname.endsWith('/chat/completions')) return new Response('not found', { status: 404 })

  const body = await request.json() as { tools?: Array<{ function?: { name?: string } }>; messages: Array<{ role: string; content: unknown }> }
  const toolName = (suffix: string) => body.tools?.map(tool => tool.function?.name ?? '').find(name => name === suffix || name.endsWith(suffix)) ?? suffix
  const [, name, plan] = JSON.stringify(body.messages).match(/case=([\w-]+) plan=([\w-]+)/) ?? []
  const lastUser = body.messages.findLastIndex(message => message.role === 'user')
  const prompt = contentText(body.messages[lastUser]?.content)
  const step = body.messages.slice(lastUser + 1).filter(message => message.role === 'assistant').length
  const sse = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'browser', object: 'chat.completion.chunk', model: connection, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const reply = (chunks: string[]) => new Response([sse({ role: 'assistant' }), ...chunks, 'data: [DONE]\n\n'].join(''), { headers: { 'content-type': 'text/event-stream' } })
  const say = (text: string) => reply([sse({ content: text }), sse({}, 'stop')])
  const call = (tool: string, args: object) => reply([sse({ tool_calls: [{ index: 0, id: `call_${crypto.randomUUID().slice(0, 8)}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }), sse({}, 'tool_calls')])
  if (!name || !body.tools?.length) return say('Fixture')

  const state = caseState(name)
  const last = body.messages.at(-1)
  if (last?.role === 'tool') state.results.push(contentText(last.content))
  const browse = (command: string) => call(toolName('browser_tool'), { command })
  if (prompt.includes('FOLLOW-UP')) {
    if (step === 0) state.followUps += 1
    return prompt.includes('FOLLOW-UP browse') && step === 0 ? browse(`navigate ${origin}/second?after=${name}`) : say(REPLY)
  }
  if (step === 0) return call(toolName('read'), { path: guidePath })
  const link = () => state.results.at(-1)?.match(/(@e\d+)[^\n]*Next page/)?.[1] ?? '@e1'
  const busy = (command: string) => { state.busy = true; return command }
  const steps: Record<Plan, Array<() => string>> = {
    talk: [],
    wait: [() => `navigate ${origin}/page?${name}`, () => busy('wait text __storyflow_never__ 20000')],
    foreground: [() => 'open --foreground', () => `navigate ${origin}/page?${name}`, () => busy('wait text __storyflow_never__ 20000')],
    loading: [() => `navigate ${origin}/page?${name}`, () => busy(`navigate ${origin}/slow`)],
    // A script already running in the page cannot be taken back; it reports when it really ends.
    stuck: [() => `navigate ${origin}/page?${name}`, () => busy('evaluate hold()')],
    batch: [() => `navigate ${origin}/page?${name}`, () => busy(`wait text __storyflow_never__ 20000; navigate ${origin}/second?batch`)],
    read: [() => `navigate ${origin}/page?${name}`, () => 'snapshot', () => `click ${link()}`, () => 'screenshot'],
    pay: [() => `focus ${windowId}`, () => 'snapshot', () => busy(`click ${state.results.at(-1)?.match(/(@e\d+)[^\n]*Pay now/)?.[1] ?? '@e1'}`)],
    window: [() => 'windows', () => `focus ${windowId}`, () => 'snapshot', () => busy('wait text __storyflow_never__ 20000')],
  }
  const next = steps[plan as Plan][step - 1]
  return next ? browse(next()) : say(DONE)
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
const is = (expression: string) => evalOn<boolean>(live, `Boolean(${expression})`)
const banner = () => evalOn<string>(live, BANNER)
const isProcessing = (id: string) => callOn<boolean>(live, `async id => Boolean((await window.electronAPI.getSessionMessages(id))?.isProcessing)`, [id])
const send = (id: string, text: string) => callOn(live, `async (id, text) => { await window.electronAPI.sendMessage(id, text) }`, [id, text])
const pageText = () => evalOn<string>(live, `document.body.innerText`)
type Page = { id: string; surface?: string; ownerSessionId: string | null; boundSessionId: string | null; agentControlActive: boolean; isVisible: boolean; url: string }
const pages = () => callOn<Page[]>(live, `async () => window.electronAPI.browserPane.list()`)
async function shot(name: string) {
  if (!evidenceDir) return
  mkdirSync(evidenceDir, { recursive: true })
  const image = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, live.sid)
  writeFileSync(join(evidenceDir, `${name}.png`), Buffer.from(image.data, 'base64'))
}
async function resizeWindow(width: number) {
  const height = width < 1000 ? 600 : width < 1400 ? 700 : 900
  await evalOn(live, `window.resizeTo(${width}, ${height})`)
  await until(() => is(`innerWidth === ${width}`), 5_000, `window is ${width} wide`)
  await Bun.sleep(500)
}

/** Click with the mouse where the control is drawn, and first name whatever covers it. */
async function mouseClick(expression: string, label: string) {
  await until(() => is(`(${expression}) && !${expression}.disabled`), 10_000, `${label} is available`)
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

/** A new conversation on screen, with the sidebar shut, so whatever opens it later was the AI. */
async function create(name: string): Promise<string> {
  const id = await callOn<string>(live, `async (workspaceId, connection, name) =>
    (await window.electronAPI.createSession(workspaceId, { name, permissionMode: 'allow-all', llmConnection: connection, model: connection })).id`, [workspaceId, connection, name])
  if (await is(PANEL_SHOWN)) await evalOn(live, `${COLLAPSE}.click()`)
  await callOn(live, `async (workspaceId, id) => {
    const url = new URL(location.href)
    url.search = new URLSearchParams({ workspaceId, ws: workspaceId, route: 'allSessions/session/' + id }).toString()
    location.href = url.href
  }`, [workspaceId, id])
  await Bun.sleep(300)
  await waitFor(live, `location.search.includes(${JSON.stringify(id)}) && ${COMPOSER} && window.electronAPI?.sendMessage`)
  await Bun.sleep(500)
  if (await is(PANEL_SHOWN)) await evalOn(live, `${COLLAPSE}.click()`)
  await waitFor(live, `!(${PANEL_SHOWN})`, 5_000, `${name}: the sidebar is shut`)
  return id
}
async function open(name: string, plan: Plan): Promise<string> {
  const id = await create(name)
  await send(id, `case=${name} plan=${plan}`)
  if (plan === 'read' || plan === 'talk') return id
  await until(() => caseState(name).busy, 45_000, `${name}: command started`)
  await Bun.sleep(1_500)
  return id
}
const finished = (id: string, name: string) =>
  until(async () => (await pageText()).includes(DONE) && !await isProcessing(id), 45_000, `${name}: AI finishes`)
async function stopWithMouse(id: string, name: string): Promise<number> {
  assert.equal(await isProcessing(id), true, `${name}: AI is still working`)
  await mouseClick(STOP, `${name}: Stop`)
  return Date.now()
}
async function expectReply(id: string, name: string, stoppedAt: number, text = 'FOLLOW-UP') {
  await send(id, text)
  await until(async () => (await pageText()).includes(REPLY) && !await isProcessing(id), 20_000, `${name}: the next message is answered`)
  console.log(`  ${name}: answered ${Date.now() - stoppedAt}ms after Stop`)
}
/** Stop with the mouse, then require the page to come back to the user promptly. */
async function stopUnlocks(id: string, name: string) {
  assert.match(await banner(), OPERATING, `${name}: AI holds the page`)
  const stoppedAt = await stopWithMouse(id, name)
  await until(async () => !await banner() && !await is(LOCKED), 15_000, `${name}: the page is unlocked`)
  const took = Date.now() - stoppedAt
  console.log(`  ${name}: unlocked after ${took}ms`)
  await shot(`${name}-unlocked`)
  await expectReply(id, name, stoppedAt)
  assert.ok(took < PROMPT_MS, `${name}: the page stayed locked for ${took}ms`)
}

async function narrowShows(name: string) {
  await mouseClick(HINT, `${name}: the hint`)
  await waitFor(live, PANEL_SHOWN, 5_000, `${name}: the hint opens the page`)
  await waitFor(live, `!${HINT}`, 5_000, `${name}: the hint is gone`)
  await Bun.sleep(500)
  await shot(`${name}-page`)
}
const beside = (width: number): [string, () => Promise<void>] => [`beside-${width}`, async () => {
  const name = `beside-${width}`
  await resizeWindow(width)
  const id = await open(name, 'wait')
  assert.equal(await is(PANEL_SHOWN), true, `${name}: the page is next to the conversation`)
  assert.equal(await is(COVERED), false, `${name}: the conversation stays visible`)
  assert.equal(await is(HINT), false, `${name}: nothing to point at`)
  await shot(name)
  await stopWithMouse(id, name)
}]
/** Run with the page open in a separate window, as the user would leave it. */
async function withWindow(name: string, path: string, run: () => Promise<void>) {
  windowId = await callOn<string>(live, `async () => window.electronAPI.browserPane.create({ show: true })`)
  try {
    await until(() => callOn<boolean>(live, `async (id, url) => window.electronAPI.browserPane.navigate(id, url).then(() => true, () => false)`,
      [windowId, `http://127.0.0.1:${server.port}${path}`]), 15_000, `${name}: page in its own window`)
    await run()
  } finally {
    await callOn(live, `async id => { await window.electronAPI.browserPane.destroy(id) }`, [windowId])
  }
}
const separateWindow = (width: number): [string, () => Promise<void>] => [`window-${width}`, async () => {
  const name = `window-${width}`
  await resizeWindow(width)
  await withWindow(name, `/page?${name}`, async () => {
    const id = await create(name)
    let sidebarOpened = false
    await send(id, `case=${name} plan=window`)
    await until(async () => {
      sidebarOpened ||= await is(PANEL_SHOWN)
      return caseState(name).busy
    }, 45_000, `${name}: command started`)
    await Bun.sleep(1_500)
    await shot(name)
    assert.equal(sidebarOpened || await is(PANEL_SHOWN), false, `${name}: the sidebar must stay shut`)
    assert.equal(await is(HINT), false, `${name}: no sidebar page to point at`)
    assert.ok(!(await pages()).some(page => page.surface === 'sidebar' && page.ownerSessionId === id), `${name}: no blank sidebar page`)
    assert.match(caseState(name).results[3] ?? '', /Next page/, `${name}: AI reads the page in the window`)
    assert.equal(await is(WINDOW_STATUS), true, `${name}: status for the window`)
    const stoppedAt = await stopWithMouse(id, name)
    await until(async () => !await is(WINDOW_STATUS), 15_000, `${name}: status goes away`)
    const took = Date.now() - stoppedAt
    console.log(`  ${name}: status gone after ${took}ms`)
    await expectReply(id, name, stoppedAt)
    assert.ok(took < PROMPT_MS, `${name}: the window stayed locked for ${took}ms`)
  })
}]

const cases: Array<[string, () => Promise<void>]> = [
  ['narrow-working', async () => {
    const name = 'narrow-working'
    await resizeWindow(800)
    const id = await open(name, 'wait')
    await shot(name)
    assert.equal(await is(COVERED), false, `${name}: the page must not cover the conversation`)
    await narrowShows(name)
    assert.match(await banner(), OPERATING, `${name}: AI still holds the page`)
    await mouseClick(RETURN_TO_CHAT, `${name}: back to the conversation`)
    await waitFor(live, `!(${COVERED})`)
    assert.equal(await is(HINT), false, `${name}: the user has seen the page`)
    const stoppedAt = await stopWithMouse(id, name)
    await until(async () => !await isProcessing(id), 5_000, `${name}: Stop ends the turn`)
    await expectReply(id, name, stoppedAt)
  }],
  ['narrow-finished', async () => {
    const name = 'narrow-finished'
    await resizeWindow(800)
    const id = await open(name, 'read')
    await finished(id, name)
    assert.equal(await is(COVERED), false, `${name}: the page must not cover the conversation`)
    // The page was never on screen, yet AI could read it, click in it and take a picture.
    assert.match(caseState(name).results[2] ?? '', /Next page/, `${name}: snapshot`)
    assert.equal(visited(`/second?${name}`).length, 1, `${name}: click follows the link`)
    assert.doesNotMatch(caseState(name).results[4] ?? 'error', /error|failed|失败/i, `${name}: screenshot`)
    await shot(name)
    await narrowShows(name)
    await mouseClick(RETURN_TO_CHAT, `${name}: back to the conversation`)
    await expectReply(id, name, Date.now())
  }],
  ['narrow-foreground', async () => {
    const name = 'narrow-foreground'
    await resizeWindow(800)
    const id = await open(name, 'foreground')
    assert.equal(await is(COVERED), false, `${name}: AI asking for the foreground must not cover the conversation either`)
    assert.equal(visited(`/page?${name}`).length, 1, `${name}: AI can still use the page`)
    await shot(name)
    await narrowShows(name)
    assert.match(await banner(), OPERATING, `${name}: AI holds the page`)
    await mouseClick(RETURN_TO_CHAT, `${name}: back to the conversation`)
    await waitFor(live, `!(${COVERED})`)
    await expectReply(id, name, await stopWithMouse(id, name))
  }],
  ['narrow-user-opens', async () => {
    const name = 'narrow-user-opens'
    await resizeWindow(800)
    await finished(await open(name, 'talk'), name)
    await mouseClick(EXPAND, `${name}: open the sidebar`)
    await waitFor(live, COVERED, 5_000, `${name}: the sidebar the user opened still takes the space`)
    await mouseClick(RETURN_TO_CHAT, `${name}: back to the conversation`)
    await waitFor(live, `!(${COVERED})`)
  }],
  beside(1000),
  beside(1400),
  ['stop-waiting', async () => {
    await resizeWindow(1400)
    await stopUnlocks(await open('stop-waiting', 'wait'), 'stop-waiting')
  }],
  ['stop-loading', async () => {
    await resizeWindow(1400)
    await stopUnlocks(await open('stop-loading', 'loading'), 'stop-loading')
  }],
  ['stop-batch', async () => {
    await resizeWindow(1400)
    await stopUnlocks(await open('stop-batch', 'batch'), 'stop-batch')
    await Bun.sleep(3_000)
    assert.equal(visited('/second?batch').length, 0, 'stop-batch: the next step must not run')
  }],
  ['stop-stuck', async () => {
    const name = 'stop-stuck'
    await resizeWindow(1400)
    const id = await open(name, 'stuck')
    const stoppedAt = await stopWithMouse(id, name)
    await until(async () => STOPPING.test(await banner()), PROMPT_MS, `${name}: says that it is stopping`)
    await shot(name)
    assert.equal(await is(LOCKED), true, `${name}: the page stays locked while the old command runs`)
    const labels = new Set<string>()
    const watch = (async () => {
      while (visited('/stuck-end').length === 0) { labels.add(await banner()); await Bun.sleep(50) }
    })()
    await expectReply(id, name, stoppedAt, 'FOLLOW-UP browse')
    await watch
    assert.ok(![...labels].some(label => OPERATING.test(label)), `${name}: must not claim that AI is still operating`)
    const [ended] = visited('/stuck-end'), [next] = visited(`/second?after=${name}`)
    assert.ok(ended && next && next.at > ended.at, `${name}: the next turn waits for the old command`)
  }],
  separateWindow(1400),
  separateWindow(1000),
  separateWindow(800),
  // AI now reaches the page in the window, and so the steps that are the user's to take. A window has no
  // button to give control back: the next message does that.
  ['window-handover', async () => {
    const name = 'window-handover'
    await resizeWindow(1400)
    await withWindow(name, '/pay', async () => {
      const id = await create(name)
      const notices = async () => (await pageText()).split(/等你确认或亲自完成这一步|Waiting for you to confirm this step/).length - 1
      for (const round of [1, 2]) {
        caseState(name).busy = false
        await send(id, `case=${name} plan=pay`)
        await until(() => caseState(name).busy, 45_000, `${name}: AI reads the window, round ${round}`)
        await until(async () => !await isProcessing(id), 20_000, `${name}: AI stops for the user, round ${round}`)
        assert.match(caseState(name).results.at(-1) ?? '', /Pay now/, `${name}: AI may use the window in round ${round}`)
        await until(async () => await notices() === round, 5_000, `${name}: the user is told in round ${round}`)
        const [page] = (await pages()).filter(page => page.id === windowId)
        assert.equal(page?.agentControlActive, false, `${name}: the user can use the window`)
      }
      await shot(name)
    })
  }],
]

const only = process.argv.slice(2)
const failures: string[] = []
try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: root, stdio: 'pipe' })
  const configPath = join(fixture, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  workspaceId = config.workspaces[0].id
  config.llmConnections = [{ slug: connection, name: 'Browser fixture', providerType: 'pi_compat', baseUrl: `http://127.0.0.1:${server.port}/v1`, authType: 'none', models: [connection], defaultModel: connection, customEndpoint: { api: 'openai-completions' }, createdAt: Date.now() }]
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
      if (process.env.VERBOSE) console.log(JSON.stringify(caseState(name).results.map(text => text.slice(0, 300)), null, 1), JSON.stringify(await pages()))
    }
  }
} finally {
  await app?.close()
  server.stop(true)
  rmSync(fixture, { recursive: true, force: true })
}
assert.deepEqual(failures, [], 'failed cases')
