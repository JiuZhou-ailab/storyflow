import { beforeEach, expect, test } from 'bun:test'
import type { SessionDraft } from '@craft-agent/shared/config'
import type { FileAttachment } from '../../../shared/types'
import { seedDraftFiles, loadDraftFiles, type DraftFile } from '../drafts'
import { SessionDrafts } from '../session-drafts'

const file = (name: string): FileAttachment =>
  ({ type: 'text', path: name, name, mimeType: 'text/plain', size: 1, text: 'x' })

let typing: string | undefined
let drafts: SessionDrafts
const content = (id = 's1') => ({ text: drafts.getText(id), files: drafts.getAttachmentRefs(id).map(ref => ref.name) })

beforeEach(() => {
  typing = undefined
  drafts = new SessionDrafts({
    save: () => {},
    // Stands in for a mounted composer whose last keystrokes are still in its debounce.
    flush: id => { if (typing !== undefined) drafts.setText(id, typing) },
  })
  drafts.setText('s1', 'hello')
  drafts.setAttachments('s1', [file('a.txt')])
})

test('a confirmed send clears the draft it carried, once, whichever answer comes first', () => {
  let accepted = 0
  const draft = drafts.claim('s1', 'composer')
  drafts.awaitConfirmation('m1', 's1', { draft, onAccepted: () => accepted++ })
  drafts.confirm('m1')
  expect(content()).toEqual({ text: '', files: [] })

  drafts.setText('s1', 'next')
  drafts.confirm('m1')
  expect(content().text).toBe('next')
  expect(accepted).toBe(1)
})

test('an append made while sending survives without repeating the sent text', () => {
  const draft = drafts.claim('s1', 'composer')
  drafts.setText('s1', 'hello again')
  drafts.accept({ draft })
  expect(content()).toEqual({ text: ' again', files: [] })
})

test('edits after the sent prefix can shrink and grow without retaining the prefix', () => {
  const draft = drafts.claim('s1', 'composer')
  for (const text of ['hello w', 'hello wx', 'hello w', 'hello wo']) drafts.setText('s1', text)
  drafts.accept({ draft })
  expect(content()).toEqual({ text: ' wo', files: [] })
})

test('deleting all appended text leaves an empty draft', () => {
  const draft = drafts.claim('s1', 'composer')
  drafts.setText('s1', 'hello again')
  drafts.setText('s1', 'hello')
  drafts.accept({ draft })
  expect(content()).toEqual({ text: '', files: [] })
})

test('an appended attachment made while sending survives without repeating the sent attachment', () => {
  const draft = drafts.claim('s1', 'composer')
  drafts.setAttachments('s1', [file('a.txt'), file('b.txt')])
  drafts.accept({ draft })
  expect(content()).toEqual({ text: '', files: ['b.txt'] })
})

test('an append after switching composers removes only the sent prefix', () => {
  const detach = drafts.attachView('s1', { getAttachments: () => [], show: () => {} })
  const draft = drafts.claim('s1', 'composer')
  detach()
  drafts.attachView('s1', { getAttachments: () => [], show: () => {} })
  drafts.setText('s1', 'hello, and more')
  drafts.accept({ draft })
  expect(content()).toEqual({ text: ', and more', files: [] })
})

test('confirmation immediately supersedes an attachment save including pending typing', async () => {
  const saved: SessionDraft[] = []
  drafts = new SessionDrafts({
    save: (_, draft) => saved.push(draft),
    flush: id => {
      if (typing === undefined) return
      drafts.setText(id, typing)
      typing = undefined
    },
  })
  drafts.replace('s1', { text: 'hello', attachments: [file('a.txt')] })
  const draft = drafts.claim('s1', 'composer')
  typing = 'hello again'
  drafts.setAttachments('s1', [file('a.txt'), file('b.txt')])
  expect(saved.at(-1)?.text).toBe('hello again')
  expect(saved.at(-1)?.attachments?.map(ref => ref.name)).toEqual(['a.txt', 'b.txt'])
  drafts.accept({ draft })
  expect(content()).toEqual({ text: ' again', files: ['b.txt'] })
  expect(saved.at(-1)).toEqual(drafts.get('s1'))
  await Bun.sleep(550)
  expect(saved).toHaveLength(2)
  expect(saved.at(-1)).toEqual(drafts.get('s1'))
})

