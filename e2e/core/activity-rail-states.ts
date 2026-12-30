// input: Isolated Electron fixture with sessions and folders in every rail status
// output: Computed geometry and opacity checks for the brand line, group headers, row actions and status marks
// pos: Offline regression for the #728 rail rules at rest, on hover and on keyboard focus
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callOn, evalOn, launchApp, sleep, waitFor, type LaunchedApp } from '../perf/launch'

const FREE = '__storyflow_free__'
const fixture = mkdtempSync(join(tmpdir(), 'storyflow-rail-states-'))
// Holds the reply open so one conversation is really running.
const model = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch: () => new Promise<Response>(() => {}) })
let app: LaunchedApp | undefined

function writeSession(root: string, id: string, extra: Record<string, unknown> = {}) {
  const dir = join(root, '.craft-agent', 'sessions', id)
  mkdirSync(dir, { recursive: true })
  const at = Date.now() - 60_000
  const last = (extra.lastMessageRole as string) ?? 'assistant'
  writeFileSync(join(dir, 'session.jsonl'), [
    { id, workspaceRootPath: root, workingDirectory: root, name: `${id} 标题足够长，悬停时会被按钮盖住一部分`, createdAt: at, lastUsedAt: at, lastMessageAt: at,
      sessionStatus: 'todo', permissionMode: 'safe', model: 'fx', llmConnection: 'fx', connectionLocked: true, messageCount: 2,
      lastFinalMessageId: 'm2', ...(extra.hasUnread ? {} : { lastReadMessageId: 'm2' }), ...extra, lastMessageRole: last },
    { id: 'm1', type: 'user', content: '开始', timestamp: at },
    { id: 'm2', type: last, content: '收到', timestamp: at },
  ].map(line => JSON.stringify(line)).join('\n') + '\n')
}

type Row = { titleX: number; actions: { left: number; right: number; opacity: number }; status: { kind: string; left: number; right: number; opacity: number } | null }
const readRow = (selector: string) => callOn<Row>(app!, `(selector) => {
  const row = document.querySelector(selector), box = element => element.getBoundingClientRect()
  const actions = row.querySelector('[data-rail-actions]'), slot = row.querySelector('[data-rail-status]')
  const buttons = Array.from(actions.querySelectorAll('button'), box)
  const text = document.createRange(); text.selectNodeContents(row.querySelector('[data-rail-primary] .truncate'))
  return {
    titleX: text.getBoundingClientRect().left,
    actions: { left: buttons[0].left, right: buttons.at(-1).right, opacity: Number(getComputedStyle(actions).opacity) },
    status: slot && { kind: slot.dataset.railStatus, left: box(slot).left, right: box(slot).right, opacity: Number(getComputedStyle(slot).opacity) },
  }
}`, [selector])
const mouse = async (x: number, y: number) => {
  await app!.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, app!.sid)
  await sleep(250)
}
const rest = async () => {
  await evalOn(app!, `document.activeElement?.blur()`)
  await mouse(900, 400)
}
async function hover(selector: string) {
  const point = await callOn<{ x: number; y: number }>(app!, `(selector) => {
    const row = document.querySelector(selector); row.scrollIntoView({ block: 'nearest' })
    const r = row.getBoundingClientRect(); return { x: r.left + 60, y: r.top + r.height / 2 }
  }`, [selector])
  await mouse(point.x, point.y)
}
async function focusByKeyboard(selector: string) {
  // A key press first: Chromium only treats scripted focus as visible after keyboard input.
  for (const type of ['keyDown', 'keyUp']) await app!.cdp.send('Input.dispatchKeyEvent', { type, key: 'Shift', code: 'ShiftLeft' }, app!.sid)
  await callOn(app!, `(selector) => { document.querySelector(selector + ' [data-rail-primary]').focus({ focusVisible: true }) }`, [selector])
  await sleep(250)
}
/** Everything the two group headers must share, plus the distance to whatever precedes them. */
const headers = () => evalOn<Array<Record<string, unknown>>>(app!, `(() => {
  const rail = document.querySelector('[data-testid="activity-rail"]')
  return ['activity-new-free', null].map(testId => {
    const action = testId ? rail.querySelector('[data-testid="' + testId + '"]') : rail.querySelector('[data-tutorial="activity-project-hub"]')
    const row = action.closest('[data-rail-row]'), toggle = row.querySelector('button'), label = toggle.querySelector('span'), count = label.querySelector('span')
    const css = element => { const s = getComputedStyle(element); return [s.fontSize, s.fontWeight, s.color, s.lineHeight, s.marginLeft].join(' ') }
    const text = document.createRange(); text.selectNodeContents(label)
    const above = Array.from(rail.querySelectorAll('button, [data-rail-row]')).filter(e => e.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING && !e.contains(row) && !row.contains(e))
    const round = n => Math.round(n * 10) / 10
    return { label: css(label), count: css(count), x: round(text.getBoundingClientRect().left), height: round(row.getBoundingClientRect().height),
      gap: round(row.getBoundingClientRect().top - Math.max(...above.map(e => e.getBoundingClientRect().bottom))) }
  })
})()`)

