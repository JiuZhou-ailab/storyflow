// input: Built Electron app, a temporary fixture, and a local scripted model
// output: Pass/fail for the compact composer restoring its full height after a turn ends or stops (#720)
// pos: Real Electron flow; prerequisite `bun run electron:build`. Set EVIDENCE_DIR to keep screenshots.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchApp, evalOn, callOn, waitFor, type LaunchedApp } from './perf/launch.ts'

const root = resolve(import.meta.dir, '..')
const evidenceDir = process.env.EVIDENCE_DIR
const fixture = mkdtempSync(join(tmpdir(), 'storyflow-720-composer-height-'))
const connection = 'compact-height-fixture'
const COMPOSER = `document.querySelector('form:has([data-tutorial="chat-input"])')`
const CONTAINER = `${COMPOSER}?.closest('.input-container')`
const EDITOR = `${COMPOSER}?.querySelector('[data-tutorial="chat-input"]')`
const STOP = `${COMPOSER}?.querySelector('button.send-btn[type=button]')`
const SEND = `${COMPOSER}?.querySelector('[data-tutorial="send-button"]')`
const REPLY = 'Fixture reply.'

/** Rounded composer box height and the height the composer content wants. */
const MEASURE = `(() => {
  const container = ${CONTAINER}
  if (!container) return null
  const layer = container.firstElementChild
  return {
    height: Math.round(container.getBoundingClientRect().height),
    natural: Math.round(layer?.getBoundingClientRect().height ?? 0),
  }
})()`

/** The text box must be inside the visible composer, so a click there reaches it. */
const EDITOR_REACHABLE = `(() => {
  const box = ${EDITOR}?.getBoundingClientRect()
  const frame = ${CONTAINER}?.getBoundingClientRect()
  if (!box || !frame) return false
  const top = document.elementFromPoint(box.x + 24, box.y + box.height / 2)
  return box.top >= 0 && box.bottom <= frame.bottom + 1 && Boolean(${EDITOR}.contains(top))
})()`

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(request) {
  const { pathname } = new URL(request.url)
  if (!pathname.endsWith('/chat/completions')) return new Response('not found', { status: 404 })
  const body = await request.json() as { messages: Array<{ role: string; content: unknown }> }
  const lastUser = body.messages.findLastIndex(message => message.role === 'user')
  // Providers may send content as a string or as typed parts.
  const content = body.messages[lastUser]?.content
  const prompt = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map(part => (part as { text?: string }).text ?? '').join('') : ''
  const sse = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'compact-height', object: 'chat.completion.chunk', model: connection, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const reply = (chunks: string[]) => new Response([sse({ role: 'assistant' }), ...chunks, 'data: [DONE]\n\n'].join(''), { headers: { 'content-type': 'text/event-stream' } })
  // A slow turn stays open until the user stops it.
  if (/\bslow\b/.test(prompt)) {
    await Bun.sleep(30_000)
    return reply([sse({ content: 'Too late' }), sse({}, 'stop')])
  }
  return reply([sse({ content: REPLY }), sse({}, 'stop')])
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
const measure = () => evalOn<{ height: number; natural: number } | null>(live, MEASURE)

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

/** Type into the text box with the mouse, so a clipped composer fails here. */
async function typeWithMouse(text: string, label: string) {
  const reachable = () => evalOn<{ reachable: boolean; box: unknown; height: number; top: string }>(live, `(() => {
    const editor = ${EDITOR}
    const container = ${CONTAINER}
    const box = editor?.getBoundingClientRect()
    const frame = container?.getBoundingClientRect()
    const hit = box ? document.elementFromPoint(box.x + 24, box.y + box.height / 2) : null
    return {
      reachable: Boolean(box && frame) && box.top >= 0 && box.bottom <= frame.bottom + 1 && Boolean(editor.contains(hit)),
      box: box ? { top: Math.round(box.top), bottom: Math.round(box.bottom) } : null,
      frame: frame ? { top: Math.round(frame.top), bottom: Math.round(frame.bottom) } : null,
      height: Math.round(frame?.height ?? 0),
      top: (hit?.closest('button, [role]') ?? hit)?.textContent?.trim().slice(0, 40) ?? String(hit?.tagName),
    }
  })()`)
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = await reachable()
    if (state.reachable) break
    if (attempt === 199) throw new Error(`${label}: the text box is not reachable: ${JSON.stringify(state)}`)
    await Bun.sleep(25)
  }
  await callOn(live, `() => { const editor = ${COMPOSER}.querySelector('[data-tutorial="chat-input"]'); editor.focus() }`)
  await live.cdp.send('Input.insertText', { text }, live.sid)
  await until(async () => (await evalOn<string>(live, `${EDITOR}?.textContent ?? ''`)).includes(text), 5_000, `${label}: typed text`)
}

async function sendWithMouse(label: string) {
  await mouseClick(SEND, `${label}: Send`)
  await until(async () => (await pageText()).includes(REPLY), 20_000, `${label}: the reply arrives`)
  await until(() => measure().then(box => box !== null && box.height === box.natural), 10_000, `${label}: the composer expands`)
}

