// input: Built Electron app, a temporary fixture, local pages, and a local scripted model
// output: Pass/fail for opening an address while the previous page still loads, and for AI after the user closed its window (#747)
// pos: Real Electron flow; prerequisite `bun run electron:build`. ROUNDS sets repeats. Set OLD_PAGE_MODE=25s|never and run `ai-navigate-while-body-pending` for the old-response regression probe. Set EVIDENCE_DIR to keep screenshots.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { evaluate } from './perf/cdp.ts'
import { launchApp, evalOn, callOn, waitFor, type LaunchedApp } from './perf/launch.ts'

const root = resolve(import.meta.dir, '..')
const rounds = Number(process.env.ROUNDS ?? 25)
const evidenceDir = process.env.EVIDENCE_DIR
const fixture = mkdtempSync(join(tmpdir(), 'storyflow-747-browser-'))
const guidePath = join(fixture, '.craft-agent', 'docs', 'browser-tools.md')
const connection = 'browser-fixture'
const PANEL_SHOWN = `document.querySelector('[data-capability-panel=browser]')?.getAttribute('aria-hidden') === 'false'`
const DONE = 'Browser steps finished.'
const CLOSED = /closed by the user/i

type Plan = 'overlap' | 'closed' | 'single'
/** What each browser command returned to AI, in order. */
const results = new Map<string, string[]>()
const requestWaiters = new Set<{ prefix: string; done: () => void }>()
const timingStarts = new Map<string, number>()
const timingSamples: number[] = []
/** Settles the moment a page asks for an address that starts with `prefix`. */
const nextRequest = (prefix: string) => new Promise<void>(done => requestWaiters.add({ prefix, done }))
let windowId = ''

