// input: Executable copied or installed from the Storyflow installer
// output: BrowserView, native popup and attachment evidence through the installed preload
// pos: Offline desktop smoke shared by macOS and Windows installer acceptance
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { FREE_CONVERSATION_WORKSPACE_ID } from '@craft-agent/shared/protocol'
import { evaluate, type CdpClient } from '../perf/cdp'
import { launchApp, waitFor, type LaunchedApp } from '../perf/launch'

async function attachPage(cdp: CdpClient, url: string | RegExp): Promise<string> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const { targetInfos } = await cdp.send('Target.getTargets')
    const target = targetInfos.find((info: { url: string }) =>
      typeof url === 'string' ? info.url === url : url.test(info.url),
    )
    if (target) {
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })
      return sessionId
    }
    await Bun.sleep(100)
  }
  throw new Error(`No DevTools target for ${url}`)
}

const executablePath = process.argv[2]
if (!executablePath) throw new Error('Pass the executable installed from the DMG or EXE')

const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'storyflow-installed-desktop-')))
const attachmentName = 'installer-smoke.txt'
const attachmentText = 'Storyflow 安装包附件\n'
const attachmentPath = join(fixture, attachmentName)
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    const html = new URL(request.url).pathname === '/popup'
      ? '<title>Installer popup</title><h1>Popup loaded</h1>'
      : '<title>Installer browser pane</title><a href="/popup" target="_blank">Open popup</a>'
    return new Response(html, { headers: { 'Content-Type': 'text/html' } })
  },
})

let app: LaunchedApp | undefined
try {
  writeFileSync(join(fixture, 'config.json'), JSON.stringify({ workspaces: [] }))
  writeFileSync(attachmentPath, attachmentText)
  app = await launchApp(fixture, { executablePath: resolve(executablePath), packaged: true })
  await waitFor(app, `document.visibilityState === 'visible' && window.electronAPI?.getWorkspaces`)
  const { cdp } = app
  // Attach explicitly so opening the toolbar, pane and popup cannot replace the app session.
  await cdp.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true })
  const sid = await attachPage(cdp, /\/renderer\/index\.html(?:\?|$)/)
  assert.ok(Array.isArray(await evaluate(cdp, sid, 'window.electronAPI.getWorkspaces()')))
  const userAgent = await evaluate<string>(cdp, sid, 'navigator.userAgent')
  const electronVersion = userAgent.match(/\bElectron\/(\S+)/)?.[1]
  const manifest = await Bun.file(new URL('../../package.json', import.meta.url)).json()
  assert.equal(electronVersion, manifest.devDependencies.electron)
  console.log(`PASS: installed Electron ${electronVersion} launched and preload RPC returned workspaces`)

  // CDP assigns the real file, like a file picker. A synthetic File has no OS path.
  await evaluate(cdp, sid, `document.body.insertAdjacentHTML('beforeend', '<input type="file" id="installer-attachment" hidden>')`)
  const { root } = await cdp.send('DOM.getDocument', {}, sid)
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#installer-attachment' }, sid)
  await cdp.send('DOM.setFileInputFiles', { nodeId, files: [attachmentPath] }, sid)
  const stored = await evaluate<{ name: string; sourcePath: string; storedPath: string }>(cdp, sid, `(async () => {
    const api = window.electronAPI;
    const file = document.querySelector('#installer-attachment').files[0];
    const sourcePath = api.getFilePath(file);
    if (!sourcePath) throw new Error('Preload did not authorize the selected file');
    const attachment = await api.readUserAttachment(sourcePath);
    if (!attachment) throw new Error('Host could not read the selected attachment');
    const session = await api.createSession(${JSON.stringify(FREE_CONVERSATION_WORKSPACE_ID)});
    const { attachment: stored } = await api.storeAttachment(session.id, attachment);
    return { name: stored.name, sourcePath, storedPath: stored.storedPath };
  })()`)
  assert.equal(stored.name, attachmentName)
  assert.equal(realpathSync(stored.sourcePath), realpathSync(attachmentPath))
  assert.notEqual(realpathSync(stored.storedPath), realpathSync(attachmentPath))
  assert.equal(readFileSync(stored.storedPath, 'utf8'), attachmentText)
  console.log('PASS: preload authorized a native file and the Host stored its exact bytes')

  const paneUrl = new URL('/pane', server.url).href
  const popupUrl = new URL('/popup', server.url).href
  const paneId = await evaluate<string>(cdp, sid, 'window.electronAPI.browserPane.create({ show: true })')
  let browserStage = 'wait for the empty browser pane'
  try {
    const emptySession = await attachPage(cdp, /\/browser-empty-state\.html$/)
    await waitFor({ ...app, sid: emptySession }, `document.readyState === 'complete'`)
    browserStage = 'wait for the toolbar preload'
    const toolbarSession = await attachPage(cdp, /\/browser-toolbar\.html\?instanceId=/)
    await waitFor({ ...app, sid: toolbarSession }, `window.browserToolbar?.instanceId === ${JSON.stringify(paneId)}`)
    browserStage = 'navigate from the toolbar'
    await evaluate(cdp, toolbarSession, `window.browserToolbar.navigate(${JSON.stringify(paneUrl)})`)
    browserStage = 'read the loaded browser page'
    const paneSession = await attachPage(cdp, paneUrl)
    assert.equal(await evaluate(cdp, paneSession, 'document.title'), 'Installer browser pane')
    browserStage = 'open the popup'
    await evaluate(cdp, paneSession, `setTimeout(() => document.querySelector('a').click(), 0)`)
    const popupSession = await attachPage(cdp, popupUrl)
    await waitFor({ ...app, sid: popupSession }, `document.querySelector('h1')?.textContent === 'Popup loaded'`)
    console.log('PASS: the browser pane loaded a page and opened a native popup')
  } catch (error) {
    console.error(app.processLines.filter(line => line.includes('[browser-pane]')).slice(-12).map(line => line.slice(0, 300)).join('\n'))
    throw new Error(`Installed browser smoke failed while trying to ${browserStage}`, { cause: error })
  } finally {
    await evaluate(cdp, sid, `window.electronAPI.browserPane.destroy(${JSON.stringify(paneId)})`)
    await evaluate(cdp, sid, `setTimeout(() => window.electronAPI.menuQuit(), 100)`)
  }
} finally {
  await app?.close()
  server.stop(true)
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
