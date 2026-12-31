import { afterEach, describe, expect, it, mock } from 'bun:test'
import {
  answerLeavePrompt,
  documentModel,
  dirtyDocument,
  getDirtyDocumentPaths,
  getLeavePrompt,
  hasDirtyDocuments,
  keepDraft,
  releaseDocument,
  reloadDocument,
  requestDocumentLeave,
  saveDocument,
  subscribeDocumentStore,
  updateDocument,
} from '../text-document-state'

const originalWindow = globalThis.window
let disk: { content: string; version: string }
let seq = 0
let recovery: { id: string; path: string; content: string }[] = []

function installApi(overrides: Record<string, unknown> = {}) {
  const saveTextDocument = mock(async (request: { version: string; content: string; path: string }) => {
    if (request.version !== disk.version) return { status: 'conflict' }
    disk = { content: request.content, version: `v${++seq}` }
    return { status: 'saved', version: disk.version, path: request.path }
  })
  globalThis.window = {
    electronAPI: {
      readTextDocument: mock(async () => ({ content: disk.content, version: disk.version, readOnly: false, format: { bom: false, crlf: false } })),
      saveTextDocument,
      saveDocumentRecovery: mock(async (request: { path: string; content: string; recoveryId?: string; sessionId?: string }) => {
        const id = request.recoveryId ?? request.sessionId ?? `recovery-${request.path}`
        const record = { id, path: request.path, content: request.content }
        recovery = [...recovery.filter(item => item.id !== id), record]
        return record
      }),
      listDocumentRecoveries: mock(async () => recovery),
      deleteDocumentRecovery: mock(async (id: string) => { recovery = recovery.filter(item => item.id !== id) }),
      ...overrides,
    },
  } as unknown as Window & typeof globalThis
  return { saveTextDocument }
}

async function loadedModel(path: string) {
  const model = documentModel('ws', { path })
  await reloadDocument(model)
  return model
}

afterEach(async () => {
  globalThis.window = originalWindow
  recovery = []
})

