// input: Built Electron app, a temporary fixture, and loopback pages served over plain HTTP only
// output: Pass/fail for the address bar, toolbar button names and sign-in placeholder (#722), and for the
//         blank page and window menu in every language (#746)
// pos: Real Electron flow; prerequisite `bun run electron:build`. Set EVIDENCE_DIR to keep screenshots.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { LOCALE_REGISTRY } from '../packages/shared/src/i18n/registry.ts'
import { evaluate } from './perf/cdp.ts'
import { launchApp, evalOn, callOn, waitFor, type LaunchedApp } from './perf/launch.ts'

const root = resolve(import.meta.dir, '..')
const evidenceDir = process.env.EVIDENCE_DIR
const fixture = mkdtempSync(join(tmpdir(), 'storyflow-722-browser-window-'))
const windowId = 'issue-722'
const languages = Object.entries(LOCALE_REGISTRY).map(([code, { messages }]) => [code, messages as Record<string, string>] as const)

const page = () => new Response('<!doctype html><meta charset="utf-8"><title>本机页面</title><style>body{margin:48px;background:#fff;color:#111;font:16px system-ui}</style><h1>本机页面</h1><p>只提供 http。</p>', { headers: { 'content-type': 'text/html' } })
const server4 = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: page })
const server6 = Bun.serve({ hostname: '::1', port: server4.port, fetch: page })
const port = server4.port

let app: LaunchedApp | undefined
let live!: LaunchedApp

async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let value: T | undefined
  while (Date.now() < deadline) {
    value = await read()
    if (accept(value)) return value
    await Bun.sleep(50)
  }
  throw new Error(`${label}; last value: ${JSON.stringify(value)}`)
}

async function shot(sid: string, name: string) {
  if (!evidenceDir) return
  mkdirSync(evidenceDir, { recursive: true })
  const image = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, sid)
  writeFileSync(join(evidenceDir, `${name}.png`), Buffer.from(image.data, 'base64'))
}

/** The toolbar and the web page of a browser window are separate targets. */
async function attach(urlPart: string): Promise<string> {
  const target = await until(
    async () => (await live.cdp.send('Target.getTargets')).targetInfos.find((info: { url: string }) => info.url.includes(urlPart)),
    Boolean, `${urlPart} opens`)
  return (await live.cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId
}

/** Button names as a screen reader gets them, in reading order. */
async function buttonNames(sid: string): Promise<string[]> {
  const { nodes } = await live.cdp.send('Accessibility.getFullAXTree', {}, sid)
  return nodes.filter((node: any) => node.role?.value === 'button').map((node: any) => node.name?.value ?? '').slice(0, 3)
}

/** Title, description and safety hint of the blank page. */
const blankText = (sid: string) => evaluate<string[]>(live.cdp, sid, `[...document.querySelectorAll('h3, p')].map(node => node.textContent.trim())`)
const expectedBlank = (messages: Record<string, string>) => [messages['browser.readyTitle'], messages['browser.readyDescription'], messages['browser.safetyHint']]

/** The menu button's name, then the entries of the open menu. */
const menuText = (sid: string) => evaluate<string[]>(live.cdp, sid, `[
  document.querySelector('[aria-haspopup="menu"]').getAttribute('aria-label'),
  ...[...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent.trim()),
]`)
const expectedMenu = (messages: Record<string, string>) => [messages['browser.windowOptions'], messages['browser.hideWindow'], messages['browser.closeWindowEntirely']]

const same = (expected: string[]) => (value: string[]) => JSON.stringify(value) === JSON.stringify(expected)

const currentUrl = () => callOn<string | undefined>(live, `async id =>
  (await window.electronAPI.browserPane.list()).find(item => item.id === id)?.url`, [windowId])

async function typeAddress(sid: string, address: string) {
  await evaluate(live.cdp, sid, `(() => { const input = document.querySelector('input'); input.focus(); input.select() })()`)
  await Bun.sleep(50)
  await live.cdp.send('Input.insertText', { text: address }, sid)
  for (const type of ['keyDown', 'keyUp']) {
    await live.cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) }, sid)
  }
}

