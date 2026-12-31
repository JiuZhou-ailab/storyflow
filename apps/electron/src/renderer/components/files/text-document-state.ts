// input: Runtime-scoped file identities, user edits and file RPC results
// output: Stable drafts, autosaved versioned state, conflict resolution and a shared leave decision
// pos: Renderer-owned text document lifecycle across view remounts
import type { TextDocumentTarget, TextDocumentSnapshot, SaveDocumentRecoveryRequest } from '@craft-agent/shared/protocol'

export interface DocumentState {
  page?: TextDocumentSnapshot['page']
  content: string
  baseline: string
  version: string
  loading: boolean
  readOnly: boolean
  saving: boolean
  error: string | null
  saveFailure?: { content: string; message: string }
  recoveryError?: string
  snapshotError?: string
  conflict: boolean
}
export interface DocumentModel {
  key: string
  workspaceId: string
  format?: { bom: boolean; crlf: boolean }
  target: TextDocumentTarget
  state: DocumentState
  listeners: Set<() => void>
  generation: number
  /** Identifies one editor lifetime so a later app session cannot replace its pending copy. */
  recoverySessionId: string
  savePromise?: Promise<boolean>
  recoveryId?: string
  /** The view saves on its own cadence; leaving saves instead of asking. */
  autosave?: boolean
  /** Present while the view holds edits. Clears itself once it pushes them into `state.content`. */
  flush?: () => boolean
}
const documents = new Map<string, DocumentModel>()
const storeListeners = new Set<() => void>()
let cachedDirtySignature = ''
let cachedDirtyPaths: ReadonlySet<string> = new Set()

export const dirtyDocument = (model: DocumentModel) => model.state.conflict || model.state.content !== model.state.baseline
export const isDocumentUnsaved = (model: DocumentModel) => (
  Boolean(model.flush)
  || Boolean(model.state.snapshotError)
  || Boolean(model.state.saveFailure)
  || dirtyDocument(model)
)

function computeDirtyPaths(): { signature: string; paths: Set<string> } {
  const paths = new Set<string>()
  for (const model of documents.values()) {
    if (isDocumentUnsaved(model)) paths.add(model.target.path)
  }
  const signature = [...paths].sort().join('\0')
  return { signature, paths }
}

export function getDirtyDocumentPaths(): ReadonlySet<string> {
  const { signature, paths } = computeDirtyPaths()
  if (signature !== cachedDirtySignature) {
    cachedDirtySignature = signature
    cachedDirtyPaths = paths
  }
  return cachedDirtyPaths
}

export function notifyDocumentListeners() {
  const { signature, paths } = computeDirtyPaths()
  if (signature === cachedDirtySignature) return
  cachedDirtySignature = signature
  cachedDirtyPaths = paths
  for (const listener of storeListeners) listener()
}

export function subscribeDocumentStore(listener: () => void): () => void {
  storeListeners.add(listener)
  return () => {
    storeListeners.delete(listener)
  }
}

export const flushDocument = (model: DocumentModel) => model.flush?.() ?? true
function newRecoverySessionId(): string {
  const random = globalThis.crypto?.randomUUID?.()
  if (random) return random
  return `${Date.now()}-${Math.random()}-${Math.random()}`
}
export function documentModel(workspaceId: string, target: TextDocumentTarget): DocumentModel {
  const key = JSON.stringify([workspaceId, target.sessionId, target.path])
  let model = documents.get(key)
  if (!model) {
    model = { key, workspaceId, target, listeners: new Set(), generation: 0, recoverySessionId: newRecoverySessionId(), state: { content: '', baseline: '', version: '', loading: true, readOnly: true, saving: false, error: null, conflict: false } }
    documents.set(key, model)
  }
  return model
}
export function retainDocument(model: DocumentModel) { documents.set(model.key, model) }
export function releaseDocument(model: DocumentModel) {
  // Dirty drafts survive responsive/unexpected view replacement and remain in the leave gate.
  if (!model.listeners.size && !model.flush && !dirtyDocument(model) && !model.state.saving) {
    for (const [key, candidate] of documents) if (candidate === model) documents.delete(key)
    notifyDocumentListeners()
  }
}
export function updateDocument(model: DocumentModel, change: Partial<DocumentState>) {
  if (change.content !== undefined && change.content !== model.state.content) {
    model.generation += 1
    change = { saveFailure: undefined, ...change }
  }
  model.state = { ...model.state, ...change }
  for (const listener of model.listeners) listener()
  notifyDocumentListeners()
}
export async function reloadDocument(model: DocumentModel, { discardConflict = false, page = model.state.page?.index } = {}) {
  if (model.state.saving || (model.state.conflict && !discardConflict) || !flushDocument(model)) return
  const generation = ++model.generation
  try {
    const result: TextDocumentSnapshot = await window.electronAPI.readTextDocument(page === undefined ? model.target : { ...model.target, page })
    if (generation !== model.generation) return
    if (model.state.content !== model.state.baseline) {
      if (result.version !== model.state.version) updateDocument(model, { conflict: true, error: 'conflict' })
      return
    }
    model.format = result.format
    updateDocument(model, { page: result.page, content: result.content, baseline: result.content, version: result.version, readOnly: result.readOnly, loading: false, error: result.reason ?? null, saveFailure: undefined, conflict: false })
  } catch (error) {
    if (generation === model.generation) updateDocument(model, { loading: false, readOnly: dirtyDocument(model) ? model.state.readOnly : true, error: String(error).includes('ENOENT') ? 'missing' : String(error) })
  }
}
async function saveRecoverySnapshot(model: DocumentModel, content: string): Promise<void> {
  const saveRecovery = window.electronAPI?.saveDocumentRecovery
  if (typeof saveRecovery !== 'function') return
  const request: SaveDocumentRecoveryRequest = {
    path: model.target.path,
    content,
    version: model.state.version,
    format: model.format,
    sessionId: model.recoveryId ? undefined : model.recoverySessionId,
    recoveryId: model.recoveryId,
  }
  try {
    model.recoveryId = (await saveRecovery(request)).id
    updateDocument(model, { recoveryError: undefined })
  } catch (error) {
    updateDocument(model, { recoveryError: String(error) })
  }
}

