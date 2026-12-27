// input: A hidden Electron page with an empty #root and a scenario name
// output: What the composer showed and what the Host received while the real App ran the scenario
// pos: Page half of draft-delivery.test.ts; only the Host is scripted

import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { Provider } from 'jotai'
import LanguageDetector from 'i18next-browser-languagedetector'
import { initReactI18next } from 'react-i18next'
import { setupI18n } from '@craft-agent/shared/i18n'
import type { SessionRewindResult } from '@craft-agent/shared/protocol'
import { MultiDiffPreviewOverlay } from '@craft-agent/ui'
import App from '@/App'
import { buildEditPrompt, getEditConfig } from '@/components/ui/EditPopover'
import { Toaster } from '@/components/ui/sonner'
import { ThemeProvider } from '@/context/ThemeContext'
import { UpdateCheckerProvider } from '@/hooks/useUpdateChecker'
import * as storage from '@/lib/local-storage'
import { isMac } from '@/lib/platform'
import { navigate, routes } from '@/lib/navigate'
import type { ElectronAPI, Message, Session, SessionEvent } from '../../shared/types'
import { createDemoAdapter } from '../../../../webui/src/demo/adapter'
import { initialSession, workspace } from '../../../../webui/src/demo/fixture'

// --- Host ---------------------------------------------------------------------

interface SentMessage { sessionId: string; text: string; files: string[]; id: string; badges?: Message['badges'] }

const session = (id: string, messages: Message[] = []): Session => ({
  ...initialSession, id, name: id, messages: [
    { id: `${id}-welcome`, role: 'assistant', content: `welcome to ${id}`, timestamp: 1 },
    ...messages,
  ],
})
const pastMessage: Message = {
  id: 'past', role: 'user', content: 'old question', timestamp: 2,
  attachments: [{ id: 'a1', type: 'text', name: 'old.txt', mimeType: 'text/plain', size: 7, storedPath: '/stored/old.txt' }],
}

const otherWorkspace = { ...workspace, id: 'other', slug: 'other', name: 'other project' }
const sessions = new Map([
  { ...session('chat', [pastMessage]), isPinned: true },
  session('elsewhere'),
  { ...session('signed-out'), llmConnection: 'storyflow-managed' },
  { ...session('other-project'), isPinned: true, workspaceId: 'other', workspaceName: 'other project' },
].map(item => [item.id, item]))
const sent: SentMessage[] = []
const cleanupRequests: string[] = []
const saved = new Map<string, { text: string; attachments?: { name: string }[] }>()
const listeners = new Set<(event: SessionEvent) => void>()
const reconnectListeners = new Set<(stale: boolean) => void>()
let activeWorkspace = workspace.id
let pendingPlan: Awaited<ReturnType<ElectronAPI['getPendingPlanExecution']>> = null

const emit = (event: SessionEvent) => { for (const listener of listeners) listener(structuredClone(event)) }
/** Reports a message the way the Host does once it is stored. */
const confirm = ({ sessionId, id, text }: SentMessage) => emit({
  type: 'user_message', sessionId, status: 'accepted', optimisticMessageId: id,
  message: { id, role: 'user', content: text, timestamp: Date.now() },
})
const deferred = <T = void>() => Promise.withResolvers<T>()

const host = {
  /** Resolves when the Host acknowledges the send. */
  send: async (_message: SentMessage): ReturnType<ElectronAPI['sendMessage']> => {},
  store: async () => {},
  rewind: async (): Promise<SessionRewindResult> => { throw new Error('no rewind scripted') },
  lookup: async () => {},
}

const demo = createDemoAdapter(() => {}).api
const sessionsIn = (workspaceId: string) => structuredClone([...sessions.values()].filter(item => item.workspaceId === workspaceId))
const overrides: Partial<ElectronAPI> = {
  getWorkspaces: async () => [workspace, otherWorkspace],
  resolveRuntimeWorkspace: async id => [workspace, otherWorkspace].find(item => item.id === id) ?? null,
  getWindowWorkspace: async () => activeWorkspace,
  switchWorkspace: async id => { activeWorkspace = id },
  getSessions: async () => sessionsIn(activeWorkspace),
  listSessionsByWorkspace: async id => sessionsIn(id),
  listLlmConnectionsWithStatus: async () => {
    const [connection] = await demo.listLlmConnectionsWithStatus()
    return [{ ...connection!, models: [...connection!.models!, 'alternative'] }, { ...connection!, slug: 'storyflow-managed', isDefault: false }]
  },
  getSessionMessages: async id => {
    if (sent.length > 0) await host.lookup()
    return structuredClone(sessions.get(id) ?? null)
  },
  createSession: async (_workspaceId, options) => {
    const created = { ...initialSession, id: `created-${sessions.size}`, name: undefined, messages: [], hidden: options?.hidden }
    sessions.set(created.id, created)
    return structuredClone(created)
  },
  onReconnected: callback => { reconnectListeners.add(callback); return () => { reconnectListeners.delete(callback) } },
  onSessionEvent: callback => { listeners.add(callback); return () => { listeners.delete(callback) } },
  setDraft: async (id, draft) => { saved.set(id, structuredClone(draft)) },
  storeAttachment: async (_id, attachment) => {
    await host.store()
    const { name, type, mimeType, size } = attachment
    return { attachment: { id: name, name, type, mimeType, size, storedPath: `/stored/${name}` } }
  },
  readFileBinary: async path => new TextEncoder().encode(path.split('/').at(-1)),
  sendMessage: async (sessionId, text, attachments, _stored, options) => {
    const message = { sessionId, text, badges: options?.badges, files: (attachments ?? []).map(item => item.name), id: options!.optimisticMessageId! }
    sent.push(message)
    const result = await host.send(message)
    if (result && !result.accepted && options?.reportRejection) return result
    if (pendingPlan?.executionDispatched && text !== '/compact') pendingPlan = null
  },
  rewindSession: () => host.rewind(),
  sessionCommand: (async (_id: string, command: { type: string; planPath?: string; draftInputSnapshot?: string }) => {
    if (command.type === 'deleteIfEmpty') cleanupRequests.push(_id)
    if (command.type === 'setPendingPlanExecution') {
      pendingPlan = {
        planPath: command.planPath!, draftInputSnapshot: command.draftInputSnapshot,
        awaitingCompaction: true, executionDispatched: false,
      }
    }
    if (command.type === 'markPendingPlanExecutionDispatched') {
      if (!pendingPlan || pendingPlan.executionDispatched) throw new Error('already dispatched')
      pendingPlan.executionDispatched = true
    }
    if (command.type === 'releasePendingPlanExecution') pendingPlan!.executionDispatched = false
    if (command.type === 'clearPendingPlanExecution') pendingPlan = null
  }) as ElectronAPI['sessionCommand'],
  getPendingPlanExecution: async id => id === 'chat' ? structuredClone(pendingPlan) : null,
  getHomeDir: async () => '/home/me',
  getToolIconMappings: async () => [],
}
window.electronAPI = new Proxy(demo, {
  get: (target, name) => Reflect.get(overrides, name)
    ?? (/^on[A-Z]/.test(String(name)) ? () => () => {} : Reflect.get(target, name)),
})

