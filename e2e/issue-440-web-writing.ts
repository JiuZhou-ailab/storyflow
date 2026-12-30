// input: The built app, a synthetic project, a local article page and a scripted model
// output: Assertions and one screenshot per feature of issue #440 in docs/evidence/issue-440
// pos: Real-window acceptance for quoting, saving and annotating web pages and for user-only actions
//
// Uses a temporary fixture and an isolated Electron profile. The system clipboard is not touched.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import labels from '../packages/shared/src/i18n/locales/zh-Hans.json'
import { callOn, evalOn, launchApp, waitFor, type LaunchedApp } from './perf/launch.ts'

type Rgb = [number, number, number]
interface Box { x: number; y: number; width: number; height: number }

const SCALE = Number(process.env.E2E_SCALE ?? 2)
const root = resolve(import.meta.dir, '..')
const evidence = process.env.E2E_EVIDENCE ?? join(root, 'docs/evidence/issue-440')
const fixture = mkdtempSync(join(tmpdir(), 'storyflow-440-'))
const connection = 'web-writing-fixture'
const CORNERS: Rgb[] = [[200, 30, 30], [30, 140, 60], [30, 60, 200], [230, 170, 20]]
const log: string[] = ['command: bun run e2e/issue-440-web-writing.ts', `device scale factor: ${SCALE}`]
const note = (line: string) => { log.push(line); console.log(line) }

// ---- Page, pictures and model ---------------------------------------------

function png(width: number, height: number, pixel: (x: number, y: number) => Rgb): Uint8Array<ArrayBuffer> {
  const rows = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rows.set(pixel(x, y), y * (width * 3 + 1) + 1 + x * 3)
  }
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8)
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', new Uint8Array()),
  ]))
}

const quadrant = (width: number, height: number) => (x: number, y: number) => CORNERS[(x < width / 2 ? 0 : 1) + (y < height / 2 ? 0 : 2)]!
const map = png(480, 270, (x, y) => (x % 48 < 3 || y % 54 < 3 ? [245, 238, 220] : [176, 146, 104]))
const cover = png(640, 400, quadrant(640, 400))
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><script>alert(1)</script></svg>'

const FIRST = '长安外郭城东西约九千七百米，南北约八千六百米，由二十五条大街划成一百零八坊。'
const SECOND = '坊门晨启昏闭。鼓声六百下之后，街上不许再有行人，违者称为“犯夜”。'
const SIDE_QUESTION = '先不管评论，坊墙有多高？'
const GREETING = '好。你可以在右侧查资料，看到合适的直接引用过来。'
const article = `<!doctype html><html lang="zh"><meta charset="utf-8"><title>长安城的坊市制度</title>
<style>body{margin:0;padding:24px;font:16px/1.8 system-ui;color:#222;background:#fff}h1{font-size:24px}img{max-width:100%;display:block}
#marker{width:200px;height:120px;background:conic-gradient(rgb(30,140,60) 25%,rgb(230,170,20) 0 50%,rgb(30,60,200) 0 75%,rgb(200,30,30) 0)}
#post{margin-top:32px;padding:16px;border:1px solid #ddd}</style>
<h1>长安城的坊市制度</h1>
<p id="first">${FIRST}\u200b\u202e</p>
<img src="/map.png" alt="坊市示意图">
<p id="second">${SECOND}</p>
<img src="/icon.svg" alt="脚本图标">
<p>东市与西市各占两坊之地，日中击鼓开市，日入前七刻击钲散市。</p>
<div id="marker"></div>
<p>坊内有十字街，再分小巷，称为“曲”。</p>
<form id="post" onsubmit="event.preventDefault();document.getElementById('state').textContent='已发布 '+(++window.posts)+' 次'">
<label>评论 <input name="comment"></label> <button>发布</button> <span id="state">尚未发布</span></form>
<div style="height:600px"></div><script>window.posts=0</script></html>`

