// input: Real SidebarBrowser and Electron <webview> against a loopback server
// output: Which load outcomes show the failure prompt, and recovery through retry
// pos: Regression coverage for #712; events and rejections come from Electron, not from fixtures

import { afterAll, beforeAll, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer behavior, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []

type Outcome = { alert: string | null; page: string }
type Scenario = 'brokenFrame' | 'stopBeforeResponse' | 'stopWhileReceiving' | 'replaced' | 'refused' | 'retried'

let dir: string
let outcomes: Record<Scenario, Outcome>

const entryCode = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import i18n from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import zhHans from '@craft-agent/shared/i18n/locales/zh-Hans.json'
import { TooltipProvider } from '@craft-agent/ui/tooltip'
import { SidebarBrowser } from '../SidebarBrowser'

const i18nInstance = i18n.createInstance()
void i18nInstance.use(initReactI18next).init({
  lng: 'zh-Hans',
  resources: { 'zh-Hans': { translation: zhHans } },
  interpolation: { escapeValue: false },
})

// Like the main process, webview.loadURL rejects over IPC with Electron's own load error.
window.sidebarBrowser = {
  command: async (_id, command) => {
    if (command.type === 'navigate') await document.querySelector('webview').loadURL(command.url)
  },
  subscribe: () => () => {},
}

window.__open = url => {
  const input = document.querySelector('form input')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, url)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  setTimeout(() => input.form.requestSubmit())
}

const unused = () => { throw new Error('No page action is used here') }
const actions = { quoteToChat: unused, quoteToDocument: unused, distill: unused, annotate: unused }

createRoot(document.getElementById('root')).render(
  <I18nextProvider i18n={i18nInstance}>
    <TooltipProvider><SidebarBrowser sessionId="session" visible actions={actions} /></TooltipProvider>
  </I18nextProvider>
)
`

const mainCode = (bundlePath: string, profile: string) => `
const { readFileSync } = require('node:fs')
const http = require('node:http')
const { app, BrowserWindow } = require('electron')
app.setPath('userData', ${JSON.stringify(profile)})

const listen = (server, port = 0) => new Promise(done => server.listen(port, '127.0.0.1', () => done(server.address().port)))
const sleep = ms => new Promise(done => setTimeout(done, ms))
async function until(label, check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await sleep(25)
  }
  throw new Error('Timed out waiting for ' + label)
}

app.whenReady().then(async () => {
  const site = http.createServer((_req, res) => res.end('<title>recovered</title><p>recovered</p>'))
  const offlinePort = await listen(site)
  await new Promise(done => site.close(done))
  const offline = 'http://127.0.0.1:' + offlinePort + '/'

  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(req.url)
    if (req.url === '/hang') return
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    if (req.url === '/host') return res.end('<div id="root"></div>')
    if (req.url === '/receiving') return res.write('<title>receiving</title><p>receiving</p>' + ' '.repeat(4096))
    if (req.url === '/broken-frame') return res.end('<p>main page</p><iframe src="' + offline + '"></iframe>')
    res.end('<title>next page</title><p>next page</p>')
  })
  const base = 'http://127.0.0.1:' + await listen(server)

  const win = new BrowserWindow({ show: false, webPreferences: { webviewTag: true } })
  const failures = []
  let guest
  win.webContents.on('did-attach-webview', (_event, contents) => {
    guest = contents
    guest.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => failures.push({ code, isMainFrame }))
  })
  await win.loadURL(base + '/host')
  const js = code => win.webContents.executeJavaScript(code)
  await js(readFileSync(${JSON.stringify(bundlePath)}, 'utf8') + ';0')
  await until('address bar', () => js('!!document.querySelector("fieldset:enabled input")'))

  const button = label => 'document.querySelector("button[aria-label=' + label + ']")'
  const open = path => js('__open(' + JSON.stringify(new URL(path, base).href) + ')')
  // Scripts sent to a page that is being replaced may never settle, so wait on the title instead.
  const titled = title => until(title, () => guest.getTitle() === title)
  const requested = path => until('request ' + path, () => requests.includes(path))
  const stop = async () => {
    await until('stop button', () => js('!!' + button('停止加载')))
    await js(button('停止加载') + '.click()')
  }
  const settled = async () => {
    await until('load to settle', () => js('!!' + button('重新加载')))
    // The rejected command reaches the renderer after did-stop-loading.
    await sleep(200)
    return { alert: await js('document.querySelector("[role=alert]")?.innerText ?? null'), page: await guest.mainFrame.executeJavaScript('document.body.innerText.trim()') }
  }
  const outcomes = {}

  await open('/broken-frame')
  await until('frame failure', () => failures.some(failure => !failure.isMainFrame))
  outcomes.brokenFrame = await settled()

  await open('/hang')
  await requested('/hang')
  await stop()
  outcomes.stopBeforeResponse = await settled()

  await open('/receiving')
  await titled('receiving')
  await stop()
  outcomes.stopWhileReceiving = await settled()

  requests.length = 0
  await open('/hang')
  await requested('/hang')
  await open('/next')
  await titled('next page')
  outcomes.replaced = await settled()

  await open(offline)
  await until('main page failure', () => failures.some(failure => failure.isMainFrame && failure.code !== -3))
  outcomes.refused = await settled()

  await listen(site, offlinePort)
  await js('document.querySelector("[role=alert] button")?.click()')
  await titled('recovered')
  outcomes.retried = await settled()

  console.log('RESULT:' + JSON.stringify(outcomes))
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
`

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sidebar-browser-load-'))
  const bundlePath = join(dir, 'bundle.js')
  const bundle = Bun.spawnSync([process.execPath, '-e', `
