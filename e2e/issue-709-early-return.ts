// input: Built Electron app, a temporary fixture, local pages, and a local scripted model
// output: Pass/fail for returning browser control before the interrupted command has stopped (#709)
// pos: Real Electron flow; prerequisite `bun run electron:build`. Set EVIDENCE_DIR to keep screenshots.
// It never reads or writes the system clipboard and needs no network.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchApp, evalOn, callOn, waitFor, type LaunchedApp } from './perf/launch.ts'

const root = resolve(import.meta.dir, '..')
const evidenceDir = process.env.EVIDENCE_DIR
const fixture = mkdtempSync(join(tmpdir(), 'storyflow-709-early-return-'))
const guidePath = join(fixture, '.craft-agent', 'docs', 'browser-tools.md')
const connection = 'early-return-fixture'
const PANEL = `document.querySelector('[data-capability-panel=browser]')`
const TAKE_OVER = /^(人工接管|Take over)$/
const GIVE_BACK = /^(交还 AI|Return control to AI)$/
const WAITING = /已交还 AI。当前操作停下后|Control returned\. AI will continue/
const PAGE_CLOSED = /网页已关闭，AI 不会自动继续|Page closed\. AI will not continue/
const DONE = 'Browser steps finished.'
const REPLY = 'Follow-up received.'

type Plan = 'wait' | 'slow' | 'think' | 'sign-in'
/** What the model was asked for, per case. A continuation is a model turn started by the hidden prompt. */
const seen = new Map<string, { busy: boolean; continuations: number; followUps: number; continuedOn: string }>()
const caseState = (name: string) => {
  const state = seen.get(name) ?? { busy: false, continuations: 0, followUps: 0, continuedOn: '' }
  seen.set(name, state)
  return state
}

