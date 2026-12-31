// input: Real extracted file-operation callbacks, controlled catalog state, and mocked native IO
// output: Regression checks for file creation/import, rename/move, deletion, and tree expansion
// pos: Tests useWritingWorkspaceState without loading desktop providers or a Chromium process
import { expect, it, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import ts from 'typescript'
import * as model from '../workspace-file-tree-model'
import * as tabs from '@/lib/writing-workspace'

const source = readFileSync(new URL('../useWritingWorkspaceState.ts', import.meta.url), 'utf8')
function handlers(context: Record<string, unknown>) {
  const file = ts.createSourceFile('hook.ts', source, ts.ScriptTarget.Latest, true)
  const parts: string[] = []
  file.forEachChild(node => {
    if (!ts.isFunctionDeclaration(node)) return
    if (node.name?.text !== 'useWritingWorkspaceState') parts.push(node.getText(file))
    else node.body?.forEachChild(statement => {
      if (!ts.isVariableStatement(statement)) return
      const declaration = statement.declarationList.declarations[0]!
      if (ts.isIdentifier(declaration.name) && /^(handle|openWorkspace|expandWorkspace)/.test(declaration.name.text)) parts.push(statement.getText(file))
    })
  })
  const js = ts.transpileModule(parts.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function(...Object.keys(context), `${js}; return { openWorkspaceCreateEntryDialog, handleSubmitWorkspaceCreateEntry, handleImportNovelFiles, handleMoveNovelWorkspaceEntry, handleRenameNovelWorkspaceEntry, handleDeleteNovelWorkspaceEntry, handleWorkspaceTreeExpandedChange }`)(...Object.values(context))
}
const file = (path: string) => ({ path: `/root/${path}`, relativePath: path })
const node = (path: string, type: 'file' | 'directory' = 'file') => ({ ...file(path), id: path, name: path.split('/').at(-1)!, type, fileCount: 0 })
function harness() {
  const state = { files: [file('a.md')], directories: ['folder'], expanded: new Set(['writing:folder:folder']), tabs: { workspaceRoot: '/root', paths: ['/root/a.md'], activePath: '/root/a.md' }, target: null as any, value: '', busy: false }
  const updates: string[] = []
  const openedCreatedDocuments: string[] = []
  const set = (key: keyof typeof state) => (value: any) => { (state as any)[key] = typeof value === 'function' ? value(state[key]) : value }
  const error = mock(), success = mock()
  const api = {
    createDirectory: mock(async (_path: string) => { updates.push('mkdir') }),
    createFile: mock(async (_path: string, _content: string): Promise<'created' | 'exists'> => {
      updates.push('create')
      return 'created'
    }),
    openFileDialog: mock(async () => ['/import/b.md']),
    readUserAttachment: mock(async (): Promise<{ manuscriptText: string } | { error: string }> => ({ manuscriptText: 'imported' })),
    moveWorkspaceEntry: mock(async () => ({ sourcePath: '/root/a.md', destinationPath: '/root/b.md' })),
    deleteWorkspaceEntry: mock(async () => {}),
  }
  const context: Record<string, any> = {
    ...model, ...tabs, React: { createElement, useCallback: (fn: unknown) => fn },
    activeWorkspaceId: 'project', novelWorkspaceRoot: '/root', novelWorkspaceFiles: state.files,
    novelWorkspaceDirectories: state.directories, expandedFolders: state.expanded, selectedNovelFilePath: '/root/a.md',
    setNovelWorkspaceFiles: set('files'), setNovelWorkspaceDirectories: set('directories'), setExpandedFolders: set('expanded'), setNovelDocumentTabs: set('tabs'),
    workspaceCreateEntryTarget: { kind: 'file', parentRelativePath: 'folder' }, workspaceCreateEntryValue: 'b.md',
    setWorkspaceCreateEntryTarget: set('target'), setWorkspaceCreateEntryValue: set('value'), setWorkspaceCreatingEntry: set('busy'),
    ensureNovelDocumentSavedRef: { current: mock(async () => true) }, isCurrentNovelDocumentDirty: () => false,
    invalidateNovelWorkspaceCatalogRequests: mock(() => {}), refreshNovelWorkspaceFilesAfterMutation: mock(async () => { updates.push('refresh'); return true }),
    workspaceFileTreeRef: { current: { open: mock() } }, requestAnimationFrame: (fn: () => void) => fn(),
    window: { electronAPI: api, confirm: () => true }, toast: { error, success },
    navigate: mock(), routes: { view: { writing: () => 'writing' } }, t: (key: string) => key,
    console: { error() {} },
    onCreatedDocumentOpened: (path: string) => { openedCreatedDocuments.push(path) },
  }
  return { context, state, api, error, success, updates, openedCreatedDocuments, get actions() { return handlers(context) } }
}
it('creates a file only after saving and refreshes before selecting it', async () => {
  const h = harness(); await h.actions.handleSubmitWorkspaceCreateEntry()
  expect(h.updates).toEqual(['create', 'refresh'])
  expect(h.api.createFile.mock.calls).toEqual([['/root/folder/b.md', '# b\n\n']])
  expect(h.state.tabs.activePath).toBe('/root/folder/b.md')
  expect(h.openedCreatedDocuments).toEqual(['/root/folder/b.md'])
  expect(h.state.busy).toBe(false)
  expect(h.state.target).toBeNull()
})
it('rejects invalid/colliding names without IO', async () => {
  const h = harness(); h.context.workspaceCreateEntryValue = '../bad.md'
  await h.actions.handleSubmitWorkspaceCreateEntry()
  h.context.workspaceCreateEntryTarget.parentRelativePath = ''; h.context.workspaceCreateEntryValue = 'A.md'
  await h.actions.handleSubmitWorkspaceCreateEntry()
  expect(h.api.createFile).not.toHaveBeenCalled()
  expect(h.error).toHaveBeenCalledTimes(2)
})
it('a cancelled save prevents creation while folders do not require a save', async () => {
  const h = harness(); h.context.ensureNovelDocumentSavedRef.current = async () => false
  await h.actions.handleSubmitWorkspaceCreateEntry()
  expect(h.api.createDirectory).not.toHaveBeenCalled()
  h.context.workspaceCreateEntryTarget.kind = 'directory'
  await h.actions.handleSubmitWorkspaceCreateEntry()
  expect(h.api.createDirectory).toHaveBeenCalledTimes(1)
  expect(h.api.createFile).not.toHaveBeenCalled()
  expect(h.state.tabs.activePath).toBe('/root/a.md')
})
it('failed creation preserves the dialog draft and clears busy', async () => {
  const h = harness(); h.state.target = h.context.workspaceCreateEntryTarget
  h.api.createFile.mockRejectedValueOnce(new Error('disk full'))
  await h.actions.handleSubmitWorkspaceCreateEntry()
  expect(h.state.target).not.toBeNull()
  expect(h.state.busy).toBe(false)
  expect(h.error).toHaveBeenCalled()
  expect(h.context.refreshNovelWorkspaceFilesAfterMutation).not.toHaveBeenCalled()
})
it('shows a duplicate-name error and keeps the create dialog open when the Host finds a collision', async () => {
  const h = harness()
  h.state.target = h.context.workspaceCreateEntryTarget
  h.state.value = h.context.workspaceCreateEntryValue
  h.api.createFile.mockResolvedValueOnce('exists')
  await h.actions.handleSubmitWorkspaceCreateEntry()
  expect(h.error.mock.calls).toEqual([['writing.createFile.exists']])
  expect(h.state.target).toBe(h.context.workspaceCreateEntryTarget)
  expect(h.state.value).toBe('b.md')
  expect(h.state.busy).toBe(false)
  expect(h.state.tabs.activePath).toBe('/root/a.md')
  expect(h.updates).toEqual([])
})
it('imports text through the authorized attachment API then selects the last file', async () => {
  const h = harness(); await h.actions.handleImportNovelFiles('folder')
  expect(h.api.openFileDialog).toHaveBeenCalledWith('manuscript')
  expect(h.api.readUserAttachment).toHaveBeenCalledWith('/import/b.md', 'manuscript')
  expect(h.api.createFile.mock.calls).toEqual([['/root/folder/b.md', 'imported']])
  expect(h.state.tabs.activePath).toBe('/root/folder/b.md')
  expect(h.openedCreatedDocuments).toEqual(['/root/folder/b.md'])
})
it('reports an on-disk import collision and continues importing the other files', async () => {
  const h = harness()
  h.api.openFileDialog.mockResolvedValueOnce(['/import/b.md', '/import/c.md'])
  h.api.createFile.mockResolvedValueOnce('exists')
  await h.actions.handleImportNovelFiles('folder')
  expect(h.error.mock.calls[0]?.[0].props.children).toContain('b.md — writing.createFile.exists')
  expect(h.success.mock.calls).toEqual([['writing.importFile.success']])
  expect(h.api.createFile.mock.calls).toEqual([
    ['/root/folder/b.md', 'imported'],
    ['/root/folder/c.md', 'imported'],
  ])
  expect(h.state.tabs.activePath).toBe('/root/folder/c.md')
})
it('renames using the parent directory and remaps open tabs after confirmed IO', async () => {
  const h = harness(); await h.actions.handleRenameNovelWorkspaceEntry(node('a.md'), 'b.md')
  expect(h.state.files).toEqual([file('b.md')])
  expect(h.state.tabs.activePath).toBe('/root/b.md')
  expect(h.context.invalidateNovelWorkspaceCatalogRequests).toHaveBeenCalledTimes(1)
})
it('dirty documents block moves and deletions', async () => {
  const h = harness(); h.context.isCurrentNovelDocumentDirty = () => true
  await h.actions.handleRenameNovelWorkspaceEntry(node('a.md'), 'b.md')
  await h.actions.handleDeleteNovelWorkspaceEntry(node('a.md'))
  expect(h.api.moveWorkspaceEntry).not.toHaveBeenCalled()
  expect(h.api.deleteWorkspaceEntry).not.toHaveBeenCalled()
})
it('deletion updates catalog and tabs only after confirmation and successful IO', async () => {
  const h = harness(); h.context.window.confirm = () => false
  await h.actions.handleDeleteNovelWorkspaceEntry(node('a.md'))
  expect(h.api.deleteWorkspaceEntry).not.toHaveBeenCalled()
  h.context.window.confirm = () => true
  h.api.deleteWorkspaceEntry.mockRejectedValueOnce(new Error('denied'))
  await h.actions.handleDeleteNovelWorkspaceEntry(node('a.md'))
  expect(h.state.files).toEqual([file('a.md')])
  await h.actions.handleDeleteNovelWorkspaceEntry(node('a.md'))
  expect(h.state.files).toEqual([])
  expect(h.state.tabs.paths).toEqual([])
})
it('expansion updates are idempotent and new dialogs clear prior drafts', () => {
  const h = harness(), original = h.state.expanded
  h.actions.handleWorkspaceTreeExpandedChange('writing:folder:folder', true)
  expect(h.state.expanded).toBe(original)
  h.actions.handleWorkspaceTreeExpandedChange('writing:folder:folder', false)
  expect(h.state.expanded.size).toBe(0)
  h.state.value = 'old'; h.actions.openWorkspaceCreateEntryDialog({ kind: 'file', parentRelativePath: '' })
  expect(h.state.value).toBe('')
  expect(h.state.target.kind).toBe('file')
})
it('names every rejected import without writing any failed file', async () => {
  const h = harness()
  h.api.openFileDialog.mockResolvedValueOnce(['C:\\in\\word.docx', '/in/a.md', '/in/old.txt', '/in/big.md', '/in/gone.txt'])
  h.api.readUserAttachment.mockResolvedValueOnce({ error: 'encoding' })
    .mockResolvedValueOnce({ error: 'tooLarge' }).mockRejectedValueOnce(new Error('IO'))
  await h.actions.handleImportNovelFiles('')
  expect(h.api.createFile).not.toHaveBeenCalled()
  expect(h.success).not.toHaveBeenCalled()
  expect(h.error.mock.calls[0]?.[0].props.children).toBe([
    'word.docx — writing.importFile.unsupported',
    'a.md — writing.createFile.exists',
    'old.txt — writing.importFile.encoding',
    'big.md — writing.importFile.tooLarge',
    'gone.txt — writing.importFile.failed',
  ].join('\n'))
})

it('does not write a chat preview returned by an older host', async () => {
  const h = harness()
  h.context.window.electronAPI.readUserAttachment = async () => ({ text: 'preview' })
  await h.actions.handleImportNovelFiles('')
  expect(h.api.createFile).not.toHaveBeenCalled()
  expect(h.error.mock.calls[0]?.[0].props.children).toBe('b.md — writing.importFile.failed')
})

it('does nothing when the import picker is cancelled', async () => {
  const h = harness()
  h.api.openFileDialog.mockResolvedValueOnce([])
  await h.actions.handleImportNovelFiles('')
  expect(h.api.readUserAttachment).not.toHaveBeenCalled()
  expect(h.error).not.toHaveBeenCalled()
  expect(h.success).not.toHaveBeenCalled()
})

for (const [reason, description] of [
  ['EACCES', 'textDocument.permission'], ['ENOSPC', 'textDocument.diskFull'],
  ['EINVAL', 'writing.createFile.invalidName'], ['Unknown volume', 'Unknown volume'],
]) {
  it(`explains creation failure for ${reason}`, async () => {
    const h = harness()
    h.api.createFile.mockRejectedValueOnce(new Error(reason))
    await h.actions.handleSubmitWorkspaceCreateEntry()
    expect(h.error).toHaveBeenCalledWith('writing.createFile.failed', { description })
  })
}