/** A stuck turn would queue the next case behind it. */
async function settleTurn(id: string) {
  if (!await isProcessing(id)) return
  await callOn(live, `async id => { await window.electronAPI.cancelProcessing(id, true) }`, [id]).catch(() => {})
  await until(async () => !await isProcessing(id), 15_000, 'the turn ends')
}

const cases: Array<[string, (width: number) => Promise<void>]> = [
  ['turn-end', async (width) => {
    const name = `turn-end@${width}`
    const id = await create(name)
    await show(id)
    // Send a short turn from the mouse and wait for it to finish.
    await typeWithMouse('hello', name)
    const collapsed: { height: number; natural: number }[] = []
    await mouseClick(SEND, `${name}: Send`)
    await until(async () => {
      const box = await measure()
      if (box) collapsed.push(box)
      return (await pageText()).includes(REPLY) && !await isProcessing(id)
    }, 20_000, `${name}: the turn finishes`)
    await Bun.sleep(1_000)
    const box = await measure()
    assert.ok(box, `${name}: the composer is on screen`)
    assert.ok(box.height > 0, `${name}: the composer has a height`)
    assert.equal(box.height, box.natural, `${name}: the composer shows its whole content`)
    // Wide windows keep the composer open throughout.
    if (width < 768) assert.ok(collapsed.some(state => state.height < state.natural), `${name}: the composer collapsed while working`)
    assert.ok(await evalOn<boolean>(live, EDITOR_REACHABLE), `${name}: the text box is reachable`)
    await shot(name)
    // The restored composer still accepts text and a send.
    await typeWithMouse('again', name)
    await sendWithMouse(name)
  }],
  ['turn-stop', async (width) => {
    const name = `turn-stop@${width}`
    const id = await create(name)
    await show(id)
    // A slow turn runs until the user stops it.
    await typeWithMouse('slow', name)
    await mouseClick(SEND, `${name}: Send`)
    await until(() => evalOn<boolean>(live, `Boolean(${STOP})`), 20_000, `${name}: the turn runs`)
    // Wide windows keep the composer open; narrow ones collapse to the bottom bar.
    if (width < 768) {
      await until(() => measure().then(box => box !== null && box.height < box.natural), 10_000, `${name}: the composer collapses while working`)
    }
    await Bun.sleep(500)
    // Narrow windows enlarge the button, so the collapsed bar must still fit it.
    const inset = await evalOn<{ top: number; bottom: number; right: number }>(live, `(() => {
      const button = ${STOP}.getBoundingClientRect(), frame = ${CONTAINER}.getBoundingClientRect()
      return { top: button.top - frame.top, bottom: frame.bottom - button.bottom, right: frame.right - button.right }
    })()`)
    assert.ok(inset.top >= 4 && inset.bottom >= 4, `${name}: Stop is not clipped: ${JSON.stringify(inset)}`)
    assert.ok(inset.right <= 16, `${name}: Stop sits at the right edge: ${JSON.stringify(inset)}`)
    await mouseClick(STOP, `${name}: Stop`)
    await until(async () => !await isProcessing(id), 10_000, `${name}: Stop ends the turn`)
    await until(() => measure().then(box => box !== null && box.height === box.natural), 10_000, `${name}: the composer expands`)
    await Bun.sleep(500)
    const box = await measure()
    assert.ok(box && box.height > 0, `${name}: the composer has a height`)
    assert.equal(box.height, box.natural, `${name}: the composer shows its whole content`)
    assert.ok(await evalOn<boolean>(live, EDITOR_REACHABLE), `${name}: the text box is reachable`)
    await shot(name)
    await typeWithMouse('after stop', name)
    await sendWithMouse(name)
  }],
]

const only = process.argv.slice(2)
const failures: string[] = []
try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: root, stdio: 'pipe' })
  const configPath = join(fixture, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  workspaceId = config.workspaces[0].id
  config.llmConnections = [{ slug: connection, name: 'Compact height fixture', providerType: 'pi_compat', baseUrl: `http://127.0.0.1:${server.port}/v1`, authType: 'none', models: [connection], defaultModel: connection, customEndpoint: { api: 'openai-completions' }, createdAt: Date.now() }]
  config.defaultLlmConnection = connection
  writeFileSync(configPath, JSON.stringify(config))
  app = await launchApp(fixture, { userDataDir: join(fixture, 'electron-profile') })
  live = { ...app, sid: app.sid }
  await waitFor(live, `document.querySelector('[data-tutorial="activity-profile"]')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(button => /继续使用|Continue/.test(button.textContent))?.click()`)
  await callOn(live, `async id => { await window.electronAPI.switchWorkspace(id) }`, [workspaceId])

  for (const width of [600, 1440]) {
    await live.cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false }, live.sid)
    for (const [name, run] of cases) {
      if (only.length && !only.includes(name)) continue
      const startedAt = Date.now()
      try {
        await run(width)
        console.log(`PASS ${name} (${Date.now() - startedAt}ms)`)
      } catch (error) {
        failures.push(`${name}@${width}`)
        console.log(`FAIL ${name}@${width} (${Date.now() - startedAt}ms) ${error instanceof Error ? error.message : String(error)}`)
        await shot(`${name}-${width}-failed`).catch(() => {})
      }
    }
  }
} finally {
  await app?.close()
  server.stop(true)
  rmSync(fixture, { recursive: true, force: true })
}
assert.deepEqual(failures, [], 'failed cases')