try {
  const free = join(fixture, 'runtime', 'free')
  writeSession(free, 'idle')
  writeSession(free, 'unread', { hasUnread: true })
  writeSession(free, 'waiting', { lastMessageRole: 'plan' })
  writeSession(free, 'failed', { lastMessageRole: 'error' })
  writeSession(free, 'running')
  const workspaces = ['open', 'gone'].map((id, i) => {
    const rootPath = join(fixture, 'workspaces', id)
    if (id === 'open') {
      // The app starts here and opens the newest conversation, which marks it read. Keep that one
      // clearly newest: with equal timestamps a millisecond decided whether child-unread got opened.
      writeSession(rootPath, 'child-read', { lastMessageAt: Date.now() })
      writeSession(rootPath, 'child-unread', { hasUnread: true })
      writeFileSync(join(rootPath, '.craft-agent', 'config.json'), JSON.stringify({ id: `ws_${id}`, name: '项目名称也足够长会被按钮盖住', slug: id, defaults: { permissionMode: 'safe', workingDirectory: rootPath }, createdAt: 1, updatedAt: 1 }))
    }
    return { id, slug: id, name: '项目名称也足够长会被按钮盖住', rootPath, createdAt: 2 - i }
  })
  writeFileSync(join(fixture, 'config.json'), JSON.stringify({
    workspaces, activeWorkspaceId: 'open', activeSessionId: null, setupDeferred: true, defaultLlmConnection: 'fx',
    llmConnections: [{ slug: 'fx', name: 'Fixture', providerType: 'pi_compat', baseUrl: `http://127.0.0.1:${model.port}/v1`, authType: 'none', models: ['fx'], defaultModel: 'fx', customEndpoint: { api: 'openai-completions' }, createdAt: 1 }],
  }))
  app = await launchApp(fixture)
  await app.cdp.send('Page.bringToFront', {}, app.sid)
  await app.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, app.sid)
  await waitFor(app, `document.querySelector('[data-testid="activity-rail"]') && !document.querySelector('.z-splash')`)
  await evalOn(app, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b => /继续使用|Continue/.test(b.textContent))?.click()`)
  await evalOn(app, `window.electronAPI.switchWorkspace('${FREE}')`)
  await evalOn(app, `(() => { window.__beforeNavigation = true; const url = new URL(location.href); url.search = new URLSearchParams({ workspaceId: '${FREE}', ws: '${FREE}', route: 'allSessions/session/idle' }).toString(); location.href = url.href })()`)
  // The window only receives events of its own workspace, so it stays in the one that runs. The page
  // being left already shows the rail, hence the marker.
  await waitFor(app, `!window.__beforeNavigation && document.querySelector('[data-session-id="running"]') && !document.querySelector('.z-splash')`)
  await callOn(app, `async (id) => { void window.electronAPI.sendMessage(id, '继续') }`, ['running'])
  await waitFor(app, `document.querySelector('[data-session-id="running"] [data-rail-status="running"]')`)

  const folder = '[data-project-id="open"] [data-rail-row]'
  const setExpanded = async (expanded: boolean) => {
    await evalOn(app!, `document.querySelector('[data-project-id="open"] [data-project-action="toggle"][aria-expanded="${!expanded}"]')?.click()`)
    await waitFor(app!, `!!document.querySelector('[data-session-id="child-unread"]') === ${expanded}`)
    await rest()
  }

  // 0. The logo shares the nav icons' centre line, the wordmark their label edge, and the two keep apart.
  const brand = await evalOn<{ centre: number[]; text: number[]; gap: number }>(app, `(() => {
    const rail = document.querySelector('[data-testid="activity-rail"]'), box = element => element.getBoundingClientRect()
    const logo = box(rail.querySelector('img')), newTask = rail.querySelector('button > svg').parentElement
    const icon = box(newTask.querySelector('svg')), left = node => { const r = document.createRange(); r.selectNodeContents(node); return r.getBoundingClientRect().left }
    const word = left(rail.querySelector('img').nextElementSibling)
    return { centre: [logo.left + logo.width / 2, icon.left + icon.width / 2], text: [word, left(newTask.querySelector('span'))], gap: word - logo.right }
  })()`)
  assert.equal(brand.centre[0], brand.centre[1], 'The logo must be centred on the nav icons')
  assert.equal(brand.text[0], brand.text[1], 'The wordmark must start where nav labels do')
  assert.ok(brand.gap >= 6, `The logo crowds the wordmark: ${brand.gap}px apart`)
  console.log('PASS: logo and wordmark line up with the navigation and keep their distance')

  // 1. Both group headers look the same and sit at the same distance, also below a collapsed group.
  await setExpanded(true)
  for (const collapsed of [false, true]) {
    if (collapsed) await evalOn(app, `document.querySelector('[data-testid="activity-new-free"]').closest('[data-rail-row]').querySelector('button').click()`)
    await rest()
    const [freeHeader, projectHeader] = await headers()
    assert.deepEqual(freeHeader, projectHeader, `Group headers must match with the free group ${collapsed ? 'collapsed' : 'expanded'}`)
  }
  await evalOn(app, `document.querySelector('[data-testid="activity-new-free"]').closest('[data-rail-row]').querySelector('button').click()`)
  await waitFor(app, `document.querySelector('[data-session-id="idle"]')`)
  console.log('PASS: group headers share style, indent and spacing')

  // 3. A folder reports unread conversations only while collapsed.
  assert.equal((await readRow(folder)).status, null, 'An expanded folder must not repeat the unread dot')
  assert.equal((await readRow('[data-session-id="child-unread"]')).status?.kind, 'unread')
  await setExpanded(false)
  assert.equal((await readRow(folder)).status?.kind, 'unread', 'A collapsed folder must sum up unread conversations')
  console.log('PASS: unread moves between the folder and its conversations')

  // 2. Actions always end in the same place; unread gives way, every other status stays readable.
  const edge = (await readRow('[data-session-id="idle"]')).actions.right
  for (const [selector, kind] of [
    ['[data-session-id="idle"]', null],
    ['[data-session-id="unread"]', 'unread'],
    ['[data-session-id="running"]', 'running'],
    ['[data-session-id="waiting"]', 'waiting-input'],
    ['[data-session-id="failed"]', 'error'],
    [folder, 'unread'],
    ['[data-project-id="gone"] [data-rail-row]', 'unavailable'],
  ] as const) {
    await rest()
    const before = await readRow(selector)
    assert.equal(before.status?.kind ?? null, kind)
    assert.equal(before.actions.opacity, 0, `${selector} actions must be hidden at rest`)
    if (before.status) assert.equal(before.status.opacity, 1, `${selector} status must show at rest`)
    for (const [how, reveal] of [['hover', hover], ['keyboard focus', focusByKeyboard]] as const) {
      await rest()
      await reveal(selector)
      const shown = await readRow(selector), name = `${selector} on ${how}`
      assert.equal(shown.actions.opacity, 1, `${name}: actions must show`)
      assert.ok(Math.abs(shown.actions.right - edge) < 0.1, `${name}: actions must stay at the right edge`)
      assert.equal(shown.titleX, before.titleX, `${name}: the title must not move`)
      if (kind === 'unread') assert.equal(shown.status!.opacity, 0, `${name}: the unread dot must give way`)
      else if (kind) {
        assert.equal(shown.status!.opacity, 1, `${name}: the status must stay visible`)
        assert.ok(shown.status!.right <= shown.actions.left + 0.1, `${name}: the status must not cover the actions`)
      }
    }
  }
  console.log('PASS: actions, unread dots and other statuses on hover and keyboard focus')
} finally {
  await app?.close()
  model.stop(true)
  rmSync(fixture, { recursive: true, force: true })
}
process.exit(0)
