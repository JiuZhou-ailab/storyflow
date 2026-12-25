import { beforeEach, expect, test } from 'bun:test'
import type { SessionRewindResult } from '@craft-agent/shared/protocol'
import type { FileAttachment } from '../../../shared/types'
import { rewindIntoDraft } from '../rewind-draft'
import { SessionDrafts } from '../session-drafts'

type Notice = {
  title: string
  description?: string
  action?: { label: string; onClick: () => void }
  cancel?: { label: string; onClick: () => void }
}
const old: FileAttachment = { type: 'text', path: 'queued-1', name: 'old.txt', mimeType: 'text/plain', size: 1, text: 'x' }

const rewound = { success: true, draftText: 'old question' } as const
const unavailable = { success: false, errorCode: 'REWIND_UNAVAILABLE_LEGACY', errorMessage: 'legacy' } as const

let drafts: SessionDrafts
let notices: Notice[]
let onScreen: boolean
const content = () => ({ text: drafts.getText('s1'), files: drafts.getAttachmentRefs('s1').map(ref => ref.name) })
const press = (label: string) => {
  const { action, cancel } = notices.at(-1)!
  const pressed = [action, cancel].find(button => button?.label === label)!
  pressed.onClick()
}

function edit(rewind: () => Promise<SessionRewindResult>, readAttachments = async () => [old]) {
  const notify = (title: unknown, options?: object) => notices.push({ title: String(title), ...options })
  return rewindIntoDraft({
    drafts, sessionId: 's1', sessionTitle: 'Chapter one', message: { content: 'old question' },
    isOnScreen: () => onScreen, readAttachments, rewind, focus: () => {},
    toast: { success: notify, info: notify, warning: notify, error: notify } as unknown as Parameters<typeof rewindIntoDraft>[0]['toast'],
    t: ((key: string) => key) as unknown as Parameters<typeof rewindIntoDraft>[0]['t'],
  })
}

beforeEach(() => {
  drafts = new SessionDrafts({ save: () => {}, flush: () => {} })
  notices = []
  onScreen = true
})

test('a result lost after the transcript was cut still restores text and attachments', async () => {
  await edit(async () => {
    drafts.noteRewound('s1', 'old question')
    throw new Error('connection lost')
  })
  expect(content()).toEqual({ text: 'old question', files: ['old.txt'] })
  expect(notices.map(notice => notice.title)).toEqual(['chat.rewindReady'])
})

test('a failed rewind changes nothing and gives the next one a clean start', async () => {
  drafts.setText('s1', 'my draft')
  await edit(async () => { throw new Error('busy') })
  expect(content()).toEqual({ text: 'my draft', files: [] })
  expect(notices).toMatchObject([{ title: 'chat.rewindFailed', description: 'busy' }])
  expect(drafts.beginRewind('s1')).not.toBeNull()
})

test('unreadable attachments, or leaving first, stop the edit before the Host cuts anything', async () => {
  let requests = 0
  const rewind = async () => { requests++; return rewound }
  await edit(rewind, async () => { throw new Error('old.txt') })
  await edit(rewind, async () => { onScreen = false; return [old] })
  expect(requests).toBe(0)
  expect(notices.map(notice => notice.title)).toEqual(['chat.rewindFailed'])
})

test('a message the Host cannot rewind can still be copied into the draft', async () => {
  await edit(async () => unavailable)
  expect(content()).toEqual({ text: '', files: [] })
  press('chat.restoreToInput')
  expect(content()).toEqual({ text: 'old question', files: ['old.txt'] })
})

test('a draft edited after the question is asked about again', async () => {
  drafts.setText('s1', 'my draft')
  await edit(async () => rewound)
  drafts.setText('s1', 'my longer draft')
  press('chat.replaceDraft')
  expect(content().text).toBe('my longer draft')
  press('chat.replaceDraft')
  expect(content().text).toBe('old question')
  press('toast.undo')
  expect(content()).toEqual({ text: 'my longer draft', files: [] })
})

test('notices about a conversation that is off screen name it', async () => {
  drafts.setText('s1', 'my draft')
  await edit(async () => { onScreen = false; return rewound })
  expect(notices).toMatchObject([
    { title: 'chat.rewindReady', description: 'Chapter one' },
    { title: 'chat.replaceDraftTitle', description: 'Chapter one' },
  ])
})
