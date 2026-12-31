// input: Built Electron app, a temporary fixture, and a local page open in the right sidebar
// output: Pass/fail for dragging the sidebar separator across the page, releasing there, and using the page after (#721)
// pos: Real Electron flow; prerequisite `bun run electron:build`. Set EVIDENCE_DIR to keep screenshots.
//
// CDP `Input.dispatchMouseEvent` picks its target by position alone and ignores mouse capture, so it cannot
// tell a fixed build from a broken one. Chromium's own pointer sequences go through the same browser-side
// routing as the system mouse. One sequence must hold the whole drag: a new one starts with no button down.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { callOn, evalOn, launchApp, waitFor, type LaunchedApp } from './perf/launch.ts'

type Point = { x: number; y: number }
type Step = { name: 'pointerMove' | 'pointerDown'; x: number; y: number } | { name: 'pointerUp' } | { name: 'pause'; duration: number }

const root = resolve(import.meta.dir, '..')
const evidenceDir = process.env.EVIDENCE_DIR
const fixture = mkdtempSync(join(tmpdir(), 'storyflow-721-sidebar-resize-'))
const PANEL = `document.querySelector('[data-panel-role=document]')`
const SASH = `document.querySelector('[data-panel-role=document-resize-sash]')`
const VIEW = `document.querySelector('[data-capability-panel=browser] webview')`

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(`<!doctype html><title>fixture page</title>
  <body style="margin:0;height:4000px;background:linear-gradient(#cde,#fed)">
  <button style="position:fixed;left:40px;top:40px;width:120px;height:60px" onclick="clicks++">Click me</button>
  <script>
    var clicks = 0, seen = []
    for (const type of ['mousedown', 'mousemove', 'mouseup']) addEventListener(type, () => seen.push(type), true)
  </script>`, { headers: { 'content-type': 'text/html' } }) })

let launched: LaunchedApp | undefined
let app!: LaunchedApp
let guestSession = ''
const host = <T>(expression: string) => evalOn<T>(app, expression)
async function page<T>(expression: string): Promise<T> {
  const { result } = await app.cdp.send('Runtime.evaluate', { expression, returnByValue: true }, guestSession)
  return result.value as T
}
const width = () => host<number>(`Math.round(${PANEL}.getBoundingClientRect().width)`)
const centre = (selector: string) => host<Point>(`(() => { const box = ${selector}.getBoundingClientRect(); return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) } })()`)
const move = (x: number, y: number): Step[] => [{ name: 'pointerMove', x, y }, { name: 'pause', duration: 150 }]
const pointer = (steps: Step[]) => callOn<void>(app, `actions => new Promise(done => chrome.gpuBenchmarking.pointerActionSequence([{ source: 'mouse', actions }], done))`, [steps])

async function shot(name: string) {
  if (!evidenceDir) return
  mkdirSync(evidenceDir, { recursive: true })
  const image = await app.cdp.send('Page.captureScreenshot', { format: 'png' }, app.sid)
  writeFileSync(join(evidenceDir, `${name}.png`), Buffer.from(image.data, 'base64'))
}

/** Every width the sidebar was drawn at while the pointer ran, without repeats in a row. */
async function widthsDuring(steps: Step[]): Promise<number[]> {
  await page('seen.length = 0')
  await host(`(() => {
    window.__widths = []
    const sample = () => {
      if (!window.__widths) return
      const now = Math.round(${PANEL}.getBoundingClientRect().width)
      if (window.__widths.at(-1) !== now) window.__widths.push(now)
      requestAnimationFrame(sample)
    }
    sample()
  })()`)
  await pointer(steps)
  await Bun.sleep(200)
  return host<number[]>(`(() => { const widths = window.__widths; window.__widths = null; return widths })()`)
}

/** Press the separator, visit each offset, release at the last one, then move on with no button down. */
async function dragCase(offsets: number[], releaseY?: number) {
  const start = await width()
  const { x, y } = await centre(SASH)
  const last = x + offsets.at(-1)!
  const widths = await widthsDuring([
    ...move(x, y), { name: 'pointerDown', x, y },
    ...offsets.flatMap(offset => move(x + offset, y)),
    ...(releaseY === undefined ? [] : move(last, releaseY)),
    { name: 'pointerUp' }, { name: 'pause', duration: 150 },
    ...move(last + 60, y), ...move(last - 60, y),
  ])
  assert.deepEqual(widths, [start, ...offsets.map(offset => start - offset)], 'the sidebar follows every step and stops at the release')
  // The two moves after the release are the page's again, if they are over it. Nothing before them is.
  const seen = await page<string[]>('seen')
  assert.ok(seen.every(type => type === 'mousemove') && seen.length <= 2, `the page saw part of the drag: ${seen}`)
}