test('a restored loading attachment leaves only the newly added file on screen and in the draft', () => {
  const original = { ...file('a.txt'), path: '/x/a.txt' }
  let live: DraftFile[] = [original]
  const attach = () => drafts.attachView('s1', {
    getAttachments: () => live,
    show: ({ attachments }) => { if (attachments) live = attachments },
  })
  const detach = attach()
  drafts.replace('s1', { text: 'hello', attachments: live })
  const draft = drafts.claim('s1', 'composer')
  detach()
  live = seedDraftFiles(drafts.getAttachmentRefs('s1'))
  expect(live[0]?.draftStatus).toBe('loading')
  attach()
  const added = file('b.txt')
  live = [...live, added]
  drafts.setAttachments('s1', live)
  drafts.setText('s1', 'hello again')
  drafts.accept({ draft })
  expect(live).toHaveLength(1)
  expect(live[0]).toBe(added)
  expect(content()).toEqual({ text: ' again', files: ['b.txt'] })
})

test('a restored file with new bytes at the same path and size stays in the composer', async () => {
  let live: DraftFile[] = [{ ...file('a.txt'), path: '/x/a.txt' }]
  drafts.attachView('s1', {
    getAttachments: () => live,
    show: ({ attachments }) => { if (attachments) live = attachments },
  })
  drafts.replace('s1', { text: 'hello', attachments: live })
  const draft = drafts.claim('s1', 'composer')
  const seed = seedDraftFiles(drafts.getAttachmentRefs('s1'))
  const merge = await loadDraftFiles(seed, async () => ({ ...file('a.txt'), text: 'y' }))
  live = merge(seed)
  const changed = live[0]!
  drafts.accept({ draft })
  expect(live[0]).toBe(changed)
  expect(content()).toEqual({ text: '', files: ['a.txt'] })
})

test('a new loading entry with the same name and path has no proof of being the sent file', () => {
  const path = '/x/a.txt'
  drafts.setAttachments('s1', [{ ...file('a.txt'), path }])
  const draft = drafts.claim('s1', 'composer')
  drafts.setAttachments('s1', [{ ...file('a.txt'), path, text: 'y' }, file('other.txt')])
  drafts.accept({ draft })
  expect(content()).toEqual({ text: '', files: ['a.txt', 'other.txt'] })
})

test('removing one sent file and replacing another with different bytes keeps only new files', () => {
  drafts.setAttachments('s1', [file('a'), file('b'), file('c')])
  const draft = drafts.claim('s1', 'composer')
  drafts.setAttachments('s1', [file('b'), { ...file('c'), text: 'y' }, file('d')])
  drafts.accept({ draft })
  expect(content()).toEqual({ text: '', files: ['c', 'd'] })
})

test('an edit inside the sent text keeps the whole draft', () => {
  const edits: [() => void, { text: string; files: string[] }][] = [
    [() => { drafts.setText('s1', 'other'); drafts.setText('s1', 'hello') }, { text: 'hello', files: ['a.txt'] }],
    [() => drafts.setAttachments('s1', [file('b.txt')]), { text: '', files: ['b.txt'] }],
    [() => { typing = 'still typing' }, { text: 'still typing', files: ['a.txt'] }],
  ]
  for (const [edit, expected] of edits) {
    typing = undefined
    drafts.replace('s1', { text: 'hello', attachments: [file('a.txt')] })
    const draft = drafts.claim('s1', 'composer')
    edit()
    drafts.accept({ draft })
    expect(content()).toEqual(expected)
  }
})

