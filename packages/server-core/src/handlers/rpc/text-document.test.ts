// input: Registered file RPC and real project files
// output: Versioned text read/save, conflict and recreate acceptance
// pos: Filesystem RPC seam for interactive text editing
import { test, expect } from 'bun:test'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RpcServer, HandlerFn, RequestContext } from '../../transport'
import type { HandlerDeps } from '../handler-deps'
import { registerFilesHandlers } from './files'

test('editing rejects unsupported characters and reopens saved UTF-8 with BOM and CRLF', async () => {
  const root = await mkdtemp(join(tmpdir(), 'text-document-'))
  try {
    const handlers = new Map<string, HandlerFn>()
    const server = { handle: (key: string, fn: HandlerFn) => handlers.set(key, fn) } as unknown as RpcServer
    const deps = {
      resolveRuntimeWorkspaceById: () => ({ id: 'project', rootPath: root }),
      sessionManager: { withProjectLifecycle: async (_: string, fn: () => Promise<unknown>) => fn() },
      platform: { logger: { info() {}, debug() {}, error() {}, warn() {} } },
    } as unknown as HandlerDeps
    registerFilesHandlers(server, deps)
    const ctx = { workspaceId: 'project', clientId: 'test', webContentsId: null } as RequestContext
    const path = join(root, 'document.json')
    await writeFile(path, '\uFEFF{ invalid\r\n')
    const read = handlers.get('file:readDocument')!
    const save = handlers.get('file:saveDocument')!
    expect(read).toBeDefined()
    const initial = await read(ctx, { path })
    expect(initial.content).toBe('{ invalid\n')
    await expect(save(ctx, { path, version: initial.version, content: '{ invalid\f\n' }))
      .rejects.toThrow('Remove the unsupported control character U+000C before saving.')
    expect(await readFile(path, 'utf8')).toBe('\uFEFF{ invalid\r\n')

    const content = '{\t已编辑\n'
    const saved = await save(ctx, { path, version: initial.version, content })
    expect(saved.status).toBe('saved')
    expect(await readFile(path, 'utf8')).toBe('\uFEFF{\t已编辑\r\n')
    expect(await read(ctx, { path })).toMatchObject({ content, version: saved.version, readOnly: false })
    const conflict = await save(ctx, { path, version: initial.version, content: 'stale' })
    expect(conflict.status).toBe('conflict')
    expect(await readFile(path, 'utf8')).toBe('\uFEFF{\t已编辑\r\n')
    expect((await save(ctx, { path, version: saved.version, content })).status).toBe('saved')
    await writeFile(path, 'mixed\r\nlines\n')
    expect(await read(ctx, { path })).toMatchObject({ readOnly: true, content: 'mixed\nlines\n', reason: 'Mixed or unsupported line endings' })
    await writeFile(path, Buffer.from([0xb4, 0xba, 0xb7, 0xe7])) // 春风 in GBK
    expect(await read(ctx, { path })).toMatchObject({ readOnly: true, reason: 'Unsupported text encoding' })

    const large = 'a'.repeat(65535) + '春风' + 'b'.repeat(65530) + '\r\n' + '章'.repeat(1750000)
    await writeFile(path, large)
    let lastPage = 0
    let preview = ''
    for (let page = 0; ; page++) {
      const result = await read(ctx, { path, page })
      expect(result.readOnly).toBe(true)
      expect(result.page.index).toBe(page)
      expect(result.content.length).toBeLessThan(65540)
      lastPage = page
      preview += result.content
      if (page + 1 === result.page.count) break
    }
    expect(preview === large.replace('\r\n', '\n')).toBe(true)
    await expect(save(ctx, { path, version: '', content: 'replacement' })).rejects.toThrow('5 MB')
    await writeFile(path, 'a'.repeat(5 * 1024 * 1024) + '尾页')
    expect(await read(ctx, { path, page: lastPage })).toMatchObject({
      readOnly: true, page: { index: 80, count: 81 }, content: '尾页',
    })
    await expect(read(ctx, { path, page: -1 })).rejects.toThrow()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('conversation editing cannot write originals, sibling sessions or symlinks, and recreating a deleted file is exclusive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-edit-'))
  try {
    const { mkdir, symlink } = await import('node:fs/promises')
    const session = join(root, 'session-a')
    await mkdir(join(session, 'work'), { recursive: true })
    await mkdir(join(session, 'attachments'))
    const path = join(session, 'work', 'draft.txt')
    const original = join(session, 'attachments', 'source.txt')
    await writeFile(path, 'draft')
    await writeFile(original, 'original')
    await writeFile(join(session, 'session.jsonl'), JSON.stringify({ id: 'session-a' }) + '\n' + JSON.stringify({ type: 'user', attachments: [{ name: 'source.txt', storedPath: original }] }) + '\n')
    const handlers = new Map<string, HandlerFn>()
    const server = { handle: (key: string, fn: HandlerFn) => handlers.set(key, fn) } as unknown as RpcServer
    const deps = {
      resolveRuntimeWorkspaceById: () => ({ id: '__storyflow_free__', rootPath: root }),
      sessionManager: {
        getSessions: () => [{ id: 'session-a' }],
        withSessionPathOperation: async (_: string, fn: (path: string) => Promise<unknown>) => fn(session),
      },
      platform: { logger: { info() {}, debug() {}, error() {}, warn() {} } },
    } as unknown as HandlerDeps
    registerFilesHandlers(server, deps)
    const ctx = { workspaceId: '__storyflow_free__', clientId: 'test', webContentsId: null } as RequestContext
    const read = handlers.get('file:readDocument')!
    const save = handlers.get('file:saveDocument')!
    const target = { path, sessionId: 'session-a' }
    const initial = await read(ctx, target)
    expect((await read(ctx, { ...target, path: original })).readOnly).toBe(true)
    await expect(save(ctx, { ...target, path: original, version: initial.version, content: 'changed' })).rejects.toThrow('immutable')
    await expect(read(ctx, { ...target, sessionId: 'sibling' })).rejects.toThrow('outside')
    await expect(save(ctx, { ...target, path: join(session, 'session.jsonl'), version: '', content: 'changed' })).rejects.toThrow()
    await symlink(original, join(session, 'work', 'link.txt'))
    await expect(read(ctx, { ...target, path: join(session, 'work', 'link.txt') })).rejects.toThrow()
    const outcomes = await Promise.all(['one', 'two'].map(content => save(ctx, { ...target, version: initial.version, content })))
    expect(outcomes.map(outcome => outcome.status).sort()).toEqual(['conflict', 'saved'])
    expect(await readFile(original, 'utf8')).toBe('original')
    await rm(path)
    expect((await save(ctx, { ...target, version: initial.version, content: 'resurrect' })).status).toBe('missing')
    expect((await save(ctx, { ...target, version: '', content: 'retained', format: initial.format })).status).toBe('saved')
    expect(await readFile(path, 'utf8')).toBe('retained')
    expect((await save(ctx, { ...target, version: '', content: 'overwrite' })).status).toBe('conflict')
    expect(await readFile(path, 'utf8')).toBe('retained')
  } finally { await rm(root, { recursive: true, force: true }) }
})