/** Leftover capture or a leftover cover would keep these from the page. */
async function pageStillWorks() {
  const view = await host<Point>(`(() => { const { x, y } = ${VIEW}.getBoundingClientRect(); return { x: Math.round(x), y: Math.round(y) } })()`)
  const at = { x: view.x + 100, y: view.y + 70 }
  const clicks = await page<number>('clicks')
  await pointer([...move(at.x, at.y), { name: 'pointerDown', ...at }, { name: 'pointerUp' }])
  await Bun.sleep(200)
  assert.equal(await page('clicks'), clicks + 1, 'one click reaches the page')
  await page('scrollTo(0, 0)')
  await callOn(app, `({ x, y }) => new Promise(done => chrome.gpuBenchmarking.smoothScrollBy(300, done, x, y, chrome.gpuBenchmarking.MOUSE_INPUT, 'down', 2000))`, [at])
  await Bun.sleep(200)
  assert.ok(await page<number>('scrollY') > 200, 'the wheel scrolls the page')
}

// Each case starts at the width the one before it ended at, so the offsets stay between the sidebar's limits.
const cases: Array<[string, () => Promise<void>]> = [
  ['right-and-left', () => dragCase([40, 120, 200, 80, -40, 60])],
  ['release-outside-window', async () => dragCase([40, 120], await host<number>('innerHeight') + 80)],
  ['release-over-page', () => dragCase([-40, 40, 120])],
]

const failures: string[] = []
try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: root, stdio: 'pipe' })
  launched = await launchApp(fixture, { switches: ['--enable-gpu-benchmarking', '--disable-backgrounding-occluded-windows'] })
  // The page in the sidebar attaches as one more page. Keep driving the window itself.
  app = { ...launched, sid: launched.sid }
  app.cdp.on('Target.attachedToTarget', target => {
    if (target.sessionId !== app.sid && ['page', 'webview'].includes(target.targetInfo?.type)) guestSession = target.sessionId
  })
  await waitFor(app, `window.electronAPI && document.querySelector('[data-tutorial="activity-profile"]')`)
  await host(`[...document.querySelectorAll('[role="dialog"] button')].find(item => /继续使用|Continue/.test(item.textContent))?.click()`)
  await waitFor(app, `document.querySelector('button[data-testid="expand-right-workspace"], [data-panel-role="document"]')`)
  await host(`document.querySelector('button[data-testid="expand-right-workspace"]')?.click()`)
  await waitFor(app, `document.querySelector('[data-capability="browser"]:not(:disabled)')`)
  await host(`document.querySelector('[data-capability="browser"]').click()`)
  await waitFor(app, `document.querySelector('[data-capability-panel=browser] fieldset:enabled input')`)
  await callOn(app, `url => {
    const input = document.querySelector('[data-capability-panel=browser] fieldset input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, url)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    setTimeout(() => input.form.requestSubmit())
  }`, [`http://127.0.0.1:${server.port}/`])
  await waitFor(app, `${VIEW}.getTitle() === 'fixture page' && !${VIEW}.isLoading()`)
  await waitFor(app, `${PANEL}.getAnimations().length === 0`)
  await Bun.sleep(1_000)

  for (const [name, run] of cases) {
    try {
      await run()
      await shot(name)
      await pageStillWorks()
      console.log(`PASS ${name}`)
    } catch (error) {
      failures.push(name)
      console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
      await shot(`${name}-failed`).catch(() => {})
    }
    // A click ends a drag that never saw its release, so one failure does not cause the next.
    const { x, y } = await centre(SASH)
    await pointer([...move(x, y), { name: 'pointerDown', x, y }, { name: 'pointerUp' }])
  }
} finally {
  await launched?.close()
  server.stop(true)
  rmSync(fixture, { recursive: true, force: true })
}
assert.deepEqual(failures, [], 'failed cases')