// --- User ---------------------------------------------------------------------

// Bound by the Electron main process only for the IME scenarios.
declare function ime(phase: 'start' | 'commit' | 'replace'): void

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
// Longer than the 300 ms typing debounce and the 250 ms panel transition.
const settle = () => pause(450)
async function until<T>(what: string, find: () => T | null | undefined | false): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const found = find()
    if (found) return found
    await pause(25)
  }
  throw new Error(`Timed out waiting for ${what}. Page: ${document.body.innerText.slice(-600)}`)
}

const all = <T extends Element = HTMLElement>(selector: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll<T>(selector))
const textboxes = (scope?: ParentNode) => all('form [role="textbox"]', scope)
const popover = () => document.querySelector('[data-radix-popper-content-wrapper]')
const textbox = () => popover() ? textboxes(popover()!)[0]! : textboxes()[0]!

async function open(id: string) {
  navigate(routes.view.allSessions(id))
  await shown(id)
}
async function shown(id: string) {
  await until(`conversation ${id}`, () => document.body.innerText.includes(`welcome to ${id}`)
    && [...sessions.keys()].every(other => other === id || !document.body.innerText.includes(`welcome to ${other}`))
    && textboxes().length === 1)
}
/** Leaves the text inside the typing debounce, as a fast typist would. */
async function type(text: string) {
  textbox().focus()
  document.execCommand('selectAll')
  document.execCommand(text ? 'insertText' : 'delete', false, text)
  await pause(50)
}
// Chromium can place a collapsed caret just after the last text node or inside it.
const caretAtEnd = () => {
  const box = textbox()
  const selection = window.getSelection()
  if (document.activeElement !== box || !selection?.isCollapsed || !box.contains(selection.anchorNode)) return false
  const tail = selection.getRangeAt(0).cloneRange()
  tail.setEnd(box, box.childNodes.length)
  return tail.toString().replace(/\u200b/g, '') === ''
}
const pasteFile = (name: string) => {
  window.dispatchEvent(new CustomEvent('craft:paste-files', {
    detail: { sessionId: 'chat', files: [new File([name], name, { type: 'text/plain' })] },
  }))
}
const attach = async (name: string) => {
  pasteFile(name)
  await until(`attachment ${name}`, () => composer().files.includes(name))
}
const pressEnter = () => textbox().dispatchEvent(
  new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }))
const button = (label: string, scope?: ParentNode) => all('button', scope).find(item =>
  item.getAttribute('aria-label') === label || item.innerText.trim() === label)
const click = async (label: string) => (await until(`button ${label}`, () => button(label))).click()
const clickToast = async (label: string) => (await until(`toast button ${label}`, () =>
  all('[data-sonner-toast]').map(toast => button(label, toast)).find(Boolean))).click()
const composer = () => ({
  text: textbox().innerText.replace(/\u200b/g, '').trim(),
  files: all('button[aria-label^="Remove "]', textbox().closest('form')!)
    .map(item => item.getAttribute('aria-label')!.replace('Remove ', '')),
})
const toasts = () => all('[data-sonner-toast] [data-title]').map(item => item.innerText)
/** What a restart would bring back; saves are debounced by 500 ms. */
const savedDraft = async (id: string) => {
  await pause(600)
  const draft = saved.get(id)
  return { text: draft?.text ?? '', files: (draft?.attachments ?? []).map(item => item.name) }
}

/** Pinned conversations of every project are listed in the sidebar. */
async function openPinned(id: string) {
  const label = await until(`pinned ${id}`, () => all('span').find(item => item.textContent === id))
  label.click()
  await shown(id)
}

/**
 * The Host cuts the transcript and reports it before answering the request.
 * Conversations without a Pi record only get the old text in the answer.
 */
function rewindEventFirst(eventText: { draftText?: string } = { draftText: 'old question' }) {
  const answer = deferred()
  host.rewind = async () => {
    const kept = sessions.get('chat')!.messages.slice(0, 1)
    sessions.set('chat', { ...sessions.get('chat')!, messages: kept })
    emit({ type: 'messages_rewound', sessionId: 'chat', messages: kept, ...eventText })
    await answer.promise
    return { success: true, draftText: 'old question' }
  }
  return answer
}
const approvePlan = (event: string) => window.dispatchEvent(new CustomEvent(event, {
  detail: { sessionId: 'chat', planPath: '/plan.md', includeDraftInput: true },
}))

// --- Scenarios ------------------------------------------------------------------

async function reconnectAfterLostSend(outcome: 'stored' | 'edited' | 'missing' | 'unconfirmed' | 'away') {
  host.send = async () => { throw new Error('connection lost') }
  await type('hello')
  await attach('mine.txt')
  pressEnter()
  await until('send', () => sent.length)
  await settle()
  const { sessionId, id, text } = sent[0]!
  const chat = sessions.get(sessionId)!
  chat.messages.push({
    id: outcome === 'missing' ? 'another-id' : id,
    role: 'user', content: text, timestamp: Date.now(),
    isPending: outcome === 'unconfirmed' ? undefined : false,
  })
  if (outcome === 'edited') await type('new draft')
  chat.messageCount = chat.messages.length
  if (outcome === 'away') await openPinned('other-project')
  await Promise.all([...reconnectListeners].map(listener => listener(true)))
  await settle()
  if (outcome === 'away') {
    await openPinned('chat')
    await settle()
  }
  if (outcome === 'stored' || outcome === 'away') {
    pressEnter()
    await settle()
  }
  return { composer: composer(), saved: await savedDraft(sessionId), sent: sent.length }
}