const html = (body: string) => new Response(`<!doctype html><title>Fixture</title>${body}`, { headers: { 'content-type': 'text/html; charset=utf-8' } })
const contentText = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => (part as { text?: string }).text ?? '').join('') : ''

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(request) {
  const { pathname } = new URL(request.url)
  const origin = `http://127.0.0.1:${server.port}`
  if (pathname === '/page') return html('<h1>Fixture page</h1><a href="/page">Link</a>')
  if (pathname === '/second') return html('<h1>Second page</h1><a href="/second">Second link</a>')
  if (pathname === '/sign-in') return html('<form><input name="u" aria-label="Account"><input type="password" name="p" aria-label="Password"><button>Sign in</button></form>')
  if (pathname === '/slow') { await Bun.sleep(15_000); return html('<h1>Slow page</h1>') }
  if (!pathname.endsWith('/chat/completions')) return new Response('not found', { status: 404 })

  const body = await request.json() as { tools?: Array<{ function?: { name?: string } }>; messages: Array<{ role: string; content: unknown }> }
  const toolName = (suffix: string) => body.tools?.map(tool => tool.function?.name ?? '').find(name => name === suffix || name.endsWith(suffix)) ?? suffix
  const [, name, plan] = JSON.stringify(body.messages).match(/case=([\w-]+) plan=([\w-]+)/) ?? []
  const lastUser = body.messages.findLastIndex(message => message.role === 'user')
  const prompt = contentText(body.messages[lastUser]?.content)
  const step = body.messages.slice(lastUser + 1).filter(message => message.role === 'assistant').length
  const sse = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'early-return', object: 'chat.completion.chunk', model: connection, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const reply = (chunks: string[]) => new Response([sse({ role: 'assistant' }), ...chunks, 'data: [DONE]\n\n'].join(''), { headers: { 'content-type': 'text/event-stream' } })
  const say = (text: string) => reply([sse({ content: text }), sse({}, 'stop')])
  const call = (tool: string, args: object) => reply([sse({ tool_calls: [{ index: 0, id: `call_${crypto.randomUUID().slice(0, 8)}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }), sse({}, 'tool_calls')])
  const browse = (command: string) => call(toolName('browser_tool'), { command })
  if (!name || !body.tools?.length) return say('Fixture')

  const state = caseState(name)
  if (/从当前页面继续浏览器任务|Continue the browser task from the current page/.test(prompt)) {
    if (step === 0) state.continuations += 1
    else state.continuedOn = contentText(body.messages.at(-1)?.content)
    return step === 0 ? browse('snapshot') : say(DONE)
  }
  if (prompt.includes('FOLLOW-UP')) {
    state.followUps += 1
    return say(REPLY)
  }
  if (step === 0) return call(toolName('read'), { path: guidePath })
  // Opening a sign-in page is enough for the AI to pause and hand control to the user.
  if (plan === 'sign-in') {
    state.busy = true
    return browse(step === 1 ? `navigate ${origin}/sign-in` : 'snapshot')
  }
  if (step === 1) return browse(`navigate ${origin}/page`)
  if (step > 2) return say('The interrupted turn went on by itself.')
  state.busy = true
  if (plan === 'think') { await Bun.sleep(12_000); return say('Too late') }
  return browse(plan === 'slow' ? `navigate ${origin}/slow` : 'wait text __storyflow_never__ 20000')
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
const panelText = () => evalOn<string>(live, `${PANEL}?.innerText ?? ''`)
const chatText = () => evalOn<string>(live, `(() => { const all = document.body.innerText; const panel = ${PANEL}?.innerText ?? ''; return all.replace(panel, '') })()`)
const isProcessing = (id: string) => callOn<boolean>(live, `async id => Boolean((await window.electronAPI.getSessionMessages(id))?.isProcessing)`, [id])
const send = (id: string, text: string) => callOn(live, `async (id, text) => { await window.electronAPI.sendMessage(id, text) }`, [id, text])
async function click(label: RegExp) {
  const find = `Array.from(${PANEL}?.querySelectorAll('[role=status] button') ?? []).find(button => ${label}.test(button.textContent.trim()))`
  await until(() => evalOn<boolean>(live, `Boolean(${find})`), 15_000, `button ${label}`)
  await evalOn(live, `${find}.click()`)
}
async function shot(name: string) {
  if (!evidenceDir) return
  mkdirSync(evidenceDir, { recursive: true })
  const image = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, live.sid)
  writeFileSync(join(evidenceDir, `${name}.png`), Buffer.from(image.data, 'base64'))
}

async function open(name: string, plan: Plan): Promise<string> {
  const id = await callOn<string>(live, `async (workspaceId, connection, name) => {
    const session = await window.electronAPI.createSession(workspaceId, { name, permissionMode: 'allow-all', llmConnection: connection, model: connection })
    const url = new URL(location.href)
    url.search = new URLSearchParams({ workspaceId, ws: workspaceId, route: 'allSessions/session/' + session.id }).toString()
    location.href = url.href
    return session.id
  }`, [workspaceId, connection, name])
  await waitFor(live, `location.search.includes(${JSON.stringify(id)}) && document.querySelector('[contenteditable="true"]') && window.electronAPI?.sendMessage`)
  await send(id, `case=${name} plan=${plan}`)
  await until(() => caseState(name).busy, 45_000, `${name}: command started`)
  if (plan !== 'sign-in') await Bun.sleep(1_500)
  return id
}

/** Return control while the interrupted command is still stopping, and check that the wait is visible. */
async function giveBackWhileBusy(id: string, name: string) {
  assert.equal(await isProcessing(id), true, `${name}: the command must still be stopping`)
  await click(GIVE_BACK)
  await until(async () => WAITING.test(await panelText()), 3_000, `${name}: waiting notice in the browser panel`)
  await until(async () => WAITING.test(await chatText()), 3_000, `${name}: waiting notice in the chat`)
  assert.equal(caseState(name).continuations, 0, `${name}: nothing continues before the command stops`)
}
async function expectOneContinuation(id: string, name: string) {
  await until(() => caseState(name).continuations > 0, 30_000, `${name}: AI continues`)
  await until(async () => (await chatText()).includes(DONE) && !await isProcessing(id), 30_000, `${name}: continuation finishes`)
  await Bun.sleep(3_000)
  assert.equal(caseState(name).continuations, 1, `${name}: continues exactly once`)
  assert.doesNotMatch(await panelText(), WAITING, `${name}: waiting notice is gone`)
}
async function expectNoContinuation(id: string, name: string) {
  await until(async () => !await isProcessing(id), 30_000, `${name}: turn stops`)
  await Bun.sleep(5_000)
  assert.equal(caseState(name).continuations, 0, `${name}: must not continue`)
  assert.doesNotMatch(await panelText(), WAITING, `${name}: waiting notice is gone`)
}

const tabs = `Array.from(${PANEL}?.querySelectorAll('button[aria-pressed]:not(fieldset *)') ?? [])`
const selectTab = (index: number) => evalOn(live, `${tabs}[${index}].click()`)
const closeTab = (index: number) => evalOn(live, `${tabs}[${index}].nextElementSibling.click()`)
/** Return control on the first tab, then switch to a second one before the command has stopped. */
async function giveBackThenSwitch(name: string): Promise<string> {
  const id = await open(name, 'wait')
  const list = () => callOn<Array<{ id: string; ownerSessionId: string | null }>>(live, `async () => window.electronAPI.browserPane.list()`, [])
  const known = new Set((await list()).map(page => page.id))
  await evalOn(live, `${tabs}.at(-1).closest('div').parentElement.nextElementSibling.click()`)
  let second: string | undefined
  await until(async () => Boolean(second = (await list()).find(page => page.ownerSessionId === id && !known.has(page.id))?.id), 10_000, `${name}: second tab`)
  await callOn(live, `async (id, url) => { await window.sidebarBrowser.command(id, { type: 'navigate', url }) }`,
    [Number(second!.replace('sidebar-', '')), `http://127.0.0.1:${server.port}/second`])
  await selectTab(0)
  await click(TAKE_OVER)
  await Bun.sleep(1_000)
  await giveBackWhileBusy(id, name)
  await selectTab(1)
  await until(async () => WAITING.test(await panelText()), 3_000, `${name}: waiting notice follows to the second tab`)
  await shot(`${name}-switched`)
  assert.equal(await isProcessing(id), true, `${name}: still waiting after the switch`)
  return id
}

const cases: Array<[string, () => Promise<void>]> = [
  ...([['wait-1s', 'wait', 1_000], ['wait-3s', 'wait', 3_000], ['wait-8s', 'wait', 8_000], ['slow-page-3s', 'slow', 3_000]] as const)
    .map(([name, plan, delay]): [string, () => Promise<void>] => [name, async () => {
      const id = await open(name, plan)
      await click(TAKE_OVER)
      await Bun.sleep(delay)
      await giveBackWhileBusy(id, name)
      await shot(`${name}-waiting`)
      await expectOneContinuation(id, name)
      await shot(`${name}-continued`)
    }]),
  ['take-over-again', async () => {
    const name = 'take-over-again'
    const id = await open(name, 'wait')
    await click(TAKE_OVER)
    await Bun.sleep(1_000)
    await giveBackWhileBusy(id, name)
    await click(TAKE_OVER)
    await expectNoContinuation(id, name)
    await click(GIVE_BACK)
    await expectOneContinuation(id, name)
  }],
  ['new-message', async () => {
    const name = 'new-message'
    const id = await open(name, 'wait')
    await click(TAKE_OVER)
    await Bun.sleep(1_000)
    await giveBackWhileBusy(id, name)
    await send(id, 'FOLLOW-UP')
    await until(async () => (await chatText()).includes(REPLY), 30_000, `${name}: the new message is answered`)
    await expectNoContinuation(id, name)
    assert.equal(caseState(name).followUps, 1)
  }],
  ['stop', async () => {
    const name = 'stop'
    const id = await open(name, 'wait')
    await click(TAKE_OVER)
    await Bun.sleep(1_000)
    await giveBackWhileBusy(id, name)
    await callOn(live, `async id => { await window.electronAPI.cancelProcessing(id, false) }`, [id])
    await expectNoContinuation(id, name)
  }],
  ['close-page', async () => {
    const name = 'close-page'
    const id = await open(name, 'wait')
    await click(TAKE_OVER)
    await Bun.sleep(1_000)
    await giveBackWhileBusy(id, name)
    await evalOn(live, `${PANEL}.querySelector('button[aria-pressed="true"]').nextElementSibling.click()`)
    await until(async () => PAGE_CLOSED.test(await chatText()), 5_000, `${name}: says that AI will not continue`)
    await shot(`${name}-notice`)
    await expectNoContinuation(id, name)
  }],
  ['switch-close-selected', async () => {
    const name = 'switch-close-selected'
    const id = await giveBackThenSwitch(name)
    await closeTab(1)
    await until(async () => PAGE_CLOSED.test(await chatText()), 5_000, `${name}: says that AI will not continue`)
    await expectNoContinuation(id, name)
  }],
  ['switch-close-background', async () => {
    const name = 'switch-close-background'
    const id = await giveBackThenSwitch(name)
    await closeTab(0)
    await expectOneContinuation(id, name)
    assert.doesNotMatch(await chatText(), PAGE_CLOSED, `${name}: the page AI continues on is still open`)
    assert.match(caseState(name).continuedOn, /Second/, `${name}: AI continues on the selected page`)
  }],
  ['thinking', async () => {
    const id = await open('thinking', 'think')
    await click(TAKE_OVER)
    await Bun.sleep(1_000)
    await click(GIVE_BACK)
    await expectOneContinuation(id, 'thinking')
  }],
  ['after-stopped', async () => {
    const id = await open('after-stopped', 'wait')
    await click(TAKE_OVER)
    await until(async () => !await isProcessing(id), 20_000, 'after-stopped: turn stops')
    await click(GIVE_BACK)
    await expectOneContinuation(id, 'after-stopped')
    assert.doesNotMatch(await chatText(), WAITING, 'after-stopped: nothing to wait for')
  }],
  ['sign-in', async () => {
    const id = await open('sign-in', 'sign-in')
    await until(async () => !await isProcessing(id), 30_000, 'sign-in: AI pauses by itself')
    await click(GIVE_BACK)
    await until(() => caseState('sign-in').continuations > 0, 30_000, 'sign-in: AI continues')
    // Nobody signed in, so the AI sees the same page and pauses again.
    await until(async () => !await isProcessing(id), 30_000, 'sign-in: AI pauses again')
    await Bun.sleep(3_000)
    assert.equal(caseState('sign-in').continuations, 1, 'sign-in: continues exactly once')
  }],
]

const only = process.argv.slice(2)
const failures: string[] = []
try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: root, stdio: 'pipe' })
  const configPath = join(fixture, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  workspaceId = config.workspaces[0].id
  config.llmConnections = [{ slug: connection, name: 'Early return fixture', providerType: 'pi_compat', baseUrl: `http://127.0.0.1:${server.port}/v1`, authType: 'none', models: [connection], defaultModel: connection, customEndpoint: { api: 'openai-completions' }, createdAt: Date.now() }]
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
      console.log(`PASS ${name} (${Date.now() - startedAt}ms) continuations=${caseState(name).continuations}`)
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