test('an ambiguous text edit keeps appended attachments with the full draft', () => {
  const draft = drafts.claim('s1', 'composer')
  drafts.setText('s1', 'rewritten')
  drafts.setAttachments('s1', [file('a.txt'), file('b.txt')])
  drafts.accept({ draft })
  expect(content()).toEqual({ text: 'rewritten', files: ['a.txt', 'b.txt'] })
})

test('a confirmation only touches the conversation that sent it', () => {
  drafts.setText('s2', 'hello')
  drafts.accept({ draft: drafts.claim('s1', 'composer') })
  expect(content('s2').text).toBe('hello')
})

test('a plan note leaves the attachments, which never travel with an approval', () => {
  drafts.accept({ draft: drafts.claim('s1', 'text') })
  expect(content()).toEqual({ text: '', files: ['a.txt'] })
})

test.each(['plan', 'composer'])('overlapping claims remove shared text once with %s accepted first', first => {
  const plan = drafts.claim('s1', 'text')
  drafts.setText('s1', 'hello again')
  const composer = drafts.claim('s1', 'composer')
  const [earlier, later] = first === 'plan' ? [plan, composer] : [composer, plan]
  drafts.accept({ draft: earlier })
  drafts.release(earlier)
  // More typing between receipts, including the same words as the original note.
  drafts.setText('s1', drafts.getText('s1') + 'hello again!')
  drafts.accept({ draft: later })
  expect(content()).toEqual({ text: 'hello again!', files: [] })
})

test('a replacement starting at the end of the note touches only the longer composer claim', () => {
  const plan = drafts.claim('s1', 'text')
  drafts.setText('s1', 'hello again')
  const composer = drafts.claim('s1', 'composer')
  drafts.observeEditStart('s1', 'hello'.length)
  drafts.setText('s1', 'hello again!')
  drafts.accept({ draft: plan })
  drafts.accept({ draft: composer })
  expect(content()).toEqual({ text: ' again!', files: ['a.txt'] })
})

test('a held plan note blocks Enter until the user writes something new', () => {
  const note = drafts.claim('s1', 'text')
  drafts.holdForCompaction(note)
  expect(drafts.inFlight('s1')).toBe(note)
  drafts.setText('s1', 'a different message')
  expect(drafts.inFlight('s1')).toBeUndefined()

  const held = drafts.endCompaction('s1')!
  expect(held).toBe(note)
  drafts.accept({ draft: held })
  drafts.release(held)
  expect(content().text).toBe('a different message')
  expect(drafts.isClaimed('s1')).toBe(false)
})

test('a compaction that never completes gives the note back', () => {
  drafts.holdForCompaction(drafts.claim('s1', 'text'))
  drafts.abandonCompaction('s1')
  expect(drafts.isClaimed('s1')).toBe(false)
  expect(drafts.inFlight('s1')).toBeUndefined()
  expect(content().text).toBe('hello')
})

test('a send blocks Enter for its own conversation until it has an outcome', () => {
  const draft = drafts.claim('s1', 'composer')
  drafts.setText('s1', 'edited')
  expect(drafts.inFlight('s1')).toBe(draft)
  expect(drafts.inFlight('s2')).toBeUndefined()
  drafts.release(draft)
  expect(drafts.inFlight('s1')).toBeUndefined()
})

test('panels showing the conversation follow the store', () => {
  const shown: unknown[] = []
  const detach = drafts.attachView('s1', { getAttachments: () => [], show: draft => shown.push(draft) })
  drafts.accept({ draft: drafts.claim('s1', 'composer') })
  detach()
  drafts.replace('s1', { text: 'off screen', attachments: [] })
  expect(shown).toEqual([{ text: '', attachments: [] }])
})

