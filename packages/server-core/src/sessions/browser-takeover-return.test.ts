// input: Fake agent whose interrupted command takes real time to stop, as Pi's does
// output: Regression coverage for returning browser control before that command has stopped (#709)
// pos: Guards the takeover -> return -> continue contract of SessionManager
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupI18n } from '@craft-agent/shared/i18n'
import { SessionManager, createManagedSession } from './SessionManager'

const SETTLE_MS = 150
const text = (key: string) => setupI18n().t(key)
const RESUME = text('browser.continueAfterTakeover')

let root: string
let manager: SessionManager
let internal: any
let managed: ReturnType<typeof createManagedSession>
let events: any[]
let chats: string[]
let pendingStates: boolean[]
let interrupts: number
let firstTurn: Promise<void>

const notices = () => events.filter(event => event.type === 'info').map(event => event.message)
const takeOver = () => internal.handleBrowserHumanTakeover(managed.id, true)
const giveBack = () => internal.handleBrowserHumanTakeover(managed.id, false)
const waiting = () => pendingStates.at(-1) === true
/** Like BrowserPaneManager: after control returns, a closed page is only reported while the return is pending. */
const closePage = async () => {
  if (waiting()) await internal.handleBrowserHumanTakeover(managed.id, false, { resume: false })
}
/** Long enough for the interrupted turn to stop and for a wrong continuation to show up. */
const settle = () => Bun.sleep(SETTLE_MS * 3)

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'browser-return-')))
  mkdirSync(join(root, '.craft-agent'))
  writeFileSync(join(root, '.craft-agent/config.json'), JSON.stringify({ id: 'directory', name: 'Test', slug: 'test', createdAt: 1, updatedAt: 1 }))
  manager = new SessionManager((_id, session) => session.workspace)
  internal = manager
  managed = createManagedSession({ id: 'return-test', name: 'Test' }, { id: 'ws', name: 'Test', slug: 'test', rootPath: root, directoryConfigId: 'directory', createdAt: 1 }, { messagesLoaded: true })
  internal.sessions.set(managed.id, managed)
  events = []
  chats = []
  pendingStates = []
  interrupts = 0
  internal.sendEvent = (event: any) => events.push(event)
  internal.browserPaneManager = {
    async clearVisualsForSession() { await Bun.sleep(5) },
    unbindAllForSession() {},
    markAgentControlStopping() {},
    setTakeoverReturnPending(_id: string, pending: boolean) { if (waiting() !== pending) pendingStates.push(pending) },
  }

  const started = Promise.withResolvers<void>()
  let native: ReturnType<typeof Promise.withResolvers<void>> | undefined
  let stopping = false
  const stop = () => {
    if (stopping || !native) return
    stopping = true
    // Pi settles first; the event stream and the Host cleanup only end after that.
    setTimeout(() => { const turn = native; native = undefined; stopping = false; turn?.resolve() }, SETTLE_MS)
  }
  const agent = {
    getModel: () => 'test-model',
    setAllSources() {},
    getSessionId: () => undefined,
    dispose() {},
    forceAbort: stop,
    interruptForHandoff() { interrupts += 1; stop() },
    waitForNativeTurn: () => native?.promise,
    async *chat(message: string) {
      chats.push(message)
      if (message === 'first') {
        native = Promise.withResolvers<void>()
        started.resolve()
        await native.promise
        await Bun.sleep(5)
      }
      yield { type: 'complete' }
    },
  }
  managed.agent = agent as never
  internal.getOrCreateAgentLocked = async () => agent
  firstTurn = manager.sendMessage(managed.id, 'first')
  await started.promise
})

afterEach(async () => {
  await firstTurn
  await manager.flushAllSessions()
  manager.cleanup()
  rmSync(root, { recursive: true, force: true })
})

it('continues exactly once when control returns before the command has stopped', async () => {
  await takeOver()
  await Bun.sleep(20)
  const returned = giveBack()
  expect(managed.isProcessing).toBe(true)
  expect(notices()).toEqual([text('browser.humanTakeoverActive'), text('browser.returnPending')])
  expect(pendingStates).toEqual([true])
  await returned
  await settle()

  expect(chats).toEqual(['first', RESUME])
  expect(interrupts).toBe(1)
  expect(pendingStates).toEqual([true, false])
  expect(notices()).toHaveLength(2)
  expect(internal.browserTakeoverTurns.has(managed.id)).toBe(false)
})

