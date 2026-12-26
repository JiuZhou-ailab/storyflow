// input: Real ChatDisplay and global-hit target hook with loaded transcripts longer than one page
// output: The active highlight and scroll position after each way of opening a hit
// pos: Guards locating the first match across mount order and session exit animations
import { beforeAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer boundaries, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []
// Offscreen rendering keeps Linux animations running without the visible window's
// layout scroll firing before ResizeObserver when the oldest turn is evicted.
const OFFSCREEN = process.platform === 'linux'

const entry = `
  import React from 'react'
  import {createRoot} from 'react-dom/client'
  import {ChatDisplay} from '../ChatDisplay'
  import {useSessionSearchTarget} from '@/hooks/useSessionSearchTarget'

  window.electronAPI = new Proxy({readPreferences: async () => ({content: '{}'})}, {
    get: (api, name) => api[name] ?? (async () => undefined),
  })
  // 80 turns; only the last 20 render by default.
  const session = (id, matches = [1, 20, 39], turnCount = 40) => ({
    id, workspaceId: 'w', workspaceName: 'W', isProcessing: false, lastMessageAt: 1,
    messages: Array.from({length: turnCount}, (_, i) => {
      const word = matches.includes(i) ? '苏白' : '路人'
      return [
        {id: id + '-u' + i, role: 'user', content: '第 ' + i + ' 问 ' + word, timestamp: i * 2},
        {id: id + '-a' + i, role: 'assistant', content: id + ' 第 ' + i + ' 答', timestamp: i * 2 + 1, turnId: id + '-t' + i},
      ]
    }).flat(),
  })
  const lateHistory = session('lateHistory', [1, 6], 8)
  const lateSearchResult = session('lateSearchResult', [33], 40)
  const lateSearchList = session('lateSearchList', [33], 40)
  const sessions = {
    a: session('a'), b: session('b'), c: session('c'), lazy: session('lazy'),
    lateHistory: {...lateHistory, messages: lateHistory.messages.slice(-2)},
    lateSearchResult: {...lateSearchResult, messages: lateSearchResult.messages.slice(-2)},
    lateSearchList: {...lateSearchList, messages: lateSearchList.messages.slice(-2)},
  }
  // Both transcripts put the first hit in the initial page, several screens above the bottom.
  sessions.recent = session('recent', [33, 34])
  sessions.peer = session('peer', [33])
  sessions.noMatch = session('noMatch', [])
  sessions.empty = {...session('empty'), messages: [], messageCount: 0}
  sessions.streaming = {...session('streaming'), isProcessing: true}
  const noop = () => {}

  // Mirrors ChatPage: one ChatDisplay instance, absent on non-chat pages.
  function Shell() {
    const [sessionsById, setSessions] = React.useState(sessions)
    const [id, setId] = React.useState(null)
    const [listQuery, setListQuery] = React.useState('')
    const [loaded, setLoaded] = React.useState(false)
    const {active, setTarget} = useSessionSearchTarget('w', id)
    window.finishLoading = () => setLoaded(true)
    const messagesLoading = id === 'lazy' && !loaded
    window.appendMessage = message => setSessions(prev => ({
      ...prev, [id]: {...prev[id], messages: [...prev[id].messages, message]},
    }))
    window.leave = () => setId(null)
    window.filterList = setListQuery
    window.focusSession = next => {
      setId(next)
      if (next === 'lateHistory') {
        setTimeout(() => setSessions(prev => ({...prev, lateHistory})), 50)
      }
      if (next === 'lateSearchResult') {
        setTimeout(() => setSessions(prev => ({...prev, lateSearchResult})), 50)
      }
      if (next === 'lateSearchList') {
        setTimeout(() => setSessions(prev => ({...prev, lateSearchList})), 50)
      }
    }
    React.useLayoutEffect(() => { window.committedSession = id }, [id])
    window.openHit = next => {
      setTarget({workspaceId: 'w', sessionId: next, query: '苏白'})
      setTimeout(() => window.focusSession(next), 10)
    }
    return id && <ChatDisplay messagesLoading={messagesLoading}
      session={messagesLoading ? {...sessionsById[id], messages: []} : sessionsById[id]} onSendMessage={noop} onOpenFile={noop} onOpenUrl={noop}
      currentModel="m" onModelChange={noop} workspaceId="w"
      locateSearchHit={active} searchQuery={active ? '苏白' : listQuery} isSearchModeActive={active || !!listQuery} />
  }
  createRoot(document.getElementById('root')).render(<Shell />)
`

// The composer, navigation, focus and theme are separate concerns with app-wide providers.
const buildScript = (outfile: string) => `
  import {build} from 'esbuild'
  await build({
    stdin: {contents: ${JSON.stringify(entry)}, resolveDir: ${JSON.stringify(import.meta.dir)}, loader: 'tsx'}, outfile: ${JSON.stringify(outfile)},
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'error',
    tsconfig: ${JSON.stringify(join(import.meta.dir, '../../../../../tsconfig.json'))},
    loader: {'.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl'},
    define: {'process.env.NODE_ENV': '"production"'},
    plugins: [{name: 'app-providers', setup(builder) {
      const stubs = {
        './input': 'export const ChatInputZone = () => null',
        '@/contexts/NavigationContext': 'export const useNavigationActions = () => ({navigate() {}})',
        '@/hooks/keyboard': 'export const useFocusZone = () => ({zoneRef: {current: null}, isFocused: false})',
        '@/hooks/useTheme': 'export const useTheme = () => ({isDark: false})',
      }
      builder.onResolve({filter: /^(\\.\\/input|@\\/contexts\\/NavigationContext|@\\/hooks\\/(keyboard|useTheme))$/},
        args => ({path: args.path, namespace: 'stub'}))
      builder.onResolve({filter: /\\?url$/}, args => ({path: args.path, namespace: 'stub'}))
      builder.onLoad({filter: /.*/, namespace: 'stub'}, args => ({contents: stubs[args.path] ?? 'export default ""'}))
    }}],
  })
`

const helpers = `
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const located = () => {
    const ranges = [...(CSS.highlights.get('search-active') ?? [])]
    if (ranges.length !== 1) return ranges.length + ' active ranges'
    const box = ranges[0].getBoundingClientRect()
    return {
      turn: ranges[0].startContainer.textContent,
      passive: CSS.highlights.get('search-passive')?.size,
      onScreen: box.height > 0 && box.top >= 0 && box.bottom <= innerHeight,
    }
  }
  // Long enough for the exit animation and for a delayed scroll to the bottom to undo the location.
  const settle = async () => { await wait(1200); return located() }
`

const checks = `async () => {
  ${helpers}
  const result = {}
  window.openHit('a'); result.fromOtherPage = await settle()
  // Simulate late layout growth in the transcript observed by ChatDisplay.
  const viewport = document.querySelector('[data-radix-scroll-area-viewport]')
  const extra = document.createElement('div')
  viewport.firstElementChild.append(extra)
  const beforeGrowth = viewport.scrollHeight
  extra.style.height = '300px'
  result.afterGrowth = await settle()
  result.grew = viewport.scrollHeight > beforeGrowth
  viewport.scrollTop = viewport.scrollHeight
  await wait(100)
  extra.style.height = '600px'
  await wait(1200)
  result.followingAgain = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 20
  extra.remove()
  window.openHit('b'); result.fromLoadedSession = await settle()
  window.openHit('a'); await wait(40)
  window.openHit('b'); result.returnedDuringExit = await settle()
  window.openHit('lazy'); await wait(300)
  window.finishLoading(); result.loadedLater = await settle()
  window.leave(); await wait(50)
  window.openHit('streaming'); await wait(800)
  document.querySelector('[data-radix-scroll-area-viewport]').firstElementChild.append(extra)
  result.whileStreaming = await settle()
  window.leave(); await wait(50)
  window.focusSession('c'); await wait(1200)
  // Adding a turn evicts the oldest rendered turn, which can trigger a scroll event.
  const chat = document.querySelector('[data-radix-scroll-area-viewport]')
  const atBottom = () => chat.scrollHeight - chat.clientHeight - chat.scrollTop < 20
  window.appendMessage({id: 'c-u40', role: 'user', content: '继续', timestamp: 80})
  await wait(1200)
  chat.scrollTop = chat.scrollHeight
  await wait(500)
  result.beforeReply = chat.scrollHeight > chat.clientHeight && atBottom()
  window.appendMessage({id: 'c-a40', role: 'assistant', turnId: 'c-t40', content: '新增整段回复'.repeat(100), timestamp: 81})
  await wait(1200)
  result.afterReply = chat.textContent.includes('新增整段回复') && atBottom()
  // Observe the same growth as ChatDisplay and locate the hit in this resize
  // cycle, before the pending 200 ms scroll can pull the reader back down.
  const content = chat.firstElementChild
  const height = content.offsetHeight
  await new Promise(resolve => {
    const observer = new ResizeObserver(() => {
      if (content.offsetHeight <= height) return
      observer.disconnect()
      window.openHit('c')
      resolve()
    })
    observer.observe(content)
    content.append(extra)
  })
  result.duringPendingScroll = await settle()
  extra.remove()
  window.filterList('苏白'); await wait(300)
  window.focusSession('a'); result.listFilter = await settle()
  window.filterList(''); await wait(100); result.cleared = CSS.highlights.size

  // Return to the cached transcript in the same task that finishes its exit,
  // before React commits the empty session that Motion had queued.
  const hasHistory = () => chat.textContent.includes('第 39 问')
  result.beforeSwitch = hasHistory()
  window.focusSession('empty')
  const deadline = performance.now() + 2000
  while (hasHistory()) {
    if (performance.now() >= deadline) throw new Error('Session switch did not start')
    const exit = chat.getAnimations({subtree: true}).find(animation =>
      animation.effect.getKeyframes().at(-1)?.opacity === '0')
    if (exit) {
      await new Promise(resolve => exit.addEventListener('finish', resolve, {once: true}))
      break
    }
    await new Promise(requestAnimationFrame)
  }
  window.focusSession('a')
  await wait(300)
  result.historyAfterReturn = hasHistory()
  return result
}`

const switchChecks = `async () => {
  ${helpers}
  const result = {}
  const focus = async id => {
    window.focusSession(id)
    const deadline = performance.now() + 2000
    while (window.committedSession !== id) {
      if (performance.now() >= deadline) throw new Error('Session did not switch to ' + id)
      await new Promise(requestAnimationFrame)
    }
  }

  await focus('a')
  const chat = document.querySelector('[data-radix-scroll-area-viewport]')
  await wait(100)
  chat.scrollTop = Math.max(0, chat.scrollHeight - chat.clientHeight - 600)
  chat.dispatchEvent(new Event('scroll'))
  await wait(1200)
  result.userScrolledUp = chat.scrollHeight - chat.clientHeight - chat.scrollTop < 20
  await focus('lateHistory')
  await wait(1200)
  result.lateHistoryAtBottom = chat.scrollHeight > chat.clientHeight && chat.scrollHeight - chat.clientHeight - chat.scrollTop < 20

  window.openHit('lateSearchResult')
  result.lateSearchResult = await settle()

  window.filterList('苏白')
  await focus('lateSearchList')
  result.lateSearchList = await settle()

  window.openHit('recent')
  result.openHit = await settle()
  window.filterList('苏白')
  await focus('peer')
  result.listFilter = await settle()
  // Switch back as soon as the intermediate transcript is committed.
  await focus('recent')
  await focus('peer')
  result.quickReturn = await settle()

  await focus('noMatch')
  await wait(200)
  await focus('peer')
  result.returnedHitAfterNoMatch = await settle()

  await focus('empty')
  await settle()
  await focus('noMatch')
  await settle()
  result.noMatchAtBottom = chat.scrollHeight > chat.clientHeight && chat.scrollHeight - chat.clientHeight - chat.scrollTop < 20

  window.filterList('')
  await focus('streaming')
  const count = text => chat.textContent.split(text).length - 1
  const counts = () => ({
    streaming: count('streaming 第 39 答'),
    history: count('a 第 39 答'),
    welcome: count('chatOpening.general.title'),
  })
  result.running = counts()
  result.atBottom = chat.scrollHeight > chat.clientHeight && chat.scrollHeight - chat.clientHeight - chat.scrollTop < 20
  await focus('a')
  result.history = counts()
  await focus('empty')
  result.empty = counts()
  await focus('streaming')
  result.returned = counts()
  return result
}`

async function runChecks(checks: string) {
  const dir = await mkdtemp(join(tmpdir(), 'chat-search-highlight-'))
  try {
    // A separate process avoids esbuild's shared Node subprocess pipes under Bun.
    const bundle = Bun.spawnSync([process.execPath, '-e', buildScript(join(dir, 'app.js'))], {
      cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe', timeout: 20_000,
    })
    expect(bundle.exitCode, bundle.stderr.toString()).toBe(0)
    await writeFile(join(dir, 'index.html'), `<!doctype html><meta charset="utf-8"><style>
      html, body, #root { height: 100%; margin: 0 }
      .flex { display: flex } .flex-col { flex-direction: column } .flex-1 { flex: 1 1 0% }
      .min-h-0 { min-height: 0 } .h-full { height: 100% } .relative { position: relative }
      .overflow-hidden { overflow: hidden } .overflow-y-auto { overflow-y: auto }
    </style><div id="root"></div><script src="app.js"></script>`)
    const script = join(dir, 'run.cjs')
    await writeFile(script, `const {app,BrowserWindow}=require('electron');
app.dock?.hide();
app.setPath('userData',${JSON.stringify(join(dir, 'profile'))});
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:800,height:600,webPreferences:{offscreen:${OFFSCREEN},sandbox:true,backgroundThrottling:false}});
 win.webContents.on('console-message',event=>console.log(event.message));
 await win.loadFile(${JSON.stringify(join(dir, 'index.html'))});
 console.log('RESULT:'+JSON.stringify(await win.webContents.executeJavaScript(${JSON.stringify(`(${checks})()`)})));
 app.quit();
}).catch(error=>{console.error(error);app.exit(1)});`)
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
    // Other suites mock electron globally; resolve its binary in a fresh Bun process.
    const binary = Bun.spawnSync([process.execPath, '-e', "process.stdout.write(require('electron'))"])
    expect(binary.exitCode, binary.stderr.toString()).toBe(0)
    const child = Bun.spawn([binary.stdout.toString(), ...LINUX_CI_SANDBOX_ARGS, script], { env, stdout: 'pipe', stderr: 'pipe' })
    const timer = setTimeout(() => child.kill(), 30_000)
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    clearTimeout(timer)
    expect(exit, stdout + stderr).toBe(0)
    return JSON.parse(stdout.split('RESULT:')[1]!.split('\n')[0]!)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

it('keeps the active transcript, first search match and new replies visible across session switches', async () => {
  const first = { turn: '第 1 问 苏白', passive: 3, onScreen: true }
  expect(await runChecks(checks)).toEqual({
    beforeSwitch: true, historyAfterReturn: true,
    beforeReply: true, afterReply: true, duringPendingScroll: first,
    fromOtherPage: first, afterGrowth: first, grew: true, followingAgain: true, whileStreaming: first,
    fromLoadedSession: first, returnedDuringExit: first, loadedLater: first, listFilter: first, cleared: 0,
  })
}, 60_000)

describe('switching loaded transcripts', () => {
  let result: Record<string, unknown>
  beforeAll(async () => { result = await runChecks(switchChecks) }, 60_000)

  const single = { turn: '第 33 问 苏白', passive: 1, onScreen: true }
  it('locates initial-page hits from a search result and a filtered list', () => {
    expect(result.openHit).toEqual({ ...single, passive: 2 })
    expect(result.listFilter).toEqual(single)
  })

  it('opens a long transcript at the bottom from an empty session when the list query has no hits', () => {
    expect(result.noMatchAtBottom).toBe(true)
  })

  it('does not pull a user scroll back to the bottom during session settling', () => {
    expect(result.userScrolledUp).toBe(false)
  })

  it('keeps the hit visible after 200 ms in a session without matches', () => {
    expect(result.returnedHitAfterNoMatch).toEqual(single)
  })

  it('returns to the bottom when the rest of history arrives during the scroll suppression window', () => {
    expect(result.lateHistoryAtBottom).toBe(true)
  })

  it('keeps a late search-result hit visible after history arrives', () => {
    expect(result.lateSearchResult).toMatchObject({ turn: '第 33 问 苏白', onScreen: true })
  })

  it('keeps a late list-search hit visible after history arrives', () => {
    expect(result.lateSearchList).toMatchObject({ turn: '第 33 问 苏白', onScreen: true })
  })

  it('keeps an already visible initial-page hit on screen after a rapid round trip', () => {
    expect(result.quickReturn).toEqual(single)
  })

  it('shows just one transcript when leaving and returning to a running session', () => {
    const running = { streaming: 1, history: 0, welcome: 0 }
    expect(result.atBottom).toBe(true)
    expect(result.running).toEqual(running)
    expect(result.history).toEqual({ streaming: 0, history: 1, welcome: 0 })
    expect(result.empty).toEqual({ streaming: 0, history: 0, welcome: 1 })
    expect(result.returned).toEqual(running)
  })
})