test('only a rewind this window started keeps the event from restoring the text', () => {
  expect(drafts.noteRewound('s1', 'old')).toBe(false)

  const rewind = drafts.beginRewind('s1')!
  expect(drafts.beginRewind('s1')).toBeNull()
  drafts.endRewind('s1', rewind, true)
  expect(drafts.noteRewound('s1', 'old')).toBe(true)
  expect(drafts.noteRewound('s1', 'old')).toBe(false)

  const failed = drafts.beginRewind('s1')!
  drafts.endRewind('s1', failed, false)
  expect(drafts.noteRewound('s1', 'old')).toBe(false)
})

test('attachment edits persist before quit, including pending typing and removal', async () => {
  const saved: SessionDraft[] = []
  const session = new SessionDrafts({
    save: (_, draft) => saved.push(draft),
    flush: id => { if (typing !== undefined) session.setText(id, typing) },
  })
  const first = [{ ...file('one.txt'), path: '/one.txt' }, file('paste.txt')]
  session.setAttachments('s1', first)
  session.setText('s1', 'cap')
  typing = 'caption'
  session.setAttachments('s1', [...first, { ...file('last.txt'), path: '/last.txt' }])
  expect(saved.at(-1)?.attachments?.map(ref => ref.name)).toEqual(['one.txt', 'paste.txt', 'last.txt'])
  expect(saved.at(-1)?.text).toBe('caption')
  typing = undefined
  session.setAttachments('s1', first)
  expect(saved.at(-1)?.attachments?.map(ref => ref.name)).toEqual(['one.txt', 'paste.txt'])
  await Bun.sleep(550)
  expect(saved).toHaveLength(3)
})

test('text saves are debounced, and deleting the conversation drops its pending work', async () => {
  const saved: [string, SessionDraft][] = []
  drafts = new SessionDrafts({ save: (id, draft) => saved.push([id, draft]), flush: () => {} })
  drafts.setText('s1', 'h')
  drafts.setText('s1', 'hello')
  drafts.awaitConfirmation('m1', 's1', { draft: drafts.claim('s1', 'composer') })
  drafts.forget('s1')
  drafts.confirm('m1')
  expect(drafts.inFlight('s1')).toBeUndefined()
  await Bun.sleep(550)
  expect(saved).toEqual([['s1', { text: 'hello' }]])
})

test('only pending sends retain edit state, once per send regardless of keystrokes', () => {
  const pending = () => drafts['textEdits'].get('s1')?.length ?? 0
  const base = '字'.repeat(20_000)
  for (let i = 0; i < 500; i++) drafts.setText('s1', base + 'x'.repeat(i))
  expect(pending()).toBe(0)
  const draft = drafts.claim('s1', 'composer')
  for (let i = 500; i < 1000; i++) drafts.setText('s1', base + 'x'.repeat(i))
  expect(pending()).toBe(1)
  drafts.accept({ draft })
  expect(pending()).toBe(0)
  const abandoned = drafts.claim('s1', 'composer')
  drafts.release(abandoned)
  expect(pending()).toBe(0)
  const refused = drafts.claim('s1', 'composer')
  drafts.awaitConfirmation('m1', 's1', { draft: refused })
  drafts.reject('m1')
  expect(pending()).toBe(0)
})

test('popover context follows edits and retries, but never a later message or plan', () => {
  const context = { type: 'context', rawText: 'prefix', label: 'source', start: 0, end: 6 } as const
  drafts.replace('s1', { text: 'hello', attachments: [] }, context)
  const refused = drafts.claim('s1', 'composer')
  expect(refused.editContext).toEqual(context)
  drafts.release(refused)
  drafts.setText('s1', 'updated')
  expect(drafts.claim('s1', 'text').editContext).toBeUndefined()
  const retry = drafts.claim('s1', 'composer')
  expect(retry.editContext).toEqual(context)
  drafts.setText('s1', 'next')
  drafts.accept({ draft: retry })
  expect(content().text).toBe('next')
  expect(drafts.claim('s1', 'composer').editContext).toBeUndefined()
})