it('ignores a second return while the first one is waiting', async () => {
  await takeOver()
  await Promise.all([giveBack(), giveBack()])
  await settle()
  expect(chats).toEqual(['first', RESUME])
})

it('waits for the next return when the user takes over again', async () => {
  await takeOver()
  const returned = giveBack()
  await takeOver()
  await returned
  await settle()
  expect(managed.isProcessing).toBe(false)
  expect(chats).toEqual(['first'])

  await giveBack()
  expect(chats).toEqual(['first', RESUME])
  expect(interrupts).toBe(1)
})

it('continues once after take over and return repeat before the command stops', async () => {
  await takeOver()
  const first = giveBack()
  await takeOver()
  await Promise.all([first, giveBack()])
  await settle()
  expect(chats).toEqual(['first', RESUME])
})

it('lets a new message replace the continuation', async () => {
  await takeOver()
  const returned = giveBack()
  await manager.sendMessage(managed.id, 'follow-up')
  expect(pendingStates).toEqual([true, false])
  await returned
  await settle()
  expect(chats).toEqual(['first', 'follow-up'])
  expect(notices()).not.toContain(text('browser.returnFailed'))
})

it('lets a message queued before the takeover replace the continuation', async () => {
  await manager.sendMessage(managed.id, 'queued earlier')
  await takeOver()
  await giveBack()
  await settle()
  expect(chats).toEqual(['first', 'queued earlier'])
  expect(notices()).not.toContain(text('browser.returnFailed'))
})

it('does not continue after Stop', async () => {
  await takeOver()
  const returned = giveBack()
  await manager.cancelProcessing(managed.id)
  expect(pendingStates).toEqual([true, false])
  await returned
  await settle()
  expect(chats).toEqual(['first'])
  expect(managed.isProcessing).toBe(false)
  expect(notices()).not.toContain(text('browser.returnFailed'))
})

it('does not continue a turn that was stopped before the takeover', async () => {
  await manager.cancelProcessing(managed.id)
  await takeOver()
  await giveBack()
  await settle()
  expect(chats).toEqual(['first'])
  expect(notices()).toEqual([text('browser.humanTakeoverActive')])
})

it('does not continue after the webpage closes, and says so', async () => {
  await takeOver()
  const returned = giveBack()
  await closePage()
  await returned
  await settle()
  expect(chats).toEqual(['first'])
  expect(notices().at(-1)).toBe(text('browser.returnPageClosed'))
  expect(internal.browserTakeoverTurns.has(managed.id)).toBe(false)
})

it('says so when the continuation cannot start', async () => {
  await takeOver()
  const sendMessage = manager.sendMessage.bind(manager)
  internal.sendMessage = async () => { throw new Error('project directory is unavailable') }
  await giveBack()
  internal.sendMessage = sendMessage
  expect(chats).toEqual(['first'])
  expect(events.at(-1)).toMatchObject({ type: 'info', level: 'warning', message: text('browser.returnFailed') })
  expect(internal.browserTakeoverTurns.has(managed.id)).toBe(false)
})

for (const stopped of [true, false]) {
  for (const [label, act] of [
    ['takes over again', takeOver],
    ['presses Stop', () => manager.cancelProcessing(managed.id)],
    ['closes the webpage', closePage],
  ] as const) {
    it(`does not continue when the user ${label} before the continuation is admitted (returned ${stopped ? 'after' : 'before'} the stop)`, async () => {
      // Another writer holds send admission once the interrupted turn has stopped.
      const held = Promise.withResolvers<() => void>()
      const hold = () => held.resolve(internal.agentLease.acquireSendAdmission(managed.id))
      if (!stopped) internal.browserPaneManager.unbindAllForSession = () => {
        internal.browserPaneManager.unbindAllForSession = () => {}
        hold()
      }
      await takeOver()
      if (stopped) { await firstTurn; hold() }
      const returned = giveBack()
      const release = await held.promise
      await Bun.sleep(20)
      expect(managed.isProcessing).toBe(false)
      expect(waiting()).toBe(true)
      await act()
      release()
      await returned
      await settle()
      expect(chats).toEqual(['first'])
      expect(notices()).not.toContain(text('browser.returnFailed'))
    })
  }
}

it('stays silent when the Host shuts down while waiting', async () => {
  await takeOver()
  const returned = giveBack()
  await manager.shutdown()
  await returned
  expect(chats).toEqual(['first'])
  expect(notices()).not.toContain(text('browser.returnFailed'))
})