async function compactPlan(note: string) {
  await type(note)
  const before = sent.length
  approvePlan('craft:approve-plan-with-compact')
  await until('compact', () => sent.length > before)
  await settle()
  pendingPlan!.awaitingCompaction = false
  for (let i = 0; i < 2; i++) {
    emit({ type: 'info', sessionId: 'chat', message: 'Compacted', statusType: 'compaction_complete' })
  }
  await settle()
  emit({ type: 'complete', sessionId: 'chat' })
  await settle()
}

async function failedExecution(rejected: boolean) {
  host.send = async ({ text }) => {
    if (text === '/compact') return
    if (rejected) return { accepted: false, error: 'disk full' }
    throw new Error('connection lost')
  }
  await compactPlan('shorter please')
  const failed = { dispatched: pendingPlan?.executionDispatched, note: pendingPlan?.draftInputSnapshot, text: composer().text }
  host.send = async () => {}
  await open('elsewhere')
  await open('chat')
  await settle()
  return { failed, attempts: sent.filter(item => item.text.includes('shorter please')).length, text: composer().text }
}

async function retryFirstMessage(fromPopover = false) {
  const edit = fromPopover
    ? buildEditPrompt(getEditConfig('add-source', workspace.rootPath).context, 'hello', 'New source')
    : undefined
  // A refused first send must be retryable even if a Host lookup cannot finish.
  const lookup = deferred()
  host.lookup = () => lookup.promise
  host.send = async () => ({ accepted: false, error: 'disk full' })
  navigate(routes.action.newSession({
    input: edit?.prompt ?? 'hello', send: true, badges: JSON.stringify(edit?.badges),
  }), {
    attachments: [{ name: 'mine.txt', path: 'mine.txt', type: 'text', mimeType: 'text/plain', size: 4, text: 'mine' }],
  })
  const { sessionId } = await until('first send', () => sent[0])
  const hasError = () => document.body.innerText.includes('disk full')
  await until('refusal and restored composer', () => hasError() && textboxes().length === 1
    && composer().text && composer().files.length)
  lookup.resolve()
  const failed = composer()
  const reason = hasError()
  const savedMessage = await until('saved first draft', () => saved.get(sessionId))
  const draft = { text: savedMessage.text, files: savedMessage.attachments?.map(item => item.name) }
  host.send = async () => {}
  pressEnter()
  await until('retry accepted', () => sent.length >= 2 && !composer().text && !composer().files.length)
  const result = {
    cleanup: cleanupRequests.includes(sessionId), reason, failed, draft,
    attempts: sent.map(({ text, files }) => ({ text, files })), after: composer(),
  }
  if (!edit) return result
  await until('retry bubble', () => document.body.innerText.includes('hello'))
  return {
    ...result,
    attempts: sent.map(({ text, files, badges }) => ({
      samePrompt: text === edit.prompt, files, sameBadges: JSON.stringify(badges) === JSON.stringify(edit.badges),
    })),
    leaked: document.body.innerText.includes('<edit_request>'),
    badge: document.body.innerText.includes('New source'),
  }
}

async function editDuringSend(outcome: 'accepted' | 'rejected' | 'unknown') {
  const answer = deferred()
  host.send = async () => {
    await answer.promise
    if (outcome === 'rejected') return { accepted: false, error: 'disk full' }
    if (outcome === 'unknown') throw new Error('connection lost')
  }
  await type('hello')
  await attach('sent.txt')
  textbox().focus()
  pressEnter()
  await pause(10)
  document.execCommand('insertText', false, 'wx')
  document.execCommand('delete')
  document.execCommand('insertText', false, 'o')
  await attach('new.txt')
  await until('first send', () => sent.length)
  const pending = saved.get('chat')
  const before = { text: pending?.text, files: pending?.attachments?.map(file => file.name) }
  answer.resolve()
  if (outcome !== 'accepted') {
    const error = outcome === 'rejected' ? 'disk full' : 'connection lost'
    await until('failed send', () => document.body.innerText.includes(error))
    return { before, composer: composer(), saved: await savedDraft('chat') }
  }
  await settle()
  const after = composer()
  const caret = caretAtEnd()
  const savedAfter = await savedDraft('chat')
  host.send = async () => {}
  pressEnter()
  await until('second send', () => sent.length === 2)
  return { before, after, caret, saved: savedAfter, sent: sent.map(({ text, files }) => ({ text, files })) }
}

const continuousText = 'abcdefghijklmnopqrstuvwxyz0123456789!'

async function typeAcrossConfirmation(addition: string, confirmAt: number) {
  const answer = deferred()
  host.send = () => answer.promise
  await type('hello')
  pressEnter()
  const first = await until('first send', () => sent[0])
  for (let i = 0; i < addition.length; i++) {
    // Deliver the Host event and the next native edit back to back, before
    // React gets another turn. Each insert fires Chromium's input event.
    if (i === confirmAt) confirm(first)
    document.execCommand('insertText', false, addition[i]!)
    await pause(0)
  }
  answer.resolve()
  await settle()
  const after = composer()
  const draft = await savedDraft('chat')
  pressEnter()
  const next = await until('next send', () => sent[1])
  return { composer: after, saved: draft, next: next.text }
}

async function typeAfterMenu(menu: 'permission' | 'mention') {
  const answer = deferred()
  host.send = () => answer.promise
  if (menu === 'permission') {
    textbox().focus()
    const trigger = document.querySelector<HTMLButtonElement>('[data-tutorial="permission-mode-dropdown"]')!
    trigger.focus()
    trigger.click()
    const ask = await until('permission menu', () => document.querySelector<HTMLElement>('[data-tutorial="permission-mode-ask"]'))
    ask.click()
    await until('composer refocused', () => !popover() && document.activeElement === textbox())
    await type('first message')
  } else {
    // The test bundle omits CSS. Match the editor's whitespace-pre-wrap so
    // Chromium keeps the trailing space inserted with the file badge.
    textbox().style.whiteSpace = 'pre-wrap'
    await type('@人物')
    const item = await until('file mention', () =>
      all('[data-inline-menu] [data-selected]').find(el => el.textContent?.includes('人物')))
    item.click()
    await until('file badge', () => textbox().querySelector('[data-mention]'))
    await settle()
  }
  pressEnter()
  await until('send', () => sent.length)
  document.execCommand('insertText', false, 'second message')
  answer.resolve()
  await settle()
  document.execCommand('insertText', false, '!')
  await settle()
  return { composer: composer(), saved: await savedDraft('chat') }
}