interface ModelMessage { role: string; content?: unknown }
const requests: ModelMessage[][] = []
const textOf = (message: ModelMessage | undefined) => typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '')

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const { pathname } = new URL(request.url)
  if (pathname === '/article') return new Response(article, { headers: { 'content-type': 'text/html' } })
  if (pathname === '/map.png') return new Response(map, { headers: { 'content-type': 'image/png' } })
  if (pathname === '/icon.svg') return new Response(svg, { headers: { 'content-type': 'image/svg+xml' } })
  if (!pathname.endsWith('/chat/completions')) return new Response('not found', { status: 404 })

  const body = await request.json() as { tools?: Array<{ function?: { name?: string } }>; messages: ModelMessage[] }
  const sse = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'web-writing', model: connection, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const reply = (...events: string[]) => new Response([sse({ role: 'assistant' }, null), ...events, 'data: [DONE]\n\n'].join(''), { headers: { 'content-type': 'text/event-stream' } })
  const say = (content: string) => reply(sse({ content }, null), sse({}, 'stop'))
  const tool = (suffix: string, args: object) => {
    const name = body.tools?.map(item => item.function?.name ?? '').find(item => item === suffix || item.endsWith(suffix)) ?? suffix
    return reply(sse({ tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null), sse({}, 'tool_calls'))
  }

  // Side requests of the app, such as suggesting the next message, carry no tools.
  if (!body.tools?.length) return say('接着写下一段。')
  requests.push(body.messages)
  // Still answering: the turn runs until the user stops it.
  if (textOf(body.messages.findLast(message => message.role === 'user')).includes(SIDE_QUESTION)) {
    return new Response(new ReadableStream({ start: stream => stream.enqueue(new TextEncoder().encode(sse({ role: 'assistant', content: '我想想' }, null))) }), { headers: { 'content-type': 'text/event-stream' } })
  }
  const start = body.messages.findLastIndex(message => message.role === 'user' && textOf(message).includes('帮我发布这条评论'))
  if (start < 0) return say(textOf(body.messages.at(-1)).includes(FIRST) ? '要点：一百零八坊、晨启昏闭、鼓声六百下。“犯夜”可以直接写进冲突。' : GREETING)
  const results = body.messages.slice(start).filter(message => message.role === 'tool').map(textOf)
  if (results.length === 0) return tool('read', { path: join(fixture, '.craft-agent', 'docs', 'browser-tools.md') })
  if (results.length === 1) return tool('browser_tool', { command: 'snapshot' })
  if (results.length === 2) {
    const ref = /(@e\d+) \[button\] \\?"发布/.exec(results[1]!)?.[1]
    return ref ? tool('browser_tool', { command: `click ${ref}` }) : say(`没有找到发布按钮：${results[1]!.slice(0, 2000)}`)
  }
  return say('评论已经由你亲自发布，我没有代为点击。')
} })
const articleUrl = `http://127.0.0.1:${server.port}/article`

// ---- Driving the window ----------------------------------------------------

let app: LaunchedApp
let guestSession = ''
const host = <T>(expression: string) => evalOn<T>(app, expression)
async function page<T>(expression: string): Promise<T> {
  const { result, exceptionDetails } = await app.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, guestSession)
  if (exceptionDetails) throw new Error(`page: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`)
  return result.value as T
}
async function until<T>(label: string, read: () => Promise<T | undefined | null | false> | T | undefined | null | false, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await Bun.sleep(100)
  }
  throw new Error(`timed out: ${label}`)
}

async function drag(session: string, from: { x: number; y: number }, to = from) {
  const mouse = (type: string, at: { x: number; y: number }) =>
    app.cdp.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 }, session)
  await mouse('mousePressed', from)
  if (to !== from) {
    for (const part of [0.3, 0.7, 1]) await mouse('mouseMoved', { x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part })
  }
  await mouse('mouseReleased', to)
}
const boxOf = (selector: string) => `(() => { const box = ${selector}?.getBoundingClientRect(); return box && box.width ? { x: box.x, y: box.y, width: box.width, height: box.height } : null })()`
const centre = ({ x, y, width, height }: Box) => ({ x: x + width / 2, y: y + height / 2 })
const css = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const button = (name: string, within = 'document') =>
  `[...${within}.querySelectorAll('button')].find(item => !item.disabled && item.checkVisibility() && (item.getAttribute('aria-label') ?? item.innerText).trim() === ${JSON.stringify(name)})`

