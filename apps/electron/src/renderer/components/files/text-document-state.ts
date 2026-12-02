// input: Runtime-scoped file identities, user edits and file RPC results
// output: Stable drafts, autosaved versioned state, conflict resolution and a shared leave decision
// pos: Renderer-owned text document lifecycle across view remounts
import type { TextDocumentTarget, TextDocumentSnapshot } from '@craft-agent/shared/protocol'

export interface DocumentState {
  content: string
  baseline: string
  version: string
  loading: boolean
  readOnly: boolean
  saving: boolean
  error: string | null
  saveFailure?: { content: string; message: string }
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
  savePromise?: Promise<boolean>
  /** The view saves on its own cadence; leaving saves instead of asking. */
  autosave?: boolean
  /** Present while the view holds edits. Clears itself once it pushes them into `state.content`. */
  flush?: () => boolean
}
const documents = new Map<string, DocumentModel>()
export const dirtyDocument = (model: DocumentModel) => model.state.content !== model.state.baseline
export const flushDocument = (model: DocumentModel) => model.flush?.() ?? true
export function documentModel(workspaceId: string, target: TextDocumentTarget): DocumentModel {
  const key = JSON.stringify([workspaceId, target.sessionId, target.path])
  let model = documents.get(key)
  if (!model) {
    model = { key, workspaceId, target, listeners: new Set(), generation: 0, state: { content: '', baseline: '', version: '', loading: true, readOnly: true, saving: false, error: null, conflict: false } }
    documents.set(key, model)
  }
  return model
}
export function retainDocument(model: DocumentModel) { documents.set(model.key, model) }
export function releaseDocument(model: DocumentModel) {
  // Dirty drafts survive responsive/unexpected view replacement and remain in the leave gate.
  if (!model.listeners.size && !model.flush && !dirtyDocument(model) && !model.state.saving) {
    for (const [key, candidate] of documents) if (candidate === model) documents.delete(key)
  }
}
export function updateDocument(model: DocumentModel, change: Partial<DocumentState>) {
  if (change.content !== undefined && change.content !== model.state.content) {
    model.generation += 1
    change = { saveFailure: undefined, ...change }
  }
  model.state = { ...model.state, ...change }
  for (const listener of model.listeners) listener()
}
export async function reloadDocument(model: DocumentModel) {
  if (model.state.saving || !flushDocument(model)) return
  const generation = ++model.generation
  try {
    const result: TextDocumentSnapshot = await window.electronAPI.readTextDocument(model.target)
    if (generation !== model.generation) return
    if (dirtyDocument(model)) {
      if (result.version !== model.state.version) updateDocument(model, { conflict: true, error: 'conflict' })
      return
    }
    model.format = result.format
    updateDocument(model, { content: result.content, baseline: result.content, version: result.version, readOnly: result.readOnly, loading: false, error: result.reason ?? null, saveFailure: undefined, conflict: false })
  } catch (error) {
    if (generation === model.generation) updateDocument(model, { loading: false, readOnly: dirtyDocument(model) ? model.state.readOnly : true, error: String(error).includes('ENOENT') ? 'missing' : String(error) })
  }
}
export async function saveDocument(model: DocumentModel): Promise<boolean> {
  if (model.savePromise) { await model.savePromise; return saveDocument(model) }
  if (!flushDocument(model)) return false
  if (!dirtyDocument(model)) return true
  if (model.state.loading || model.state.readOnly) return false
  model.generation += 1
  const content = model.state.content
  const version = model.state.version
  updateDocument(model, { saving: true, error: null })
  const task = (async () => {
    try {
      const result = await window.electronAPI.saveTextDocument({ ...model.target, version, content, format: model.format })
      if (result.status !== 'saved') {
        updateDocument(model, { conflict: true, error: result.status })
        return false
      }
      updateDocument(model, { baseline: content, version: result.version, saveFailure: undefined, conflict: false })
      return true
    } catch (error) {
      if (dirtyDocument(model)) updateDocument(model, { saveFailure: { content, message: String(error) } })
      return false
    }
    finally { updateDocument(model, { saving: false }); model.savePromise = undefined }
  })()
  model.savePromise = task
  return task
}

/**
 * Resolves a conflict in favour of the draft: it replaces what is on disk now,
 * or recreates a deleted file. A write landing in between still conflicts.
 */
export async function keepDraft(model: DocumentModel): Promise<boolean> {
  if (!flushDocument(model)) return false
  let version = ''
  try {
    const current: TextDocumentSnapshot = await window.electronAPI.readTextDocument(model.target)
    if (current.readOnly) { updateDocument(model, { error: current.reason ?? 'readOnly' }); return false }
    version = current.version
    model.format = current.format
  } catch (error) {
    if (!String(error).includes('ENOENT')) { updateDocument(model, { error: String(error) }); return false }
  }
  if (!flushDocument(model)) return false
  updateDocument(model, { version, conflict: false, error: null })
  return saveDocument(model)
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
        updateDocument(model, { content: model.state.baseline })
        void reloadDocument(model)
      }
      releaseDocument(model)
    }
    return !hasDirtyDocuments()
  })().finally(() => { leavePromise = undefined })
  return leavePromise
}
export const hasDirtyDocuments = () => [...documents.values()].some(model => !flushDocument(model) || dirtyDocument(model) || model.state.saving)