async function deleteRecoverySnapshot(model: DocumentModel): Promise<void> {
  const deleteRecovery = window.electronAPI?.deleteDocumentRecovery
  if (typeof deleteRecovery !== 'function') return
  try {
    if (!model.recoveryId) return
    await deleteRecovery(model.recoveryId)
    model.recoveryId = undefined
  } catch {
    // Cleanup is best effort. A later startup can offer the still-valid copy again.
  }
}

export async function saveDocument(model: DocumentModel, { keepConflictDraft = false } = {}): Promise<boolean> {
  if (model.savePromise) {
    if (keepConflictDraft) return model.savePromise
    await model.savePromise
    return saveDocument(model)
  }
  if (!flushDocument(model)) return false
  if (!keepConflictDraft) {
    if (model.state.conflict) return false
    if (!dirtyDocument(model)) return true
  }
  if (model.state.loading || model.state.readOnly) return false
  model.generation += 1
  updateDocument(model, { saving: true, error: keepConflictDraft ? model.state.error : null })
  const task = (async () => {
    let version = model.state.version
    let format = model.format
    if (keepConflictDraft) {
      try {
        const current: TextDocumentSnapshot = await window.electronAPI.readTextDocument(model.target)
        if (current.readOnly) { updateDocument(model, { error: current.page ? 'limit' : current.reason ?? 'readOnly' }); return false }
        version = current.version
        format = current.format
      } catch (error) {
        if (!String(error).includes('ENOENT')) { updateDocument(model, { error: String(error) }); return false }
        version = ''
      }
      if (!flushDocument(model)) return false
    }
    const content = model.state.content
    try {
      const result = await window.electronAPI.saveTextDocument({ ...model.target, version, content, format })
      if (result.status !== 'saved') {
        updateDocument(model, { conflict: true, error: result.status })
        await saveRecoverySnapshot(model, content)
        return false
      }
      model.format = format
      updateDocument(model, { baseline: content, version: result.version, error: null, saveFailure: undefined, recoveryError: undefined, conflict: false })
      await deleteRecoverySnapshot(model)
      return true
    } catch (error) {
      if (keepConflictDraft) updateDocument(model, { error: String(error) })
      else if (dirtyDocument(model)) {
        updateDocument(model, { saveFailure: { content, message: String(error) } })
        await saveRecoverySnapshot(model, content)
      }
      return false
    }
  })().finally(() => {
    model.savePromise = undefined
    updateDocument(model, { saving: false })
  })
  model.savePromise = task
  return task
}

/**
 * Resolves a conflict in favour of the draft: it replaces what is on disk now,
 * or recreates a deleted file. A write landing in between still conflicts.
 */
export function keepDraft(model: DocumentModel): Promise<boolean> {
  return saveDocument(model, { keepConflictDraft: true })
}

export async function discardDocumentDraft(model: DocumentModel): Promise<void> {
  updateDocument(model, { content: model.state.baseline, conflict: false, error: null, saveFailure: undefined })
  await deleteRecoverySnapshot(model)
  await reloadDocument(model)
}

let leavePromise: Promise<boolean> | undefined
let prompt: DocumentModel | null = null
let answer: ((value: 'save' | 'discard' | 'cancel') => void) | undefined
const promptListeners = new Set<() => void>()
export const subscribeLeavePrompt = (listener: () => void) => { promptListeners.add(listener); return () => { promptListeners.delete(listener) } }
export const getLeavePrompt = () => prompt
export const answerLeavePrompt = (value: 'save' | 'discard' | 'cancel') => answer?.(value)
export function requestDocumentLeave(): Promise<boolean> {
  if (leavePromise) return leavePromise
  leavePromise = (async () => {
    for (const model of documents.values()) {
      if (model.savePromise) await model.savePromise
      if (!flushDocument(model)) return false
      if (!dirtyDocument(model)) continue
      if (model.autosave && !model.state.conflict) {
        const saved = await saveDocument(model)
        if (!flushDocument(model)) return false
        if (saved && !dirtyDocument(model)) continue
      }
      const choice = await new Promise<'save' | 'discard' | 'cancel'>(resolve => {
        answer = resolve; prompt = model
        for (const listener of promptListeners) listener()
      })
      prompt = null; answer = undefined
      for (const listener of promptListeners) listener()
      if (choice === 'cancel') return false
      if (choice === 'save' && (!await (model.state.conflict ? keepDraft(model) : saveDocument(model)) || dirtyDocument(model))) return false
      if (choice === 'discard') {
        await discardDocumentDraft(model)
      }
      releaseDocument(model)
    }
    return !hasDirtyDocuments()
  })().finally(() => { leavePromise = undefined })
  return leavePromise
}
export const hasDirtyDocuments = () => [...documents.values()].some(model => !flushDocument(model) || dirtyDocument(model) || model.state.saving)