/** Clicks at a screen position, once the target rests there and nothing covers it. */
async function click(selector: string, label: string) {
  let last = ''
  const box = await until(label, async () => {
    const now = await host<Box | null>(`(() => {
      const item = ${selector}
      const box = item?.getBoundingClientRect()
      const top = box?.width && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
      return top && item.contains(top) ? { x: box.x, y: box.y, width: box.width, height: box.height } : null
    })()`)
    const settled = now && JSON.stringify(now) === last
    last = JSON.stringify(now)
    return settled && now
  })
  await drag(app.sid, centre(box))
}
/** Out of the way, so that notices under the pointer can expire. */
const restPointer = () => app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 500, y: 400 }, app.sid)
/** Views may still be mounting: type only once the field holds the focus and the text arrived. */
async function fill(selector: string, text: string) {
  const field = `(() => { const field = ${selector}; return field && { focused: field.contains(document.activeElement), text: field.value ?? field.innerText } })()`
  await until(`field for ${text}`, async () => {
    if (!(await host<{ focused: boolean } | null>(field))?.focused) await click(selector, text)
    if (!(await host<{ focused: boolean } | null>(field))?.focused) return false
    await app.cdp.send('Input.insertText', { text }, app.sid)
    await Bun.sleep(300)
    return (await host<{ text: string } | null>(field))?.text.includes(text)
  })
}
async function press(key: string, code: number, modifiers = 0) {
  for (const step of ['keyDown', 'keyUp']) {
    await app.cdp.send('Input.dispatchKeyEvent', { type: step, key, code: key, windowsVirtualKeyCode: code, modifiers, ...(key === 'Enter' && step === 'keyDown' && !modifiers ? { text: '\r' } : {}) }, app.sid)
  }
}
async function shoot(name: string) {
  await restPointer()
  await until('notices gone', () => host(`document.querySelector('[data-sonner-toast]') === null`))
  await host(`Promise.all(document.getAnimations().filter(item => item.effect?.getTiming().iterations !== Infinity).map(item => item.finished.catch(() => {})))`)
  await Bun.sleep(400)
  const { data } = await app.cdp.send('Page.captureScreenshot', { format: 'png' }, app.sid)
  writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
  note(`screenshot: ${name}.png`)
}

/** Guest coordinates to window coordinates. */
async function inWindow(box: Box): Promise<Box> {
  const view = (await host<Box | null>(boxOf(css('[data-capability-panel=browser] webview'))))!
  return { ...box, x: box.x + view.x, y: box.y + view.y }
}
async function select(id: string) {
  const line = await page<Box>(`(() => { const range = document.createRange(); range.selectNodeContents(document.getElementById(${JSON.stringify(id)})); const rects = [...range.getClientRects()]; const last = rects.at(-1); return { x: rects[0].x, y: rects[0].y + rects[0].height / 2, width: last.right - rects[0].x, height: last.y + last.height / 2 - rects[0].y - rects[0].height / 2 } })()`)
  await drag(guestSession, { x: line.x + 1, y: line.y }, { x: line.x + line.width - 1, y: line.y + line.height })
  await until('selection bar', () => host<Box | null>(boxOf(css('[data-testid=web-selection-bar]'))))
}
const draft = () => host<string>(`[...document.querySelectorAll('[data-focus-zone=chat] [role=textbox]')].map(item => item.innerText).join('')`)
const scrollChatDown = () => host(`document.querySelectorAll('[data-focus-zone=chat] *').forEach(item => { if (item.scrollHeight > item.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(item).overflowY)) item.scrollTop = item.scrollHeight })`)
const tab = (id: string) => click(css(`[data-capability="${id}"]`), `${id} tab`)
async function pixels(base64: string): Promise<{ width: number; height: number; at: Rgb[] }> {
  return callOn(app, `async function(data) {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))]))
    const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d')
    canvas.drawImage(image, 0, 0)
    const { width, height } = image
    // Two pixels in from each corner and on both sides of the middle lines.
    const points = [[2, 2], [width - 3, 2], [2, height - 3], [width - 3, height - 3],
      [width / 2 - 3, height / 2 - 3], [width / 2 + 2, height / 2 - 3], [width / 2 - 3, height / 2 + 2], [width / 2 + 2, height / 2 + 2]]
    return { width, height, at: points.map(([x, y]) => [...canvas.getImageData(Math.floor(x), Math.floor(y), 1, 1).data].slice(0, 3)) }
  }`, [base64])
}
function assertQuadrants(name: string, found: Awaited<ReturnType<typeof pixels>>) {
  for (const [index, colour] of found.at.entries()) {
    const wanted = CORNERS[index % 4]!
    assert.ok(colour.every((value, channel) => Math.abs(value - wanted[channel]!) <= 24), `${name}: pixel ${index} is ${colour}, expected ${wanted}`)
  }
}