async function overlappingSends(first: 'plan' | 'composer') {
  const plan = deferred()
  const message = deferred()
  host.send = () => sent.length === 1 ? plan.promise : message.promise
  await type('shorter please')
  approvePlan('craft:approve-plan')
  await until('plan approval', () => sent.length)
  textbox().focus()
  window.getSelection()!.collapse(textbox(), textbox().childNodes.length)
  document.execCommand('insertText', false, ' and faster')
  await pause(50)
  pressEnter()
  await until('composer send', () => sent.length === 2)
  const [earlier, later] = first === 'plan' ? [plan, message] : [message, plan]
  earlier.resolve()
  await settle()
  later.resolve()
  await settle()
  const after = composer()
  const saved = await savedDraft('chat')
  pressEnter()
  await settle()
  return { after, saved, sent: sent.length, message: sent[1]!.text }
}

const scenarios: Record<string, () => Promise<unknown>> = {
  async 'cards: stop'() {
    const ack = deferred()
    let calls = 0
    overrides.cancelProcessing = async () => { if (++calls === 1) await ack.promise }
    await type('continue')
    pressEnter()
    const stop = await until('stop', () => button('Stop response') as HTMLButtonElement)
    stop.click()
    await pause(100)
    const busy = stop.disabled
    ack.reject(new Error('offline'))
    await settle()
    const alert = document.querySelector('form [role=alert]')
    alert?.querySelector('button')?.click()
    await settle()
    return { calls, busy, failure: alert?.textContent?.includes('Could not stop'), recovered: !document.querySelector('form [role=alert]') }
  },

  async 'cards: model'() {
    const ack = deferred()
    const calls: string[] = []
    overrides.setSessionModel = async (_, __, model) => {
      calls.push(model!)
      if (calls.length === 1) await ack.promise
    }
    const trigger = all<HTMLButtonElement>('form button').find(item => item.textContent?.includes('本地演示'))!
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    const group = await until('model group', () => all('[role=menuitem][aria-haspopup=menu]').find(el => el.textContent === 'alternative'))
    group.click()
    const item = await until('alternative', () => all('[role=menuitem]:not([data-disabled]):not([aria-haspopup])').find(el => el.textContent?.includes('alternative')))
    item.click()
    await settle()
    const busy = trigger.disabled
    ack.reject(new Error('offline'))
    await settle()
    const alert = document.querySelector('form [role=alert]')
    const previous = alert?.textContent?.includes('本地演示')
    alert?.querySelector('button')?.click()
    await settle()
    return { calls, busy, previous, changed: trigger.textContent?.includes('alternative') }
  },

  async 'cards: diff'() {
    // The harness omits Tailwind. Give the embedded viewport a real scroll box.
    const host = document.body.appendChild(document.createElement('div'))
    const style = host.appendChild(document.createElement('style'))
    host.id = 'diff-test'
    style.textContent = '#diff-test .overflow-y-auto { height: 360px; overflow-y: auto }'
    const mount = host.appendChild(document.createElement('div'))
    const changes = Array.from({ length: 4 }, (_, i) => ({
      id: String(i), filePath: '/fake/' + i + '.ts', toolType: 'Write' as const,
      original: '', modified: 'const fake = 1;\n'.repeat(400),
    }))
    createRoot(mount).render(<MultiDiffPreviewOverlay embedded isOpen changes={changes}
      focusedChangeId="2" onClose={() => {}} />)
    const viewport = await until('diff viewport', () => mount.querySelector('.overflow-y-auto'))
    const target = await until('long diffs', () => {
      const files = all('diffs-container', viewport)
      return files.length === 4 && files.every(file => file.getBoundingClientRect().height > 4000)
        && files[2]
    })
    await new Promise(resolve => requestAnimationFrame(resolve))
    const bounds = viewport.getBoundingClientRect()
    const top = target.getBoundingClientRect().top
    return top >= bounds.top && top < bounds.bottom
  },

  async 'cards: admin'() {
    const calls: string[] = []
    const ack = deferred<boolean>()
    overrides.respondToPermission = async (_, id) => {
      calls.push(id)
      return calls.length === 1 ? ack.promise : true
    }
    for (const requestId of ['old', 'live']) {
      emit({ type: 'permission_request', sessionId: 'chat', request: {
        sessionId: 'chat', requestId, type: 'admin_approval', toolName: 'Bash', description: requestId, command: 'ls',
      } })
    }
    const approve = () => button('Approve', document.querySelector('.input-container')!) as HTMLButtonElement
    const first = await until('approve', approve)
    const toggle = () => document.querySelector<HTMLElement>('.input-container [role=switch]')!
    toggle().click()
    await until('remember', () => toggle().getAttribute('aria-checked') === 'true')
    first.click()
    first.click()
    await pause(50)
    const busy = first.disabled
    ack.resolve(false)
    await settle()
    const reset = toggle()?.getAttribute('aria-checked') === 'false'
    approve()?.click()
    await settle()
    return { calls, busy, reset }
  },

  async 'cards: auth'() {
    const late = deferred<boolean>()
    let calls = 0
    overrides.respondToCredential = async () => {
      if (++calls === 1) throw new Error('fake offline')
      return late.promise
    }
    emit({ type: 'auth_request', sessionId: 'chat', request: {
      sessionId: 'chat', requestId: 'fake', sourceName: 'Demo', sourceSlug: 'demo', type: 'credential', mode: 'bearer',
    }, message: {
      id: 'auth', role: 'auth-request', content: 'Demo', timestamp: 3, authStatus: 'pending',
      authRequestId: 'fake', authRequestType: 'credential', authSourceName: 'Demo', authCredentialMode: 'bearer',
    } })
    const input = await until('auth', () => document.querySelector<HTMLInputElement>('#auth-value-fake'))
    input.focus()
    document.execCommand('insertText', false, 'FAKE_TEST_VALUE')
    await click('Save')
    await settle()
    const unknown = all('[data-sonner-toast]').some(item => item.innerText.includes('unknown'))
    const retry = !input.disabled && input.value === 'FAKE_TEST_VALUE'
    button('Save')?.click()
    emit({ type: 'auth_completed', sessionId: 'chat', requestId: 'fake', success: true })
    await settle()
    const before = new Set(all('[data-sonner-toast]'))
    late.reject(new Error('fake timeout'))
    await settle()
    return { calls, retry, unknown, lateNotice: all('[data-sonner-toast]').some(item => !before.has(item)) }
  },

  async 'cards: toc'() {
    for (let index = 1; index < 30; index++) {
      emit({ type: 'user_message', sessionId: 'chat', status: 'accepted', message: {
        id: 'prompt-' + index, role: 'user', content: 'Question ' + index, timestamp: 2 + index,
      } })
    }
    await settle()
    const ticks = all('[data-toc-item-index]')
    const entry = ticks.find(item => item.tabIndex === 0)!
    entry.focus()
    // A hidden BrowserWindow updates activeElement without sending native focus events.
    if (!document.hasFocus()) entry.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    await until('open prompt list', () => all('[data-toc-list-index]').length === 30)
    const stops = all('[data-toc-item-index], [data-toc-list-index]').filter(item => item.tabIndex === 0).length
    for (const key of ['Home', 'ArrowDown']) {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      await pause(50)
    }
    const selected = document.activeElement as HTMLButtonElement
    // Check focus at the commit that mounts the paginated target, before another frame.
    const preview = document.querySelector('[data-testid=prompt-toc-preview]')!
    const skipped = preview.getAttribute('tabindex') === '-1'
    flushSync(() => selected.click())
    const focused = document.activeElement
    await settle()
    return { count: ticks.length, stops, skipped, stable: focused === document.activeElement, closed: !document.querySelector('[data-testid=prompt-toc-preview]'),
      target: document.activeElement?.querySelector('.user-message-bubble')?.textContent }
  },

  async 'cards: permission'() {
    const calls: string[] = []
    const ack = deferred<boolean>()
    overrides.respondToPermission = async (_, id) => {
      calls.push(id)
      return calls.length === 1 ? ack.promise : true
    }
    for (const requestId of ['first', 'second']) {
      emit({ type: 'permission_request', sessionId: 'chat', request: {
        sessionId: 'chat', requestId, toolName: 'Bash', description: requestId, command: 'ls',
      } })
    }
    const allow = await until('permission', () => document.querySelector<HTMLButtonElement>('.input-container [data-tutorial="permission-allow-button"]'))
    allow.click()
    allow.click()
    await pause(50)
    const busy = allow.disabled
    ack.resolve(false)
    await settle()
    const next = document.querySelector<HTMLButtonElement>('.input-container [data-tutorial="permission-allow-button"]')
    const expired = all('[data-sonner-toast]').filter(item => item.innerText.includes('no longer')).length
    next?.click()
    await settle()
    return { calls, busy, expired, restored: !!textbox() }
  },

  async 'cards: credential'() {
    const calls: string[] = []
    const ack = deferred<boolean>()
    overrides.respondToCredential = async (_, id) => {
      calls.push(id)
      return ack.promise
    }
    for (const requestId of ['first', 'second']) {
      emit({ type: 'credential_request', sessionId: 'chat', request: {
        sessionId: 'chat', requestId, sourceName: requestId, sourceSlug: requestId, type: 'credential', mode: 'bearer',
      } })
    }
    const field = () => document.querySelector<HTMLInputElement>('.input-container input[name="credential"]')
    const input = await until('token input', field)
    const labels = input.labels?.length
    input.focus()
    document.execCommand('insertText', false, 'test')
    await pause(50)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    input.form!.requestSubmit()
    input.form!.requestSubmit()
    await pause(50)
    const busy = input.form!.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled
    ack.resolve(false)
    await settle()
    return { calls, busy, labels, next: field()?.value }
  },

  async 'cards: question'() {
    const calls: string[] = []
    const ack = deferred<boolean>()
    overrides.respondToUserQuestion = async (_, __, response) => {
      calls.push(response.cancelled ? 'cancel' : response.answers.Pick!)
      return calls.length === 1 ? ack.promise : true
    }
    emit({ type: 'user_question_request', sessionId: 'chat', request: {
      requestId: 'q', sessionId: 'chat', questions: [{ header: 'Q', question: 'Pick', multiSelect: true,
        options: ['A', 'B'].map(label => ({ label, description: label })) }],
    } })
    const card = await until('question', () => document.querySelector('.input-container fieldset'))
    const choice = card.querySelector<HTMLInputElement>('input[type=checkbox]')!
    const other = card.querySelector<HTMLInputElement>('input[placeholder]')!
    choice.click()
    await pause(50)
    choice.focus()
    other.focus()
    if (!document.hasFocus()) other.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    await pause(50)
    const kept = choice.checked
    other.click()
    await pause(50)
    const focused = choice.checked
    document.execCommand('insertText', false, 'custom answer')
    await pause(50)
    const cleared = !choice.checked
    other.select()
    document.execCommand('delete')
    await pause(50)
    const restored = choice.checked
    const submit = button('Submit', card.closest('.input-container')!) as HTMLButtonElement
    submit.click()
    await pause(50)
    const busy = submit.disabled
    ack.reject(new Error('offline'))
    await settle()
    const failure = document.querySelector('.input-container [role=alert]')?.textContent
    submit.click()
    await settle()
    return { kept, focused, cleared, restored, busy, failure: failure?.includes('offline'), calls }
  },

  async 'cards: manuscript'() {
    const text = '**Follow-ups** preface [#3] illustration → note and ending'
    await type(text)
    pressEnter()
    await until('send', () => sent.length)
    return sent[0]?.text
  },

  async 'cards: history'() {
    const attachment = document.querySelector('button[aria-label*="old.txt"]')
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('denied') } } })
    document.querySelector<HTMLButtonElement>('button[title="Copy"]')!.click()
    await settle()
    return { attachment: !!attachment, failure: all('[role=alert]').some(el => el.textContent?.includes('Failed to copy')) }
  },

  async 'draft: consecutive attachments while typing'() {
    // Resolve separate reads in the same turn, before React commits the first attachment.
    overrides.getFilePath = file => `/files/${file.name}`
    overrides.readUserAttachment = (async (path: string) => ({
      path, name: path.split('/').at(-1)!, type: 'text', mimeType: 'text/plain', text: 'x', size: 1,
    })) as ElectronAPI['readUserAttachment']
    await type('hello')
    pasteFile('first.txt')
    pasteFile('second.txt')
    pasteFile('third.txt')
    await until('last attachment', () => composer().files.includes('third.txt'))
    const draft = saved.get('chat')
    return { composer: composer(), saved: { text: draft?.text, files: draft?.attachments?.map(file => file.name) } }
  },

  async 'draft: switch project and back'() {
    await type('hello')
    await openPinned('other-project')
    const other = composer()
    const kept = await savedDraft('chat')
    await openPinned('chat')
    await settle()
    return { other, kept, composer: composer() }
  },

  async 'draft: rapid session return and type'() {
    const row = (id: string) => document.querySelector<HTMLButtonElement>(`[data-session-id="${id}"] > button`)!
    const editor = () => textboxes().find(box => !box.closest('[inert]'))!
    // execCommand can edit a stale selection even when focus is on a button.
    const typeHere = (text: string) => {
      if (document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable) {
        document.execCommand('insertText', false, text)
      }
    }
    row('elsewhere').click()
    await pause(120)
    const visited = row('elsewhere').getAttribute('aria-current') === 'page'
    editor().focus()
    typeHere('other')

    // A frame callback can run before or after React commits the transcript.
    // Check the request in the click itself and type at the first DOM commit.
    let requestedInClick = false
    const onFocusRequest = (event: Event) => {
      if ((event as CustomEvent).detail?.sessionId === 'chat') requestedInClick = true
    }
    let immediate = false
    const observer = new MutationObserver(() => {
      if (!document.body.innerText.includes('welcome to chat')) return
      observer.disconnect()
      immediate = document.activeElement === editor()
      typeHere('t')
    })
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    window.addEventListener('craft:focus-input', onFocusRequest)
    row('chat').click()
    window.removeEventListener('craft:focus-input', onFocusRequest)
    await until('back in chat', () => row('chat').getAttribute('aria-current') === 'page'
      && document.body.innerText.includes('welcome to chat'))

    // Move focus to the list so the shortcut must find the active composer.
    row('chat').focus()
    row('chat').dispatchEvent(new KeyboardEvent('keydown', {
      key: '3', code: 'Digit3', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true,
    }))
    const shortcut = document.activeElement === editor()
    typeHere('yped')
    await settle()
    return {
      visited, requestedInClick, immediate, shortcut, composer: composer(),
      chat: await savedDraft('chat'),
      elsewhere: await savedDraft('elsewhere'),
      focused: document.activeElement === textbox(),
    }
  },

  async 'edit: event before result'() {
    const answer = rewindEventFirst()
    await click('Edit and regenerate')
    await settle()
    answer.resolve()
    await until('restored text', () => composer().text)
    await settle()
    return { composer: composer(), saved: await savedDraft('chat') }
  },

  async 'edit: replace, then undo'() {
    await type('my draft')
    await attach('mine.txt')
    const answer = rewindEventFirst()
    await click('Edit and regenerate')
    await settle()
    answer.resolve()
    await until('replace prompt', () => toasts().includes('Replace current draft?'))
    await settle()
    const asked = composer()
    await clickToast('Replace draft')
    await settle()
    const replaced = composer()
    await clickToast('Undo')
    await settle()
    return { asked, replaced, undone: composer(), saved: await savedDraft('chat') }
  },

  async 'edit: keep the draft'() {
    await type('my draft')
    const answer = rewindEventFirst()
    await click('Edit and regenerate')
    answer.resolve()
    await clickToast('Keep draft')
    await settle()
    return { composer: composer(), saved: await savedDraft('chat') }
  },

  async 'edit: switch away and back'() {
    const answer = rewindEventFirst({})
    const rewind = host.rewind
    const requested = deferred()
    const left = deferred()
    host.rewind = async () => { requested.resolve(); await left.promise; return rewind() }
    await click('Edit and regenerate')
    await requested.promise
    await open('elsewhere')
    left.resolve()
    await settle()
    answer.resolve()
    await settle()
    const other = composer()
    await open('chat')
    await settle()
    return { other, composer: composer(), saved: await savedDraft('chat') }
  },

  async 'send: switch away, then confirmed'() {
    const stored = deferred()
    host.store = () => stored.promise
    await type('hello')
    await attach('mine.txt')
    pressEnter()
    await pause(50)
    await open('elsewhere')
    stored.resolve()
    await until('send', () => sent.length)
    await settle()
    await open('chat')
    await settle()
    return { sent: sent.map(item => [item.text, item.files]), composer: composer(), saved: await savedDraft('chat') }
  },

  async 'send: come back before it is confirmed'() {
    const answer = deferred()
    host.send = () => answer.promise
    await type('hello')
    pressEnter()
    await until('send', () => sent.length)
    await open('elsewhere')
    await open('chat')
    pressEnter()
    await settle()
    const waiting = { sent: sent.length, composer: composer() }
    answer.resolve()
    await settle()
    return { waiting, sent: sent.length, composer: composer(), saved: await savedDraft('chat') }
  },

  async 'send: draft edited after coming back'() {
    const answer = deferred()
    host.send = () => answer.promise
    await type('hello')
    pressEnter()
    await until('send', () => sent.length)
    await open('elsewhere')
    await open('chat')
    textbox().focus()
    window.getSelection()!.collapse(textbox(), textbox().childNodes.length)
    document.execCommand('insertText', false, ', and more')
    answer.resolve()
    await settle()
    await settle()
    return { composer: composer(), saved: await savedDraft('chat') }
  },

  'send: rapid append after enter': () => editDuringSend('accepted'),
  'send: rejected while typing': () => editDuringSend('rejected'),
  'send: unknown while typing': () => editDuringSend('unknown'),

  'send: key at confirmation': () => typeAcrossConfirmation('abcZ', 3),
  'send: confirm early while typing': () => typeAcrossConfirmation(continuousText, 5),
  'send: confirm midway while typing': () => typeAcrossConfirmation(continuousText, 18),
  'send: confirm late while typing': () => typeAcrossConfirmation(continuousText, 34),

  'send: caret after permission menu': () => typeAfterMenu('permission'),
  'send: caret after mention menu': () => typeAfterMenu('mention'),

  async 'send: composition survives confirmation'() {
    const answer = deferred()
    host.send = () => answer.promise
    await type('hello')
    pressEnter()
    await until('send', () => sent.length)
    const box = textbox()
    box.focus()
    let composing = false
    box.addEventListener('compositionstart', () => { composing = true })
    box.addEventListener('compositionend', () => { composing = false })
    ime('start')
    await until('active composition', () => composing && box.textContent?.includes('nihao'))
    answer.resolve()
    await settle()
    const active = composing
    ime('commit')
    await until('committed composition', () => !composing)
    await settle()
    return { active, composer: composer(), saved: await savedDraft('chat'), sent: sent.map(item => item.text) }
  },

  async 'send: select all and paste'() {
    const answer = deferred()
    host.send = () => answer.promise
    await type('hello')
    pressEnter()
    await until('send', () => sent.length)
    textbox().focus()
    document.execCommand('selectAll')
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', 'hello world')
    textbox().dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    answer.resolve()
    await settle()
    return { composer: composer(), saved: await savedDraft('chat') }
  },

  async 'send: select all and compose'() {
    const answer = deferred()
    host.send = () => answer.promise
    await type('好的')
    pressEnter()
    await until('send', () => sent.length)
    textbox().focus()
    document.execCommand('selectAll')
    ime('start')
    await until('replacement composition', () => composer().text === 'nihao')
    ime('replace')
    await until('committed replacement', () => composer().text === '好的，我知道了')
    answer.resolve()
    await settle()
    return { composer: composer(), saved: await savedDraft('chat') }
  },

  async 'send: caret in the addition'() {
    const answer = deferred()
    host.send = () => answer.promise
    await type('hello')
    pressEnter()
    await until('send', () => sent.length)
    document.execCommand('insertText', false, 'wold')
    window.getSelection()!.collapse(textbox().firstChild!, 'hellowo'.length)
    answer.resolve()
    await settle()
    document.execCommand('insertText', false, 'r')
    await settle()
    return { composer: composer(), saved: await savedDraft('chat') }
  },

  async 'send: caret middle while permission menu is open'() {
    const answer = deferred()
    host.send = () => answer.promise
    await type('hello')
    pressEnter()
    await until('send', () => sent.length)
    document.execCommand('insertText', false, 'world')
    window.getSelection()!.collapse(textbox().firstChild!, 'hellowo'.length)
    const trigger = document.querySelector<HTMLButtonElement>('[data-tutorial="permission-mode-dropdown"]')!
    trigger.focus()
    trigger.click()
    await until('permission menu', () => document.querySelector<HTMLElement>('[data-tutorial="permission-mode-ask"]'))
    answer.resolve()
    await until('confirmed while open', () => textboxes()[0]?.innerText === 'world' && popover())
    trigger.click()
    await until('permission menu closed', () => !popover() && document.activeElement === textbox())
    document.execCommand('insertText', false, '!')
    await settle()
    return { composer: composer(), saved: await savedDraft('chat') }
  },

  async 'send: clear and retype before debounce'() {
    const answer = deferred()
    host.send = () => answer.promise
    await type('hello')
    pressEnter()
    await until('send', () => sent.length)
    await type('')
    await type('hello world')
    answer.resolve()
    await settle()
    return { composer: composer(), saved: await savedDraft('chat') }
  },

  'new session: refused first message': () => retryFirstMessage(),
  'new session: refused popover': () => retryFirstMessage(true),

  async 'new session: whitespace'() {
    const id = `created-${sessions.size}`
    navigate(routes.action.newSession({ input: '  \n ' }))
    await until('whitespace draft', () => saved.get(id)?.text)
    await open('chat')
    await until('empty session cleanup', () => cleanupRequests.includes(id))
    return saved.get(id)?.text
  },

  async 'send: rejected before it leaves'() {
    await open('signed-out')
    await type('hello')
    pressEnter()
    await until('sign-in page', () => document.body.innerText.includes('Managed model sign-in'))
    await settle()
    return { sent: sent.length, composer: composer(), saved: await savedDraft('signed-out') }
  },

  'reconnect: away': () => reconnectAfterLostSend('away'),
  'reconnect: stored': () => reconnectAfterLostSend('stored'),
  'reconnect: edited': () => reconnectAfterLostSend('edited'),
  'reconnect: missing': () => reconnectAfterLostSend('missing'),
  'reconnect: unconfirmed': () => reconnectAfterLostSend('unconfirmed'),

  async 'send: receipt lost, confirmed late'() {
    host.send = async () => { throw new Error('connection lost') }
    await type('hello')
    await attach('mine.txt')
    pressEnter()
    await until('send', () => sent.length)
    await settle()
    const failed = composer()
    confirm(sent[0]!)
    await settle()
    pressEnter()
    await settle()
    return { failed, composer: composer(), saved: await savedDraft('chat'), sent: sent.length }
  },

  async 'send: receipt lost, draft edited'() {
    host.send = async () => { throw new Error('connection lost') }
    await type('hello')
    pressEnter()
    await until('send', () => sent.length)
    await settle()
    await type('something else')
    confirm(sent[0]!)
    await settle()
    return { composer: composer(), saved: await savedDraft('chat') }
  },

  async 'send: title arrives while a failure is checked'() {
    const checked = deferred()
    host.lookup = () => checked.promise
    host.send = async () => { throw new Error('connection lost') }
    await type('hello')
    pressEnter()
    await until('send', () => sent.length)
    await pause(50)
    emit({ type: 'title_generated', sessionId: 'chat', title: 'new title' })
    await pause(50)
    checked.resolve()
    await settle()
    await type('')
    await settle()
    return { stop: Boolean(button('Stop response')), composer: composer() }
  },

  'plan: overlapping sends, plan first': () => overlappingSends('plan'),
  'plan: overlapping sends, composer first': () => overlappingSends('composer'),

  async 'plan: note sent once'() {
    const answer = deferred()
    host.send = () => answer.promise
    await type('shorter please')
    approvePlan('craft:approve-plan')
    await until('send', () => sent.length)
    pressEnter()
    approvePlan('craft:approve-plan')
    await open('elsewhere')
    await open('chat')
    pressEnter()
    await settle()
    const waiting = { sent: sent.length, composer: composer() }
    answer.resolve()
    await settle()
    return { waiting, notes: sent.map(item => item.text.includes('shorter please')), composer: composer(), saved: await savedDraft('chat') }
  },

  async 'plan: consecutive'() {
    await compactPlan('first note')
    await compactPlan('second note')
    return sent.map(({ text }) => text === '/compact' ? text : text.includes('first note') ? 'first' : 'second')
  },
  'plan: rejected execution': () => failedExecution(true),
  'plan: unknown execution': () => failedExecution(false),

  async 'plan: note sent once after compaction'() {
    await type('shorter please')
    approvePlan('craft:approve-plan-with-compact')
    await until('compact', () => sent.length)
    await settle()
    pressEnter()
    await settle()
    const waiting = { sent: sent.map(item => item.text), composer: composer() }
    pendingPlan!.awaitingCompaction = false
    emit({ type: 'info', sessionId: 'chat', message: 'Compacted', statusType: 'compaction_complete' })
    await settle()
    return { waiting, notes: sent.map(item => item.text.includes('shorter please')), composer: composer(), saved: await savedDraft('chat') }
  },

  async 'plan: compaction ends off screen'() {
    await type('shorter please')
    approvePlan('craft:approve-plan-with-compact')
    await until('compact', () => sent.length)
    await open('elsewhere')
    pendingPlan!.awaitingCompaction = false
    emit({ type: 'info', sessionId: 'chat', message: 'Compacted', statusType: 'compaction_complete' })
    emit({ type: 'complete', sessionId: 'chat' })
    await settle()
    await open('chat')
    await settle()
    return { notes: sent.map(item => item.text.includes('shorter please')), composer: composer(), saved: await savedDraft('chat') }
  },

  async 'plan: failed approval keeps the note'() {
    host.send = async () => { throw new Error('connection lost') }
    await type('shorter please')
    approvePlan('craft:approve-plan')
    await until('send', () => sent.length)
    await settle()
    return { composer: composer(), saved: await savedDraft('chat') }
  },

  async 'popover: every message leaves the box'() {
    navigate(routes.view.settings('appearance'))
    const heading = await until('tool icons', () => all('h1,h2,h3,h4')
      .find(item => item.textContent === 'Tool Icons'))
    const edit = await until('edit button', () => {
      for (let node = heading.parentElement; node; node = node.parentElement) {
        const found = button('Edit', node)
        if (found) return found
      }
    })
    edit.click()
    const left: string[] = []
    for (const text of ['first', 'second', 'third']) {
      await until('popover composer', () => popover() && textboxes(popover()!).length === 1)
      await settle()
      await type(text)
      pressEnter()
      await until(text, () => sent.at(-1)?.text.includes(text))
      const { sessionId } = sent.at(-1)!
      confirm(sent.at(-1)!)
      emit({ type: 'complete', sessionId })
      await settle()
      left.push(composer().text)
    }
    return { sent: sent.length, left }
  },
}