const failures: string[] = []
async function check(name: string, run: () => Promise<void>) {
  try {
    await run()
    console.log(`PASS ${name}`)
  } catch (error) {
    failures.push(name)
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: root, stdio: 'pipe' })
  const workspaceId = JSON.parse(readFileSync(join(fixture, 'config.json'), 'utf8')).workspaces[0].id
  // Loopback sign-in settings only switch the form on. Nothing is submitted.
  Object.assign(process.env, {
    CRAFT_CLIENT_AUTH_BROKER_URL: `http://127.0.0.1:${port}`,
    CRAFT_CLIENT_NEON_AUTH_BASE_URL: `http://127.0.0.1:${port}/auth`,
    CRAFT_CLIENT_NEON_AUTH_USERNAME_EMAIL_DOMAIN: 'users.example.com',
  })
  app = await launchApp(fixture, { userDataDir: join(fixture, 'electron-profile') })
  // Every new window attaches as a page, so keep the main window's session.
  live = { ...app, cdp: app.cdp, sid: app.sid }
  await waitFor(live, `document.querySelector('[data-tutorial="activity-profile"]')`)

  // Same two steps as the language setting, then a restart of the page to prove the choice is kept.
  const setLanguage = (code: string) => callOn(live, `async code => {
    localStorage.setItem('i18nextLng', code)
    await window.electronAPI.changeLanguage(code)
  }`, [code])
  await setLanguage('zh-Hans')
  await live.cdp.send('Page.reload', {}, live.sid)
  await waitFor(live, `document.documentElement.lang === 'zh-Hans' && document.querySelector('[data-tutorial="activity-profile"]')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(button => /继续使用|Continue/.test(button.textContent))?.click()`)
  await callOn(live, `async id => { await window.electronAPI.switchWorkspace(id) }`, [workspaceId])

  await callOn(live, `async id => { await window.electronAPI.browserPane.create({ id, show: true }) }`, [windowId])
  const toolbar = await attach(`browser-toolbar.html?instanceId=${windowId}`)
  await until(() => evaluate<boolean>(live.cdp, toolbar, `Boolean(document.querySelector('input'))`), Boolean, 'the toolbar renders')

  const expected = (messages: Record<string, string>) => [messages['common.back'], messages['common.forward'], messages['common.reload']]
  await check('button names follow the saved language when the window opens', async () => {
    const zh = LOCALE_REGISTRY['zh-Hans'].messages as Record<string, string>
    await until(() => buttonNames(toolbar), names => names.join() === expected(zh).join(), 'zh-Hans names')
  })
  await shot(toolbar, 'toolbar-zh-Hans')
  for (const [code, messages] of languages) {
    await check(`button names switch to ${code} in the open window`, async () => {
      await setLanguage(code)
      const names = await until(() => buttonNames(toolbar), value => value.join() === expected(messages).join(), `${code} names`, 3_000)
      console.log(`     ${code}: ${names.join(' / ')}`)
    })
  }
  await setLanguage('zh-Hans')

  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    await check(`${host}:port opens over http`, async () => {
      await typeAddress(toolbar, `${host}:${port}/preview`)
      await until(currentUrl, url => url === `http://${host}:${port}/preview`, `${host} address`, 5_000)
      if (host !== '127.0.0.1') return
      const web = await attach(`${host}:${port}/preview`)
      await until(() => evaluate<string>(live.cdp, web, 'document.readyState'), state => state === 'complete', 'the page loads')
      // The toolbar fades to the page's colour, but a covered window draws no frames and never finishes.
      await until(() => evaluate<boolean>(live.cdp, toolbar, `Boolean(document.querySelector('[data-themed]'))`), Boolean, 'the toolbar takes the page colour')
      await evaluate(live.cdp, toolbar, 'document.getAnimations().forEach(animation => animation.finish())')
      await shot(toolbar, 'window-toolbar')
      await shot(web, 'window-page')
    })
  }
  await check('other hosts still default to https', async () => {
    // Read the address the page requests: this host never answers, so the page does not get there.
    const web = await attach(`[::1]:${port}/preview`)
    const requested: string[] = []
    live.cdp.on('Network.requestWillBeSent', (event, sid) => {
      if (sid === web && event.type === 'Document') requested.push(event.request.url)
    })
    await live.cdp.send('Network.enable', {}, web)
    await typeAddress(toolbar, 'storyflow.invalid/page')
    await until(async () => requested, urls => urls.length > 0, 'the page request', 5_000)
    assert.deepEqual(requested, ['https://storyflow.invalid/page'])
  })

  await check('sign-in placeholder is a generic example', async () => {
    await evalOn(live, `window.dispatchEvent(new CustomEvent('craft-agent-navigate', { detail: { route: 'settings/profile' } }))`)
    await waitFor(live, `document.querySelector('input[autocomplete="username"]')`)
    const placeholder = await evalOn<string>(live, `document.querySelector('input[autocomplete="username"]').placeholder`)
    await Bun.sleep(500)
    await shot(live.sid, 'sign-in')
    assert.equal(placeholder, 'username 或 email@example.com')
  })

  // Its own window: this one opens with the language already chosen and never leaves the blank page.
  await callOn(live, `async () => { await window.electronAPI.browserPane.create({ id: 'issue-746', show: true }) }`, [])
  const blank = await attach('browser-empty-state.html')
  const menuToolbar = await attach('browser-toolbar.html?instanceId=issue-746')
  await check('the blank page follows the saved language when the window opens', async () => {
    await until(() => blankText(blank), same(expectedBlank(LOCALE_REGISTRY['zh-Hans'].messages)), 'zh-Hans blank page', 3_000)
  })
  const button = await until(() => evaluate<{ x: number; y: number } | null>(live.cdp, menuToolbar, `(() => {
    const rect = document.querySelector('[aria-haspopup="menu"]')?.getBoundingClientRect()
    return rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null
  })()`), Boolean, 'the menu button renders')
  for (const type of ['mousePressed', 'mouseReleased']) {
    await live.cdp.send('Input.dispatchMouseEvent', { type, ...button, button: 'left', clickCount: 1 }, menuToolbar)
  }
  await until(() => menuText(menuToolbar), value => value.length === 3, 'the window menu opens')
  for (const [code, messages] of languages) {
    await setLanguage(code)
    await check(`the open blank page switches to ${code}`, async () => {
      await until(() => blankText(blank), same(expectedBlank(messages)), `${code} blank page`, 3_000)
    })
    await check(`the open window menu switches to ${code}`, async () => {
      await until(() => menuText(menuToolbar), same(expectedMenu(messages)), `${code} menu`, 3_000)
    })
    await shot(blank, `blank-${code}`)
    await shot(menuToolbar, `menu-${code}`)
  }
} finally {
  await app?.close()
  await Promise.all([server4.stop(true), server6.stop(true)])
  rmSync(fixture, { recursive: true, force: true })
}
assert.deepEqual(failures, [], 'failed cases')