// ---- Scenario --------------------------------------------------------------

async function main() {
  mkdirSync(evidence, { recursive: true })
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: root, stdio: 'pipe' })
  const configPath = join(fixture, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const workspace = config.workspaces[0]
  const project: string = workspace.rootPath
  config.llmConnections = [{ slug: connection, name: 'Web writing fixture', providerType: 'pi_compat', baseUrl: `http://127.0.0.1:${server.port}/v1`, authType: 'none', models: [connection], defaultModel: connection, customEndpoint: { api: 'openai-completions', supportsImages: true }, createdAt: Date.now() }]
  config.defaultLlmConnection = connection
  writeFileSync(configPath, JSON.stringify(config))
  mkdirSync(join(fixture, '.craft-agent', 'docs'), { recursive: true })
  writeFileSync(join(fixture, '.craft-agent', 'docs', 'browser-tools.md'), '# Browser tools\nUse browser_tool for browser automation.\n')
  const chapter = join(project, '正文', '第001章.md')
  writeFileSync(chapter, '# 第001章\n\n鼓声还没停，他已经跑过了第三个街口。\n')
  mkdirSync(join(project, '图'))
  writeFileSync(join(project, '图', '封面.png'), cover)

  const launched = await launchApp(fixture, { userDataDir: join(fixture, 'electron-profile'), switches: [`--force-device-scale-factor=${SCALE}`, '--force-color-profile=srgb', '--lang=zh-CN'], processLogPath: process.env.E2E_APP_LOG })
  // The page in the sidebar attaches as one more page. Keep driving the window itself.
  app = { ...launched, sid: launched.sid }
  app.cdp.on('Target.attachedToTarget', target => {
    if (target.sessionId !== app.sid && ['page', 'webview'].includes(target.targetInfo?.type)) guestSession = target.sessionId
  })
  await app.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, app.sid)
  await waitFor(app, `document.querySelector('[data-tutorial="activity-profile"]')`)
  await host(`[...document.querySelectorAll('[role="dialog"] button')].find(item => /继续使用|Continue/.test(item.textContent))?.click()`)
  const session = await callOn<{ id: string }>(app, `async function(workspaceId, connection) {
    await window.electronAPI.switchWorkspace(workspaceId)
    const session = await window.electronAPI.createSession(workspaceId, { name: '长安旧事', permissionMode: 'allow-all', llmConnection: connection, model: connection })
    const url = new URL(location.href)
    url.search = new URLSearchParams({ workspaceId, ws: workspaceId, route: 'allSessions/session/' + session.id }).toString()
    setTimeout(() => { location.href = url.href })
    return session
  }`, [workspace.id, connection])
  await waitFor(app, `location.search.includes(${JSON.stringify(session.id)}) && document.querySelector('[data-focus-zone=chat] [role=textbox]')`)
  assert.equal(await host('devicePixelRatio'), SCALE)

  const openFile = async (folder: string, name: string) => {
    const row = (text: string) => `[...document.querySelectorAll('[data-capability-panel=files] [role=treeitem], [data-capability-panel=files] [data-focus-zone=sidebar] button')].filter(item => item.checkVisibility()).find(item => item.innerText.trim().startsWith(${JSON.stringify(text)}))`
    await until(`${folder} unfolded`, async () => {
      if (await host(boxOf(row(name)))) return true
      await click(row(folder), folder)
      await Bun.sleep(500)
      return host(boxOf(row(name)))
    })
    await click(row(name), name)
  }

  // The right side opens once the conversation has started.
  await fill(css('[data-focus-zone=chat] [role=textbox]'), '这一章写长安宵禁。')
  await press('Enter', 13)
  await waitFor(app, `document.querySelector('[data-focus-zone=chat]').innerText.includes(${JSON.stringify(GREETING)})`)
  await until('right side', () => host(`document.querySelector('[data-testid=expand-right-workspace], [data-capability=files]') !== null`))
  if (await host(boxOf(css('[data-testid=expand-right-workspace]')))) await click(css('[data-testid=expand-right-workspace]'), 'right side')
  await tab('files')
  await openFile('正文', '第001章')
  await waitFor(app, `document.querySelector('[data-testid=text-document] .ProseMirror')?.innerText.includes('第三个街口')`)

  await tab('browser')
  await fill(css('[data-capability-panel=browser] fieldset input'), articleUrl)
  await press('Enter', 13)
  await until('article', () => guestSession && page<boolean>(`document.getElementById('marker') !== null && document.readyState === 'complete' && innerWidth > 100`).catch(() => false))

  // 1. Selected text
  const asked = requests.length
  const bar = css('[data-testid=web-selection-bar]')
  await select('first')
  await click(button(labels['browser.quoteToChat'], bar), 'quote to chat')
  const quoted = await until('draft', async () => { const text = await draft(); return text.includes(FIRST) && text })
  assert.ok(quoted.includes('[长安城的坊市制度]') || quoted.includes('长安城的坊市制度'), quoted)
  assert.ok(quoted.includes(articleUrl), quoted)
  assert.doesNotMatch(quoted, /[\u200b\u202e]/)
  assert.equal(requests.length, asked, 'quoting only fills the draft')
  await select('second')
  await shoot('1-selection-bar')
  await click(button(labels['browser.quoteToDocument'], bar), 'quote to manuscript')
  await click(button(labels['browser.showInDocument']), 'show in manuscript')
  await until('files tab', () => host(`document.querySelector('[data-capability-panel=files]')?.getAttribute('aria-hidden') === 'false'`))
  await waitFor(app, `document.querySelector('[data-testid=text-document] .ProseMirror blockquote')?.innerText.includes('犯夜')`)
  const saved = await until('manuscript on disk', () => { const text = readFileSync(chapter, 'utf8'); return text.includes(SECOND) && text })
  assert.equal(saved.split(SECOND).length, 2, saved)
  assert.ok(saved.startsWith('# 第001章\n\n鼓声还没停'), saved)
  assert.ok(saved.includes(`> —— [长安城的坊市制度](${articleUrl})`), saved)
  await shoot('1-quote-in-manuscript')
  await tab('browser')
  await select('first')
  await click(button(labels['browser.distill'], bar), 'distill')
  const distilled = await until('distill request', () => requests.map(messages => textOf(messages.findLast(message => message.role === 'user'))).find(text => text.includes(FIRST)))
  assert.ok(distilled.includes(articleUrl) && distilled.includes(labels['browser.distillRequest'].slice(0, 12)), distilled)
  await waitFor(app, `document.querySelector('[data-focus-zone=chat]').innerText.includes('可以直接写进冲突')`)
  assert.ok((await draft()).includes(FIRST), 'distilling leaves the draft alone')
  note('1 selection: draft, manuscript and model request each carry the quote, its title and address')

  // 2. Save the page
  await restPointer()
  await click(button(labels['browser.savePage']), 'save page')
  const markdownFile = join(project, '资料', '长安城的坊市制度.md')
  await until('page file', () => existsSync(markdownFile))
  const toast = `[...document.querySelectorAll('[data-sonner-toast]')].find(item => item.innerText.includes('资料/长安城的坊市制度.md'))`
  await until('saved notice', () => host<Box | null>(boxOf(toast)))
  assert.deepEqual(readdirSync(join(project, '资料', 'assets')), ['长安城的坊市制度-1.png'])
  assert.deepEqual(new Uint8Array(readFileSync(join(project, '资料', 'assets', '长安城的坊市制度-1.png'))), map)
  const clip = readFileSync(markdownFile, 'utf8')
  assert.ok(clip.includes('![坊市示意图](assets/长安城的坊市制度-1.png)') && clip.includes(articleUrl), clip)
  assert.match(clip, /[^!]\[脚本图标\]\(http/)
  // The comment form is a small form of its own, not part of the article.
  assert.ok(!clip.includes('尚未发布') && !clip.includes('评论'), clip)
  await click(button(labels['common.open'], toast), 'open the saved page')
  await until('picture in the editor', () => host(`document.querySelector('[data-testid=text-document] .ProseMirror img')?.naturalWidth === 480`))
  await until('saved files in the tree', () => host(`(() => { const text = document.querySelector('[data-capability-panel=files] [data-focus-zone=sidebar]')?.innerText ?? ''; return text.includes('assets') && text.includes('长安城的坊市制度-1') })()`))
  await shoot('2-saved-page')
  note(`2 saved page: ${clip.length} characters, 1 picture on disk byte for byte, scripted SVG and comment form left out`)

  // 3. Annotate the page, scrolled, then a picture of the project
  const annotations = (): string[] => {
    const file = join(fixture, 'drafts.json')
    const attachments = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).drafts[session.id]?.attachments ?? [] : []
    return attachments.filter((item: { name: string }) => /^annotation-\d+\.png$/.test(item.name)).map((item: { content: { base64: string } }) => item.content.base64)
  }
  await tab('browser')
  await page(`(scrollTo(0, document.getElementById('marker').offsetTop - 160), new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))`)
  await click(button(labels['annotation.start'], css('[data-capability-panel=browser]')), 'annotate the page')
  await until('annotation layer', () => host<Box | null>(boxOf(css('[data-testid=region-annotator]'))))
  const marker = await inWindow(await page<Box>(boxOf(css('#marker'))))
  await drag(app.sid, { x: marker.x, y: marker.y }, { x: marker.x + marker.width, y: marker.y + marker.height })
  await fill(css('[data-testid=region-annotator] textarea'), '这四块配色太跳，换成同一色系。')
  await shoot('3-annotate-page')
  await press('Enter', 13, 4)
  const webNote = await until('page annotation attached', () => annotations()[0])
  const webPixels = await pixels(webNote)
  assert.ok(Math.abs(webPixels.width - 200 * SCALE) <= 1 && Math.abs(webPixels.height - 120 * SCALE) <= 1, `${webPixels.width}x${webPixels.height}`)
  assertQuadrants('page', webPixels)
  const scrolledTop = await page<number>(`Math.round(document.getElementById('marker').getBoundingClientRect().top + scrollY)`)
  const noted = await until('note in the draft', async () => { const text = await draft(); return text.includes('换成同一色系') && text })
  assert.match(noted, new RegExp(`y=${scrolledTop}、宽 200、高 120|y=${scrolledTop}，宽 200、高 120`))
  note(`3 page annotation: ${webPixels.width}x${webPixels.height} pixels for 200x120 CSS pixels at page y=${scrolledTop}, scrolled ${await page('scrollY')}; all four quadrants match`)

  // A page that moved under the layer is not captured, and Escape still leaves the layer.
  await click(button(labels['annotation.start'], css('[data-capability-panel=browser]')), 'annotate the page again')
  await until('annotation layer', () => host<Box | null>(boxOf(css('[data-testid=region-annotator]'))))
  await drag(app.sid, centre(await inWindow(await page<Box>(boxOf(css('#marker'))))))
  await fill(css('[data-testid=region-annotator] textarea'), '这条不该进对话。')
  await page('scrollBy(0, -120)')
  await press('Enter', 13, 4)
  await until('refused capture', () => host(`document.querySelector('[data-testid=region-annotator] [role=alert]')?.innerText === ${JSON.stringify(labels['annotation.moved'])}`))
  await press('Escape', 27)
  await until('layer closed', () => host(`document.querySelector('[data-testid=region-annotator]') === null`))
  assert.equal(annotations().length, 1)
  assert.ok(!(await draft()).includes('这条不该进对话'))
  note('3 moved page: the capture is refused, nothing reaches the draft, Escape closes the layer')

  await tab('files')
  await openFile('图', '封面')
  const files = css('[data-capability-panel=files]')
  const image = `[...${files}.querySelectorAll('img')].find(item => item.naturalWidth === 640)`
  await until('picture preview', () => host<Box | null>(boxOf(image)))
  await click(button(labels['annotation.start'], files), 'annotate the preview')
  await until('annotation layer', () => host<Box | null>(boxOf(css('[data-testid=region-annotator]'))))
  const picture = (await host<Box | null>(boxOf(image)))!
  const middle = centre(picture)
  await drag(app.sid, { x: middle.x - 50, y: middle.y - 40 }, { x: middle.x + 50, y: middle.y + 40 })
  await fill(css('[data-testid=region-annotator] textarea'), '封面中间留白，给书名让位。')
  await shoot('3-annotate-preview')
  await press('Enter', 13, 4)
  const previewNote = await until('preview annotation attached', () => annotations()[1])
  const previewPixels = await pixels(previewNote)
  // Windows are captured in whole CSS pixels, so the picture holds the region and at most one more.
  const extra = [previewPixels.width - 100 * SCALE, previewPixels.height - 80 * SCALE]
  assert.ok(extra.every(pixels => pixels >= 0 && pixels <= SCALE), `${previewPixels.width}x${previewPixels.height}`)
  assertQuadrants('preview', previewPixels)
  await until('preview note in the draft', async () => (await draft()).includes('给书名让位'))
  await shoot('3-notes-in-draft')
  note(`3 preview annotation: ${previewPixels.width}x${previewPixels.height} pixels for 100x80 CSS pixels; all four quadrants match`)

  // Both notes reach the model, pictures included
  const imagesSent = () => {
    const content = requests.at(-1)?.findLast(message => message.role === 'user')?.content
    return Array.isArray(content) && textOf({ role: 'user', content }).includes('给书名让位') ? content.filter(part => part.type === 'image_url').length : 0
  }
  await restPointer()
  await click(css('[data-focus-zone=chat] [role=textbox]'), 'composer')
  await press('Enter', 13)
  await until('notes sent', () => imagesSent() === 2)
  note('3 both notes reached the model with 2 pictures')

  // 4. A publish button stops the agent
  await tab('browser')
  await callOn(app, `async function(id) { await window.electronAPI.sendMessage(id, '帮我发布这条评论') }`, [session.id])
  const banner = `[...document.querySelectorAll('[data-capability-panel=browser] [role=status]')].find(item => item.innerText.includes(${JSON.stringify(labels['browser.awaitingUser'])}))`
  await until('waiting banner', () => host<Box | null>(boxOf(banner)), 40_000)
  const processing = () => callOn<boolean>(app, `async function(id) { return Boolean((await window.electronAPI.getSessionMessages(id))?.isProcessing) }`, [session.id])
  await until('paused turn', async () => !await processing())
  assert.equal(await page('window.posts'), 0, 'the agent must not publish')
  await page(`(document.getElementById('post').scrollIntoView({ block: 'center' }), new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))`)
  await scrollChatDown()
  await shoot('4-waiting-for-user')
  await drag(app.sid, centre(await inWindow(await page<Box>(boxOf(css('#post button'))))))
  await until('published by the user', async () => await page('window.posts') === 1)
  const before = requests.length
  await click(button(labels['browser.returnControl'], banner), 'return control')
  await until('turn continues', () => requests.length > before)
  await waitFor(app, `document.querySelector('[data-focus-zone=chat]').innerText.includes('我没有代为点击')`)
  assert.equal(await page('window.posts'), 1, 'published exactly once')
  await scrollChatDown()
  await shoot('4-returned')
  note('4 publish: agent click stopped with 0 posts, the user published once, the turn continued after control was returned')

  // The notice leaves the composer alone: attach, send and stop take real clicks while it shows
  await callOn(app, `async function(id) { await window.electronAPI.sendMessage(id, '帮我发布这条评论') }`, [session.id])
  await until('waiting banner again', () => host<Box | null>(boxOf(banner)), 40_000)
  await until('paused turn again', async () => !await processing())
  const composer = css('[data-focus-zone=chat]')
  await click(css('[data-tutorial=source-selector-button]'), 'add menu')
  await until('add menu open', () => host(`document.querySelector('[role=menu]') !== null`))
  // Radix moves focus into the menu and starts listening for Escape after it first appears.
  await until('menu focused', () => host(`document.activeElement?.getAttribute('role') === 'menu'`))
  await press('Escape', 27)
  await until('add menu closed', () => host(`document.querySelector('[role=menu]') === null`))
  await fill(css('[data-focus-zone=chat] [role=textbox]'), SIDE_QUESTION)
  await click(css('[data-tutorial=send-button]'), 'send button')
  await until('question sent', () => requests.some(messages => textOf(messages.findLast(message => message.role === 'user')).includes(SIDE_QUESTION)))
  await until('answer running', () => processing())
  assert.ok(await host(boxOf(banner)), 'the notice still shows')
  await scrollChatDown()
  await shoot('4-composer-stays-usable')
  await click(button(labels['chat.stopResponse'], composer), 'stop button')
  await until('stopped by the user', async () => !await processing())
  assert.equal(await page('window.posts'), 1, 'still published exactly once')
  note('4 composer: with the notice showing, clicks on add, send and stop all reached their buttons')

  // A narrow window: the project files open in a dialog, with a tab strip of normal height
  for (let step = 0; step < 10; step++) await callOn(app, 'async function() { await window.electronAPI.menuZoomIn() }', [])
  await until('compact layout', () => host(`innerWidth < 768 && ${boxOf(button('打开项目文件'))} !== null`))
  await click(button('打开项目文件'), 'project files')
  const dialog = css('[role=dialog]')
  const dialogImage = `[...(${dialog}?.querySelectorAll('img') ?? [])].find(item => item.naturalWidth === 640)`
  await until('picture in the dialog', () => host<Box | null>(boxOf(dialogImage)))
  const strip = (await host<Box | null>(boxOf(`${dialog}.querySelector('[data-panel-role=writing-file-tabs]')`)))!
  assert.equal(Math.round(strip.height), 38)
  await click(button(labels['annotation.start'], dialog), 'annotate in the dialog')
  await until('annotation layer', () => host<Box | null>(boxOf(css('[data-testid=region-annotator]'))))
  const inDialog = centre((await host<Box | null>(boxOf(dialogImage)))!)
  await drag(app.sid, { x: inDialog.x - 20, y: inDialog.y - 15 }, { x: inDialog.x + 20, y: inDialog.y + 15 })
  await fill(css('[data-testid=region-annotator] textarea'), '窄窗口里的批注。')
  await shoot('3-annotate-compact')
  await press('Enter', 13, 4)
  const compactPixels = await pixels(await until('compact annotation attached', () => annotations()[0]))
  assertQuadrants('compact', compactPixels)
  note(`3 compact dialog at window zoom ${(await host<number>('devicePixelRatio') / SCALE).toFixed(1)}: tab strip ${strip.height}px high, ${compactPixels.width}x${compactPixels.height} pixels for 40x30 CSS pixels; all four quadrants match`)
  note('clipboard: not read or written')
  writeFileSync(join(evidence, 'web-writing.log'), log.join('\n') + '\n')
}

try {
  await main()
} catch (error) {
  console.error(await host('document.body.innerText').catch(() => 'window gone'))
  await shoot('failure').catch(() => {})
  throw error
} finally {
  await app!?.close()
  server.stop(true)
  rmSync(fixture, { recursive: true, force: true })
}