// --- App --------------------------------------------------------------------------

localStorage.setItem('i18nextLng', 'en')
localStorage.setItem('craft-first-run-tour-completed', 'true')
localStorage.setItem(`craft-last-selected-session-id:${workspace.id}`, JSON.stringify('chat'))
setupI18n([LanguageDetector, initReactI18next])

Object.assign(window, {
  scenarioNames: Object.keys(scenarios),
  async runScenario(name: string) {
    if (name === 'keyboard') overrides.getRuntimeEnvironment = () => 'electron'
    if (name === 'draft: rapid session return and type') {
      sessions.get('elsewhere')!.isPinned = true
      overrides.getRuntimeEnvironment = () => 'electron'
    }
    createRoot(document.getElementById('root')!).render(
      <Provider><ThemeProvider activeWorkspaceId={workspace.id}><UpdateCheckerProvider><App /><Toaster /></UpdateCheckerProvider></ThemeProvider></Provider>,
    )
    await open('chat')
    await settle()
    if (name === 'keyboard') return
    return scenarios[name]!()
  },
})

const replies: string[] = []
Object.assign(window, {
  replies,
  prepareWorkspace() {
    storage.set(storage.KEYS.writingWorkspaceVisible, true)
    Object.assign(window, { sidebarBrowser: { command: async () => {}, subscribe: () => () => {} } })
    sessions.get('chat')!.messages.push({
      id: 'edit', role: 'tool', toolName: 'Edit', toolUseId: 'edit', toolStatus: 'completed',
      toolInput: { file_path: '/demo-project/第01章.md', old_string: 'old', new_string: 'new' },
      content: 'updated', turnId: 'edit', timestamp: 3,
    })
  },
  async switchWorkspaceTab(tab: string) {
    const tree = '[data-capability-panel=files] [data-focus-zone=sidebar]'
    await until('visible files', () => document.querySelector(tree)?.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
    document.querySelector<HTMLElement>(`[data-capability="${tab}"]`)!.click()
    await until(tab, () => document.querySelector(`[data-capability-panel="${tab}"][aria-hidden=false]`)
      && document.querySelector(tree)?.checkVisibility() === false)
  },
  async waitForCompactChat() {
    await until('collapsed navigator', () => window.innerWidth === 640
      && document.querySelector('[data-panel-role=navigator]')?.getBoundingClientRect().width === 0)
  },
  async openSecondPanel() {
    navigate(routes.view.allSessions('elsewhere'), { newPanel: true })
    await until('second composer', () => textboxes().length === 2)
    await settle()
  },
  async showRequest(kind: string, sessionId = 'chat') {
    const panel = all('[data-focus-zone=chat]').find(el => el.innerText.includes('welcome to ' + sessionId))
    const container = panel!.querySelector('.input-container')!
    const editor = container.querySelector<HTMLElement>('[role=textbox]')!
    const request = { sessionId, requestId: kind }
    overrides.respondToPermission = async (_, id, allowed) => { replies.push(id + ':' + allowed); return true }
    overrides.respondToCredential = async (_, id, response) => { replies.push(id + ':' + response.value); return true }
    overrides.respondToUserQuestion = async (_, id, response) => { replies.push(id + ':' + response.answers.Pick); return true }
    if (kind === 'credential') {
      emit({ type: 'credential_request', sessionId, request: {
        ...request, sourceName: 'Example', sourceSlug: 'example', type: 'credential', mode: 'bearer',
      } })
    } else if (kind === 'question') {
      emit({ type: 'user_question_request', sessionId, request: {
        ...request, questions: [{ header: 'Q', question: 'Pick', multiSelect: true, options: [{ label: 'A', description: 'A' }] }],
      } })
    } else {
      emit({ type: 'permission_request', sessionId, request: {
        ...request, toolName: 'Bash', description: kind, command: 'ls', type: kind === 'admin' ? 'admin_approval' : 'bash',
      } })
    }
    await until(kind, () => container.hasAttribute('data-structured-input')
      && !editor.isConnected && container.querySelector('button'))
  },
})