import { build } from 'esbuild'
await build({
  stdin: { contents: ${JSON.stringify(entryCode)}, resolveDir: ${JSON.stringify(import.meta.dir)}, loader: 'tsx' },
  bundle: true,
  outfile: ${JSON.stringify(bundlePath)},
  platform: 'browser',
  format: 'iife',
  tsconfig: ${JSON.stringify(resolve(import.meta.dir, '../../../../../tsconfig.json'))},
  loader: { '.png': 'empty', '.svg': 'empty', '.css': 'empty', '.ttf': 'empty', '.woff': 'empty', '.woff2': 'empty' },
  plugins: [{
    name: 'stub-url-assets',
    setup(build) {
      build.onResolve({ filter: /\\?url$/ }, () => ({ path: 'stub-url', namespace: 'stub' }))
      build.onLoad({ filter: /^stub-url$/, namespace: 'stub' }, () => ({ contents: "export default ''", loader: 'js' }))
    },
  }],
})
`], { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe', timeout: 15_000 })
  expect(bundle.exitCode, bundle.stderr.toString()).toBe(0)

  const script = join(dir, 'run.cjs')
  await writeFile(script, mainCode(bundlePath, join(dir, 'profile')))
  const binary = Bun.spawnSync([process.execPath, '-e', "process.stdout.write(require('electron'))"])
  expect(binary.exitCode, binary.stderr.toString()).toBe(0)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = Bun.spawn([binary.stdout.toString(), ...LINUX_CI_SANDBOX_ARGS, script], { env, stdout: 'pipe', stderr: 'pipe' })
  const timer = setTimeout(() => child.kill(), 40_000)
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ])
  clearTimeout(timer)
  expect(exit, stderr).toBe(0)
  expect(stdout, stderr).toContain('RESULT:')
  outcomes = JSON.parse(stdout.split('RESULT:')[1]!)
}, 60_000)

afterAll(() => rm(dir, { recursive: true, force: true }))

it('keeps the page without a failure prompt when only an embedded frame fails', () => {
  expect(outcomes.brokenFrame).toEqual({ alert: null, page: 'main page' })
})

it('does not report a load the user stopped, before or after the page starts arriving', () => {
  expect(outcomes.stopBeforeResponse).toEqual({ alert: null, page: 'main page' })
  expect(outcomes.stopWhileReceiving).toEqual({ alert: null, page: 'receiving' })
})

it('does not report a load replaced by a newer one', () => {
  expect(outcomes.replaced).toEqual({ alert: null, page: 'next page' })
})

it('reports a failed main page with its reason and clears the prompt after a successful retry', () => {
  expect(outcomes.refused.alert).toContain('网页加载失败')
  expect(outcomes.refused.alert).toContain('ERR_CONNECTION_REFUSED')
  expect(outcomes.refused.alert).toContain('重试')
  expect(outcomes.retried).toEqual({ alert: null, page: 'recovered' })
})