describe('text document lifecycle', () => {
  it('explains the editing limit and preserves the draft when the disk file grows', async () => {
    disk = { content: 'saved', version: 'v0' }
    installApi()
    const model = await loadedModel('/p/grown.txt')
    updateDocument(model, { content: 'draft' })
    const { saveTextDocument } = installApi({
      readTextDocument: async () => ({ content: 'preview', version: 'v1', readOnly: true, page: { index: 0, count: 81 } }),
    })
    await reloadDocument(model)
    try {
      expect(await keepDraft(model)).toBe(false)
      expect(saveTextDocument).not.toHaveBeenCalled()
      expect(model.state).toMatchObject({ error: 'limit', content: 'draft', conflict: true })
    } finally {
      updateDocument(model, { content: 'saved', conflict: false })
      releaseDocument(model)
    }
  })

  it('saves an autosave document silently when leaving', async () => {
    disk = { content: 'a', version: 'v0' }
    const { saveTextDocument } = installApi()
    const model = await loadedModel('/p/autosave.md')
    model.autosave = true
    updateDocument(model, { content: 'ab' })

    expect(await requestDocumentLeave()).toBe(true)
    expect(getLeavePrompt()).toBeNull()
    expect(saveTextDocument).toHaveBeenCalledTimes(1)
    expect(disk.content).toBe('ab')
    expect(dirtyDocument(model)).toBe(false)
  })

  it('tracks the draft sent to a failed write and lets the user retry', async () => {
    disk = { content: 'saved', version: 'v0' }
    const failure = Promise.withResolvers<never>()
    const { saveTextDocument } = installApi()
    saveTextDocument.mockImplementationOnce(() => failure.promise)
    const model = await loadedModel('/p/save-failure.md')

    try {
      updateDocument(model, { content: 'first draft' })
      const saving = saveDocument(model)
      updateDocument(model, { content: 'newer draft' })
      failure.reject(new Error('ENOSPC'))

      expect(await saving).toBe(false)
      expect(model.state.saveFailure).toEqual({ content: 'first draft', message: 'Error: ENOSPC' })
      expect(recovery).toHaveLength(1)
      expect(recovery[0]).toMatchObject({ path: '/p/save-failure.md', content: 'first draft' })
      expect(model.state.content).toBe('newer draft')
      expect(model.state.conflict).toBe(false)
      expect(disk.content).toBe('saved')

      saveTextDocument.mockImplementationOnce(async () => { throw new Error('ENOSPC') })
      expect(await saveDocument(model)).toBe(false)
      await reloadDocument(model)
      expect(model.state.saveFailure?.content).toBe('newer draft')
      expect(await saveDocument(model)).toBe(true)
      expect(disk.content).toBe('newer draft')
      expect(model.state.saveFailure).toBeUndefined()
      expect(dirtyDocument(model)).toBe(false)
      expect(recovery).toEqual([])
    } finally {
      updateDocument(model, { content: model.state.baseline })
      releaseDocument(model)
    }
  })

  it('keeps an older pending copy when a later editor fails, and each successful save deletes only its own copy', async () => {
    disk = { content: 'saved', version: 'v0' }
    const { saveTextDocument } = installApi()
    const first = await loadedModel('/p/session-recovery.md')
    updateDocument(first, { content: 'first editor draft' })
    saveTextDocument.mockImplementationOnce(async () => { throw new Error('ENOSPC') })
    expect(await saveDocument(first)).toBe(false)
    const firstRecovery = recovery[0]

    const second = documentModel('ws-new', { path: '/p/session-recovery.md' })
    await reloadDocument(second)
    updateDocument(second, { content: 'second editor draft' })
    saveTextDocument.mockImplementationOnce(async () => { throw new Error('ENOSPC') })
    expect(await saveDocument(second)).toBe(false)
    expect(recovery.map(item => item.content).sort()).toEqual(['first editor draft', 'second editor draft'])

    expect(await saveDocument(first)).toBe(true)
    expect(recovery).toHaveLength(1)
    expect(recovery[0].content).toBe('second editor draft')
    expect(recovery[0].id).not.toBe(firstRecovery.id)

    updateDocument(second, { content: second.state.baseline })
    releaseDocument(first)
    releaseDocument(second)
  })

  it('keeps the draft marked when writing its recovery copy fails', async () => {
    disk = { content: 'saved', version: 'v0' }
    installApi({ saveTextDocument: async () => { throw new Error('EACCES') }, saveDocumentRecovery: async () => { throw new Error('ENOSPC') } })
    const model = await loadedModel('/p/recovery-write-failure.md')
    try {
      updateDocument(model, { content: 'draft' })

      expect(await saveDocument(model)).toBe(false)
      expect(model.state.saveFailure?.content).toBe('draft')
      expect(model.state.recoveryError).toBe('Error: ENOSPC')
    } finally {
      updateDocument(model, { content: model.state.baseline, saveFailure: undefined, recoveryError: undefined })
      releaseDocument(model)
    }
  })

  it('keeps the buffer and never overwrites when disk changed under it', async () => {
    disk = { content: 'a', version: 'v0' }
    installApi()
    const model = await loadedModel('/p/conflict.md')
    updateDocument(model, { content: 'mine' })
    disk = { content: 'agent', version: 'v-agent' }

    expect(await saveDocument(model)).toBe(false)
    expect(disk.content).toBe('agent')
    expect(model.state.content).toBe('mine')
    expect(model.state.conflict).toBe(true)
    updateDocument(model, { content: model.state.baseline })
    await reloadDocument(model, { discardConflict: true })
    releaseDocument(model)
  })

  it('keeps the draft over the newer disk content only when asked', async () => {
    disk = { content: 'a', version: 'v0' }
    installApi()
    const model = await loadedModel('/p/keep.md')
    updateDocument(model, { content: 'mine' })
    disk = { content: 'agent', version: 'v-agent' }
    expect(await saveDocument(model)).toBe(false)

    expect(await keepDraft(model)).toBe(true)
    expect(disk.content).toBe('mine')
    expect(model.state.conflict).toBe(false)
    expect(dirtyDocument(model)).toBe(false)
  })

  it('does not autosave a recovery loaded over an externally changed file', async () => {
    disk = { content: 'external', version: 'v1' }
    const { saveTextDocument } = installApi()
    const model = await loadedModel('/p/external-recovery.md')
    try {
      updateDocument(model, { content: 'recovered', baseline: 'external', version: 'v1', conflict: true })

      expect(await saveDocument(model)).toBe(false)
      expect(saveTextDocument).not.toHaveBeenCalled()
      expect(disk.content).toBe('external')
    } finally {
      updateDocument(model, { content: model.state.baseline, conflict: false })
      releaseDocument(model)
    }
  })

  it.each(['cancel', 'save', 'discard'] as const)('requires a leave decision after undoing a conflict: %s', async choice => {
    disk = { content: 'original', version: 'v0' }
    const { saveTextDocument } = installApi()
    const model = await loadedModel(`/p/leave-after-undo-${choice}.md`)
    model.autosave = true
    updateDocument(model, { content: 'draft' })
    disk = { content: 'external', version: 'v1-external' }
    await reloadDocument(model)
    updateDocument(model, { content: model.state.baseline })

    try {
      expect(model.state.conflict).toBe(true)
      expect(hasDirtyDocuments()).toBe(true)
      releaseDocument(model)
      expect(documentModel('ws', model.target)).toBe(model)

      const leaving = requestDocumentLeave()
      const prompted = getLeavePrompt()
      answerLeavePrompt(choice)
      expect(await leaving).toBe(choice !== 'cancel')
      expect(prompted).toBe(model)
      expect(hasDirtyDocuments()).toBe(choice === 'cancel')
      expect(saveTextDocument).toHaveBeenCalledTimes(choice === 'save' ? 1 : 0)
      expect(disk.content).toBe(choice === 'save' ? 'original' : 'external')
      expect(model.state.conflict).toBe(choice === 'cancel')
    } finally {
      await reloadDocument(model, { discardConflict: true })
      releaseDocument(model)
    }
  })

  it.each(['saved', 'write error', 'external edit'] as const)('keeps a draft undone to the original text: %s', async outcome => {
    disk = { content: 'original', version: 'v0' }
    const { saveTextDocument } = installApi()
    const model = await loadedModel(`/p/keep-after-undo-${outcome}.md`)
    updateDocument(model, { content: 'draft' })
    disk = { content: 'external', version: 'v1-external' }
    await reloadDocument(model)
    expect(model.state.conflict).toBe(true)
    updateDocument(model, { content: 'original' })
    expect(dirtyDocument(model)).toBe(true)

    const writeStarted = Promise.withResolvers<void>()
    const finishWrite = Promise.withResolvers<void>()
    const write = saveTextDocument.getMockImplementation()!
    saveTextDocument.mockImplementationOnce(async request => {
      writeStarted.resolve()
      await finishWrite.promise
      if (outcome === 'write error') throw new Error('ENOSPC')
      if (outcome === 'external edit') disk = { content: 'new external edit', version: 'v2-external' }
      return write(request)
    })

    try {
      const saving = keepDraft(model)
      expect(await Promise.race([writeStarted.promise.then(() => 'writing'), saving])).toBe('writing')
      expect(model.state.conflict).toBe(true)
      expect(model.state.saving).toBe(true)
      expect(model.state.version).toBe('v0')
      finishWrite.resolve()

      expect(await saving).toBe(outcome === 'saved')
      await reloadDocument(model)
      expect(model.state.conflict).toBe(outcome !== 'saved')
      expect(model.state.content).toBe('original')
      expect(model.state.version).toBe(outcome === 'saved' ? disk.version : 'v0')
      expect(disk.content).toBe(outcome === 'saved' ? 'original' : outcome === 'write error' ? 'external' : 'new external edit')
    } finally {
      finishWrite.resolve()
      await reloadDocument(model, { discardConflict: true })
      releaseDocument(model)
    }
  })

  it('flushes view-held edits before reporting dirtiness', async () => {
    disk = { content: 'a', version: 'v0' }
    installApi()
    const model = await loadedModel('/p/flush.md')
    model.flush = () => {
      model.flush = undefined
      updateDocument(model, { content: 'typed' })
      return true
    }

    expect(hasDirtyDocuments()).toBe(true)
    expect(model.state.content).toBe('typed')
    updateDocument(model, { content: model.state.baseline })
  })

  it('blocks saving and leaving while a view holds edits it cannot flush', async () => {
    disk = { content: 'saved', version: 'v0' }
    const { saveTextDocument } = installApi()
    const model = await loadedModel('/p/unavailable.md')
    model.autosave = true
    model.flush = () => false

    try {
      releaseDocument(model)
      expect(documentModel('ws', model.target)).toBe(model)
      expect(await saveDocument(model)).toBe(false)
      expect(await requestDocumentLeave()).toBe(false)
      expect(hasDirtyDocuments()).toBe(true)
      expect(saveTextDocument).not.toHaveBeenCalled()
    } finally {
      model.flush = undefined
      releaseDocument(model)
    }
  })

  it('notifies dirty-path subscribers with referentially stable snapshots when unsaved state changes', async () => {
    disk = { content: 'clean', version: 'v0' }
    installApi()
    const model = await loadedModel('/p/dirty-indicator.md')
    const notifications = mock(() => {})
    const unsubscribe = subscribeDocumentStore(notifications)

    try {
      const cleanSnapshot = getDirtyDocumentPaths()
      expect(cleanSnapshot.has('/p/dirty-indicator.md')).toBe(false)
      expect(getDirtyDocumentPaths()).toBe(cleanSnapshot)

      updateDocument(model, { content: 'edited' })
      expect(notifications).toHaveBeenCalledTimes(1)
      const dirtySnapshot = getDirtyDocumentPaths()
      expect(dirtySnapshot.has('/p/dirty-indicator.md')).toBe(true)
      expect(getDirtyDocumentPaths()).toBe(dirtySnapshot)

      expect(await saveDocument(model)).toBe(true)
      const savedSnapshot = getDirtyDocumentPaths()
      expect(savedSnapshot.has('/p/dirty-indicator.md')).toBe(false)
      expect(notifications).toHaveBeenCalledTimes(2)
    } finally {
      unsubscribe()
      releaseDocument(model)
    }
  })
})