const html = (title: string, body = '') => new Response(`<!doctype html><title>${title}</title><h1>${title}</h1>${body}`, { headers: { 'content-type': 'text/html; charset=utf-8' } })
const contentText = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => (part as { text?: string }).text ?? '').join('') : ''

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(request) {
  const { pathname, searchParams, search } = new URL(request.url)
  const number = (name: string) => Number(searchParams.get(name) ?? 0)
  if (request.method === 'GET') {
    const n = searchParams.get('n') ?? ''
    if (pathname === '/new' && timingStarts.has(n)) timingSamples.push(Date.now() - timingStarts.get(n)!)
    for (const waiter of requestWaiters) if ((pathname + search).startsWith(waiter.prefix)) { requestWaiters.delete(waiter); waiter.done() }
  }
  // The delayed response keeps the old document in loading state. This is the regression fixture.
  if (pathname === '/old') {
    const mode = searchParams.get('body') ?? 'picture'
    console.log(`fixture old request mode=${mode} n=${searchParams.get('n')}`)
    if (mode === '25s' || mode === 'never') {
      const encoder = new TextEncoder()
      let cancelled = false
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('<!doctype html><html><head><title>Old page</title></head><body><h1>Old page</h1>'))
          if (mode === '25s') setTimeout(() => {
            if (cancelled) return
            controller.enqueue(encoder.encode('</body></html>'))
            controller.close()
          }, 25_000)
        },
        cancel() { cancelled = true },
      })
      return new Response(stream, { headers: { 'content-type': 'text/html' } })
    }
    return html('Old page', `<img src="/picture?wait=${number('picture')}&n=${searchParams.get('n')}">`)
  }
  if (pathname === '/picture') { await Bun.sleep(number('wait')); return new Response('') }
  if (pathname === '/new') { await Bun.sleep(number('wait')); return html('New page', `<a href="/old?body=${process.env.OLD_PAGE_MODE ?? 'picture'}&picture=1200&n=${searchParams.get('n')}">Slow link</a>`) }
  if (pathname === '/moved') return Response.redirect(`/new?wait=100&n=${searchParams.get('n')}`, 302)
  if (pathname === '/nothing') return new Response(null, { status: 204 })
  if (!pathname.endsWith('/chat/completions')) return new Response('not found', { status: 404 })

  const body = await request.json() as { tools?: Array<{ function?: { name?: string } }>; messages: Array<{ role: string; content: unknown }> }
  const toolName = (suffix: string) => body.tools?.map(tool => tool.function?.name ?? '').find(name => name === suffix || name.endsWith(suffix)) ?? suffix
  const [, name, plan, first] = JSON.stringify(body.messages).match(/case=([\w-]+) plan=([\w-]+) first=([\w-]+)/) ?? []
  const lastUser = body.messages.findLastIndex(message => message.role === 'user')
  const step = body.messages.slice(lastUser + 1).filter(message => message.role === 'assistant').length
  const sse = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'browser', object: 'chat.completion.chunk', model: connection, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const reply = (chunks: string[]) => new Response([sse({ role: 'assistant' }), ...chunks, 'data: [DONE]\n\n'].join(''), { headers: { 'content-type': 'text/event-stream' } })
  const say = (text: string) => reply([sse({ content: text }), sse({}, 'stop')])
  const call = (tool: string, args: object) => {
    const command = (args as { command?: string }).command
    const match = command?.match(/navigate .*?[?&]n=([^&\s]+)/)
    if (match) timingStarts.set(match[1], Date.now())
    return reply([sse({ tool_calls: [{ index: 0, id: `call_${crypto.randomUUID().slice(0, 8)}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }), sse({}, 'tool_calls')])
  }
  if (!name || !body.tools?.length) return say('Fixture')

  const seen = results.get(name) ?? []
  results.set(name, seen)
  const last = body.messages.at(-1)
  if (last?.role === 'tool') seen.push(contentText(last.content))
  if (step === 0) return call(toolName('read'), { path: guidePath })
  const page = (n: number) => `${origin}/new?wait=50&n=${name}-${n}`
  const commands: Record<Plan, Array<() => string>> = {
    // Follow a link to a page that takes long to load, then open another address straight away.
    overlap: [() => `navigate ${page(0)}`, ...Array.from({ length: rounds }, (_, i) => [
      () => 'snapshot',
      () => `click ${seen.at(-1)?.match(/(@e\d+)[^\n]*Slow link/)?.[1] ?? '@e1'}`,
      () => `navigate ${page(i + 1)}`,
    ]).flat()],
    closed: [
      () => `focus ${windowId}`, () => 'snapshot',
      () => first === 'navigate' ? `navigate ${page(1)}` : first!,
      () => 'windows', () => 'snapshot',
      () => 'open', () => `navigate ${page(2)}`,
    ],
    single: [() => `focus ${windowId}`, () => `navigate ${page(0)}`],
  }
  const command = commands[plan as Plan][step - 1]?.()
  // The user closes the window while AI is thinking about its next command.
  if (plan === 'closed' && step === 3) await closeWindowByToolbar()
  return command ? call(toolName('browser_tool'), { command }) : say(DONE)
} })
const origin = `http://127.0.0.1:${server.port}`
const otherSite = `http://localhost:${server.port}`

let app: LaunchedApp | undefined
let live!: LaunchedApp
let workspaceId = ''

async function until(check: () => boolean | Promise<boolean>, timeoutMs: number, label: string) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(20)
  }
  throw new Error(`timeout: ${label}`)
}
async function shot(name: string) {
  if (!evidenceDir) return
  mkdirSync(evidenceDir, { recursive: true })
  const image = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, live.sid)
  writeFileSync(join(evidenceDir, `${name}.png`), Buffer.from(image.data, 'base64'))
}

type Page = { id: string; surface?: string; ownerSessionId: string | null; url: string; title: string; isLoading: boolean }
const pages = () => callOn<Page[]>(live, `async () => window.electronAPI.browserPane.list()`)
const pageState = async () => (await pages()).find(page => page.id === windowId)
type Opened = { url?: string; title?: string; error?: string }
/** Open an address and report what navigate() answered. */
const open = (url: string) => callOn<Opened>(live, `async (id, url) =>
  window.electronAPI.browserPane.navigate(id, url).then(({ url, title }) => ({ url, title }), error => ({ error: String(error?.message ?? error) }))`, [windowId, url])
const startOpen = (url: string) => callOn(live, `(id, url) => { void window.electronAPI.browserPane.navigate(id, url).catch(() => {}) }`, [windowId, url])
const createWindow = async () => { windowId = await callOn<string>(live, `async () => window.electronAPI.browserPane.create({ show: true })`) }
async function createSettledWindow() {
  await createWindow()
  await Bun.sleep(300)
  await until(async () => (await pageState())?.isLoading === false, 5_000, 'the empty window has loaded')
}
const destroyWindow = () => callOn(live, `async id => { await window.electronAPI.browserPane.destroy(id) }`, [windowId])
/** The same call as "Close window" in the menu of the window's own toolbar. */
async function closeWindowByToolbar() {
  const { targetInfos } = await live.cdp.send('Target.getTargets')
  const target = targetInfos.find((info: { url: string }) => info.url.includes(`browser-toolbar.html?instanceId=${windowId}`))
  const { sessionId } = await live.cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })
  void evaluate(live.cdp, sessionId, `void window.browserToolbar.closeWindowEntirely()`).catch(() => {})
  await until(async () => !await pageState(), 5_000, 'the window closes')
}

let serial = 0
/** Leave `old` loading, then open `next` and return its answer. Once its picture is requested, the old page is on screen. */
async function overlap(old: string, next: string, ready = '/picture', delay = 0): Promise<Opened> {
  const loading = nextRequest(ready)
  const previous = open(old)
  await loading
  if (delay) await Bun.sleep(delay)
  const answer = await open(next)
  await previous
  return answer
}
async function repeat(label: string, run: (n: string) => Promise<[Opened, string]>) {
  const wrong: string[] = []
  for (let i = 0; i < rounds; i++) {
    const [answer, url] = await run(String(++serial))
    if (answer.url !== url || answer.title !== 'New page') wrong.push(answer.error ?? `${answer.title} ${answer.url}`)
    await until(async () => !(await pageState())?.isLoading, 5_000, `${label}: settles`)
    assert.equal((await pageState())?.url, url, `${label}: the window ends up on the new address`)
  }
  console.log(`  ${label}: ${wrong.length}/${rounds} wrong${wrong.length ? `, for example ${wrong[0]}` : ''}`)
  assert.equal(wrong.length, 0, `${label}: every answer is about the new address`)
}
/** Same outcome whether or not the previous page was still loading. */
async function sameWhenIdle(next: (n: string) => string, expected: RegExp, during?: () => Promise<unknown>) {
  for (const busy of [false, true]) {
    const n = String(++serial)
    assert.equal((await open(`${origin}/new?n=${n}`)).title, 'New page')
    const answering = busy ? overlap(`${origin}/old?picture=700&n=${n}`, next(n)) : open(next(n))
    await during?.()
    const answer = await answering
    console.log(`  ${busy ? 'still loading' : 'idle'}: ${answer.error ?? `${answer.title} ${answer.url}`}`)
    assert.match(answer.error ?? `${answer.title} ${answer.url}`, expected, busy ? 'previous page still loading' : 'idle')
    await until(async () => !(await pageState())?.isLoading, 5_000, 'settles')
  }
}

async function startConversation(name: string, plan: Plan, first = 'none'): Promise<string> {
  const id = await callOn<string>(live, `async (workspaceId, connection, name) =>
    (await window.electronAPI.createSession(workspaceId, { name, permissionMode: 'allow-all', llmConnection: connection, model: connection })).id`, [workspaceId, connection, name])
  await callOn(live, `async (workspaceId, id) => {
    const url = new URL(location.href)
    url.search = new URLSearchParams({ workspaceId, ws: workspaceId, route: 'allSessions/session/' + id }).toString()
    location.href = url.href
  }`, [workspaceId, id])
  await Bun.sleep(300)
  await waitFor(live, `location.search.includes(${JSON.stringify(id)}) && document.querySelector('[data-tutorial="chat-input"]') && window.electronAPI?.sendMessage`)
  await Bun.sleep(500)
  if (await evalOn<boolean>(live, PANEL_SHOWN)) await evalOn(live, `document.querySelector('[data-testid=collapse-right-workspace]').click()`)
  await waitFor(live, `!(${PANEL_SHOWN})`, 5_000, `${name}: the sidebar is shut`)
  await callOn(live, `async (id, text) => { await window.electronAPI.sendMessage(id, text) }`, [id, `case=${name} plan=${plan} first=${first}`])
  return id
}
const isProcessing = (id: string) => callOn<boolean>(live, `async id => Boolean((await window.electronAPI.getSessionMessages(id))?.isProcessing)`, [id])

const closedByUser = (first: string): [string, () => Promise<void>] => [`closed-window-${first}`, async () => {
  const name = `closed-${first}`
  await createSettledWindow()
  assert.equal((await open(`${origin}/new?n=${name}`)).title, 'New page')
  const id = await startConversation(name, 'closed', first)
  const seen = () => results.get(name) ?? []
  let blank = ''
  // Up to its own `open`, AI has not asked for another page.
  await until(async () => {
    const opened = (await pages()).find(page => page.surface === 'sidebar' && page.ownerSessionId === id)
    if (seen().length < 6 && (opened || await evalOn<boolean>(live, PANEL_SHOWN))) blank ||= `after ${seen().length} results`
    if (seen().length === 6 && !blank) await shot(name)
    return seen().length >= 8 && !await isProcessing(id)
  }, 90_000, `${name}: AI finishes`)
  const [, focused, before, after, windows, again, , reopened] = seen()
  console.log(`  ${first}: ${after?.split('\n').slice(0, 3).join(' / ')}`)
  assert.match(focused ?? '', new RegExp(windowId), `${name}: AI switched to the window`)
  assert.match(before ?? '', /Slow link/, `${name}: AI read the window`)
  assert.match(after ?? '', CLOSED, `${name}: AI is told that the window was closed`)
  assert.doesNotMatch(windows ?? '', new RegExp(windowId), `${name}: the window is gone`)
  assert.match(again ?? '', CLOSED, `${name}: AI is told until it opens a page itself`)
  assert.equal(blank, '', `${name}: no page opens in the sidebar on its own`)
  assert.match(reopened ?? '', /Title: New page/, `${name}: AI can open the sidebar page and go on`)
}]

const cases: Array<[string, () => Promise<void>]> = [
  ['old-page-finishes-first', () => repeat('old page finishes first', async n => {
    const url = `${origin}/new?wait=400&n=${n}`
    return [await overlap(`${origin}/old?picture=150&n=${n}`, url), url]
  })],
  ['old-page-interrupted', () => repeat('old page interrupted', async n => {
    const url = `${origin}/new?wait=50&n=${n}`
    return [await overlap(`${origin}/old?picture=1500&n=${n}`, url), url]
  })],
  ['old-page-on-another-site', () => repeat('old page on another site', async n => {
    const url = `${origin}/new?wait=50&n=${n}`
    return [await overlap(`${otherSite}/old?picture=1500&n=${n}`, url), url]
  })],
  ['old-page-just-arriving', () => repeat('old page just arriving', async n => {
    const url = `${origin}/new?wait=250&n=${n}`
    return [await overlap(`${otherSite}/old?picture=60&n=${n}`, url, '/old', Number(n) % 6), url]
  })],
  ['same-address-twice', () => repeat('same address twice', async n => {
    const url = `${origin}/new?wait=100&n=${n}`
    const requested = nextRequest(`/new?wait=100&n=${n}`)
    const first = overlap(`${origin}/old?picture=1500&n=${n}`, url)
    await requested
    const answer = await open(url)
    await first
    return [answer, url]
  })],
  ['window-just-created', () => repeat('window just created', async n => {
    if (await pageState()) await destroyWindow()
    await createWindow()
    const url = `${origin}/new?n=${n}`
    return [await open(url), url]
  })],
  ['redirect', () => sameWhenIdle(n => `${origin}/moved?n=${n}`, /^New page .*\/new\?wait=100/)],
  ['refused', () => sameWhenIdle(() => 'http://127.0.0.1:9999/', /ERR_CONNECTION_REFUSED/)],
  ['no-content', () => sameWhenIdle(n => `${origin}/nothing?n=${n}`, /ERR_FAILED/)],
  ['stop', () => sameWhenIdle(n => `${origin}/new?wait=3000&n=${n}`, /ERR_FAILED|ERR_ABORTED|\(-3\)/, async () => {
    await nextRequest('/new?wait=3000')
    await callOn(live, `async id => { await window.electronAPI.browserPane.stop(id) }`, [windowId])
  })],
  ['replaced-by-newer', async () => {
    const opening = nextRequest('/new?wait=2000')
    const first = overlap(`${origin}/old?picture=1500&n=${++serial}`, `${origin}/new?wait=2000&n=${serial}`)
    await opening
    const url = `${origin}/new?wait=50&n=${++serial}`
    assert.deepEqual(await open(url), { url, title: 'New page' })
    assert.match((await first).error ?? 'no error', /ERR_ABORTED/)
  }],
  ['timeout', async () => {
    const n = ++serial
    const answer = () => evalOn<string | null>(live, `window.__timedOut ?? null`)
    void open(`${origin}/old?picture=1500&n=${n}`)
    await nextRequest(`/picture?wait=1500&n=${n}`)
    const startedAt = Date.now()
    // A CDP call gives up after 30s as well, so leave the answer in the page and look for it.
    await evalOn(live, `void window.electronAPI.browserPane.navigate(${JSON.stringify(windowId)}, ${JSON.stringify(`${origin}/new?wait=33000&n=${n}`)})
      .then(() => { window.__timedOut = 'opened' }, error => { window.__timedOut = String(error?.message ?? error) })`)
    await until(async () => await answer() !== null, 35_000, 'navigate() gives up')
    // The app's own request limit is also 30s and starts a little earlier, so either of the two may answer.
    assert.match(await answer() ?? '', /timed out after 30s|Request timeout: browser-pane:navigate/)
    assert.ok(Date.now() - startedAt > 29_000)
    await callOn(live, `async id => { await window.electronAPI.browserPane.stop(id) }`, [windowId])
  }],
  ['ai-opens-while-loading', async () => {
    const name = 'overlap'
    const id = await startConversation(name, 'overlap')
    const total = 2 + rounds * 3
    await until(async () => (results.get(name)?.length ?? 0) >= total && !await isProcessing(id), Number(process.env.AI_TIMEOUT_MS ?? (30_000 + rounds * 6_000)), `${name}: AI finishes`)
    const answers = results.get(name)!.filter((_, i) => i > 1 && (i - 1) % 3 === 0)
    const wrong = answers.filter((text, i) => !text.includes(`n=${name}-${i + 1}\n`) || !text.includes('Title: New page'))
    console.log(`  AI: ${wrong.length}/${answers.length} wrong${wrong[0] ? `, for example ${wrong[0].slice(0, 200)}` : ''}`)
    console.log(`  AI: ${answers.at(-1)?.split('\n').slice(0, 4).join(' / ')}`)
    console.log(`  navigate-to-request: ${timingSamples.join(', ')}ms`)
    assert.equal(answers.length, rounds)
    assert.equal(wrong.length, 0)
  }],
  ['ai-navigate-while-body-pending', async () => {
    const mode = process.env.OLD_PAGE_MODE ?? '25s'
    const samples: number[] = []
    for (let i = 0; i < rounds; i++) {
      const n = `body-${mode}-${i}`
      const oldUrl = `${origin}/old?body=${mode}&n=${n}`
      console.log(`body probe ${i}: starting old request`)
      const requested = nextRequest(`/old?body=${mode}&n=${n}`)
      await startOpen(oldUrl)
      console.log(`body probe ${i}: navigation dispatched`)
      await requested
      console.log(`body probe ${i}: old request arrived`)
      await until(async () => (await pageState())?.url.includes('/old') === true, 5_000, `body-${mode}-${i}: old URL appears`)
      const name = `body-${mode}-${i}`
      const id = await startConversation(name, 'single')
      await until(async () => (results.get(name)?.length ?? 0) >= 3 && !await isProcessing(id), Number(process.env.AI_TIMEOUT_MS ?? 60_000), `${name}: AI finishes`)
      const answer = results.get(name)?.at(-1) ?? ''
      console.log(`  answer=${answer.split('\n').slice(0, 6).join(' / ')}`)
      assert.match(answer, /Title: New page/)
      assert.match(answer, new RegExp(`n=${name}-0`))
      const sample = timingSamples.shift()
      if (sample !== undefined) samples.push(sample)
    }
    console.log(`  body=${mode} navigate-to-request: ${samples.join(', ')}ms`)
    assert.equal(samples.length, rounds)
  }],
  closedByUser('snapshot'),
  closedByUser('navigate'),
  closedByUser('open'),
]

const only = process.argv.slice(2)
const failures: string[] = []
try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: root, stdio: 'pipe' })
  const configPath = join(fixture, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  workspaceId = config.workspaces[0].id
  config.llmConnections = [{ slug: connection, name: 'Browser fixture', providerType: 'pi_compat', baseUrl: `${origin}/v1`, authType: 'none', models: [connection], defaultModel: connection, customEndpoint: { api: 'openai-completions' }, createdAt: Date.now() }]
  config.defaultLlmConnection = connection
  writeFileSync(configPath, JSON.stringify(config))
  mkdirSync(join(fixture, '.craft-agent', 'docs'), { recursive: true })
  writeFileSync(guidePath, '# Browser tools\nUse browser_tool for browser automation.\n')
  app = await launchApp(fixture, { userDataDir: join(fixture, 'electron-profile') })
  // app.sid follows the newest page, including the browser windows. Stay on the app window.
  live = { ...app, sid: app.sid }
  await waitFor(live, `document.querySelector('[data-tutorial="activity-profile"]')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(button => /继续使用|Continue/.test(button.textContent))?.click()`)
  await callOn(live, `async id => { await window.electronAPI.switchWorkspace(id) }`, [workspaceId])
  await createSettledWindow()

  for (const [name, run] of cases) {
    if (only.length && !only.includes(name)) continue
    const startedAt = Date.now()
    try {
      await run()
      console.log(`PASS ${name} (${Date.now() - startedAt}ms)`)
    } catch (error) {
      failures.push(name)
      console.log(`FAIL ${name} (${Date.now() - startedAt}ms) ${error instanceof Error ? error.message : String(error)}`)
      if (process.env.VERBOSE) console.log(JSON.stringify([...results].map(([key, texts]) => [key, texts.map(text => text.slice(0, 300))]), null, 1), JSON.stringify(await pages()))
      await shot(`${name}-failed`).catch(() => {})
    }
  }
} finally {
  await app?.close()
  server.stop(true)
  rmSync(fixture, { recursive: true, force: true })
}
assert.deepEqual(failures, [], 'failed cases')
