// input: Session file RPC requests against large session directories
// output: Regression coverage for bounded session file tree responses
// pos: Protects the session info file tree from unbounded filesystem scans

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import * as fsPromises from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { RPC_CHANNELS, type SessionFile, type SessionFileTree } from '@craft-agent/shared/protocol'
import type { HandlerFn, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { cleanupSessionFileWatchForClient, registerSessionsHandlers } from './sessions'

function countSessionFiles(files: SessionFile[]): number {
  let count = 0
  for (const file of files) {
    count += 1
    if (file.children) count += countSessionFiles(file.children)
  }
  return count
}

function createHarness(sessionPath: string) {
  const handlers = new Map<string, HandlerFn>()
  const events: string[] = []
  const eventWaiters = new Map<string, Set<() => void>>()
  const server: RpcServer = {
    handle(channel, handler) {
      handlers.set(channel, handler)
    },
    push(channel) {
      events.push(channel)
      for (const resolve of eventWaiters.get(channel) ?? []) resolve()
      eventWaiters.delete(channel)
    },
    async invokeClient() {
      return undefined
    },
  }

  const deps: HandlerDeps = {
    sessionManager: {
      getSessionPath: (sessionId: string) => sessionId === 'session-1' ? sessionPath : null,
      withSessionPathOperation: async <T>(
        sessionId: string,
        work: (sessionPath: string) => Promise<T> | T,
      ): Promise<T> => {
        if (sessionId !== 'session-1') throw new Error('Session not found')
        return work(sessionPath)
      },
    } as unknown as HandlerDeps['sessionManager'],
    oauthFlowStore: {} as HandlerDeps['oauthFlowStore'],
    platform: {
      appRootPath: '/',
      resourcesPath: '/',
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: true,
      logger: {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
      },
      imageProcessor: {
        getMetadata: async () => null,
        process: async () => Buffer.from(''),
      },
    },
  }

  registerSessionsHandlers(server, deps)

  const getFiles = handlers.get(RPC_CHANNELS.sessions.GET_FILES)
  if (!getFiles) throw new Error('sessions get files handler not registered')

  function waitForEvent(channel: string, timeoutMs = 15000): Promise<void> {
    if (events.includes(channel)) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const waiters = eventWaiters.get(channel) ?? new Set<() => void>()
      const timer = setTimeout(() => {
        waiters.delete(onEvent)
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${channel}`))
      }, timeoutMs)
      const onEvent = () => {
        clearTimeout(timer)
        resolve()
      }
      waiters.add(onEvent)
      eventWaiters.set(channel, waiters)
    })
  }

  return { getFiles, handlers, events, waitForEvent }
}

describe('sessions file tree RPC', () => {
  let tempRoot = ''

  afterEach(() => {
    cleanupSessionFileWatchForClient('client-1')
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
    tempRoot = ''
  })

  it('distinguishes missing/corrupt metadata from empty content and reports truncation', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'craft-conversation-limits-'))
    const { getFiles } = createHarness(tempRoot)
    const query = () => getFiles({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'session-1', 'conversation')
    await expect(query()).rejects.toThrow()
    writeFileSync(join(tempRoot, 'session.jsonl'), JSON.stringify({ id: 'session-1' }) + '\n')
    expect(await query()).toEqual({ groups: [], truncated: false })
    mkdirSync(join(tempRoot, 'work'))
    for (let i = 0; i < 501; i++) writeFileSync(join(tempRoot, 'work', `${i}.txt`), 'test')
    const result = await query()
    expect(result.truncated).toBe(true)
    expect(result.groups[0].files.length).toBe(500)
    writeFileSync(join(tempRoot, 'session.jsonl'), '{invalid')
    await expect(query()).rejects.toThrow()
  })

  it('accepts persisted null attachment sentinels without hiding files or accepting malformed metadata', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'craft-conversation-null-attachments-'))
    mkdirSync(join(tempRoot, 'work'))
    mkdirSync(join(tempRoot, 'attachments'))
    writeFileSync(join(tempRoot, 'work/report.txt'), 'report')
    const original = join(tempRoot, 'attachments/source.txt')
    writeFileSync(original, 'original')
    const attachment = { name: 'source.txt', storedPath: original }
    const { getFiles } = createHarness(tempRoot)
    const query = () => getFiles({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'session-1', 'conversation')
    const persist = (attachments: unknown) => writeFileSync(join(tempRoot, 'session.jsonl'), [
      { id: 'session-1' },
      { type: 'user', attachments },
    ].map(record => JSON.stringify(record)).join('\n') + '\n')
    for (const attachments of [undefined, null, [], [null], [null, attachment, null]]) {
      persist(attachments)
      const result = await query()
      expect(result.groups[0].files[0].name).toBe('report.txt')
      expect(result.groups.find((group: { kind: string }) => group.kind === 'attachments')?.files.map((file: { path: string }) => file.path) ?? [])
        .toEqual(Array.isArray(attachments) && attachments.includes(attachment) ? [original] : [])
    }
    for (const malformed of [{}, 'invalid', false, 0, [false], [{ name: 'missing original' }]]) {
      persist(malformed)
      await expect(query()).rejects.toThrow()
    }
    expect(readFileSync(original, 'utf8')).toBe('original')
  })

  it('keeps independent file consumers subscribed and reports persisted attachment changes', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'craft-conversation-watch-'))
    const { handlers, events, waitForEvent } = createHarness(tempRoot)
    const ctx = { clientId: 'client-1', workspaceId: null, webContentsId: null }
    const watch = handlers.get(RPC_CHANNELS.sessions.WATCH_FILES)!
    const unwatch = handlers.get(RPC_CHANNELS.sessions.UNWATCH_FILES)!
    await watch(ctx, 'session-1', 'conversation-sidebar')
    await watch(ctx, 'session-1')
    await unwatch(ctx)
    writeFileSync(join(tempRoot, 'session.jsonl'), JSON.stringify({ id: 'session-1' }) + '\n')
    await waitForEvent(RPC_CHANNELS.sessions.FILES_CHANGED)
    await unwatch(ctx, 'conversation-sidebar')
    events.length = 0
    writeFileSync(join(tempRoot, 'session.jsonl'), '{}\n')
    await Bun.sleep(650)
    expect(events).toEqual([])
  })

  it('rejects originals outside attachment storage and never scans a substituted work root', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'craft-conversation-boundary-'))
    mkdirSync(join(tempRoot, 'attachments'))
    mkdirSync(join(tempRoot, 'plans'))
    writeFileSync(join(tempRoot, 'plans', 'private.txt'), 'internal')
    symlinkSync(join(tempRoot, 'plans'), join(tempRoot, 'work'))
    const transcript = join(tempRoot, 'session.jsonl')
    writeFileSync(transcript, JSON.stringify({ id: 'session-1' }) + '\n')
    const query = () => createHarness(tempRoot).getFiles({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'session-1', 'conversation')
    expect(await query()).toEqual({ groups: [], truncated: false })
    writeFileSync(transcript, [
      { id: 'session-1' },
      { type: 'user', attachments: [{ name: '伪装附件', storedPath: join(tempRoot, 'plans/private.txt') }] },
    ].map(value => JSON.stringify(value)).join('\n') + '\n')
    await expect(query()).rejects.toThrow()
  })

  it('lists only conversation work, downloads and sent originals, without following links', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'craft-conversation-files-'))
    for (const directory of ['work', 'downloads', 'attachments', 'plans']) mkdirSync(join(tempRoot, directory))
    for (const file of ['work/report.md', 'work/.cache', 'downloads/chart.png', 'attachments/original.pdf', 'attachments/draft.pdf', 'attachments/converted.md', 'plans/internal.md']) {
      writeFileSync(join(tempRoot, file), file)
    }
    symlinkSync(join(tempRoot, 'plans'), join(tempRoot, 'work', 'outside'))
    const attachment = { name: '材料.pdf', storedPath: join(tempRoot, 'attachments/original.pdf') }
    writeFileSync(join(tempRoot, 'session.jsonl'), [
      { id: 'session-1' },
      { type: 'user', attachments: [attachment, { name: '丢失.pdf', storedPath: join(tempRoot, 'attachments/missing.pdf') }] },
      { type: 'user', attachments: [attachment] },
    ].map(value => JSON.stringify(value)).join('\n') + '\n')
    const before = readFileSync(attachment.storedPath)
    const result = await createHarness(tempRoot).getFiles({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'session-1', 'conversation')
    expect(result).toMatchObject({
      truncated: false,
      groups: [
        { kind: 'work', files: [{ name: 'report.md' }] },
        { kind: 'downloads', files: [{ name: 'chart.png' }] },
        { kind: 'attachments', files: [{ name: '材料.pdf', readOnly: true }, { name: '丢失.pdf', unavailable: true }] },
      ],
    })
    expect(result.groups.map((group: { files: unknown[] }) => group.files.length)).toEqual([1, 1, 2])
    expect(readFileSync(attachment.storedPath)).toEqual(before)
  })

  it('skips files and subdirectories deleted between enumeration and lookup', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'craft-session-race-'))
    const disappearing = join(tempRoot, 'temp.txt')
    const disappearingDir = join(tempRoot, 'temp')
    mkdirSync(disappearingDir)
    writeFileSync(disappearing, 'temporary')
    writeFileSync(join(tempRoot, 'a.txt'), 'before')
    writeFileSync(join(tempRoot, 'z.txt'), 'after')

    const opendir = fsPromises.opendir
    const scan = spyOn(fsPromises, 'opendir').mockImplementation((async (...args: Parameters<typeof opendir>) => {
      const directory = await opendir(...args)
      if (args[0] === tempRoot) {
        rmSync(disappearing)
        rmSync(disappearingDir, { recursive: true })
      }
      return directory
    }) as typeof opendir)
    try {
      const { getFiles } = createHarness(tempRoot)
      const files = await getFiles({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'session-1') as SessionFile[]
      expect(scan).toHaveBeenCalled()
      expect(files.map(file => file.name).sort()).toEqual(['a.txt', 'z.txt'])
    } finally {
      scan.mockRestore()
    }
  })

  it('returns the current mtime for same-size thumbnail replacements', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'craft-session-thumbnail-'))
    const path = join(tempRoot, 'preview.png')
    const { getFiles } = createHarness(tempRoot)
    const ctx = { clientId: 'client-1', workspaceId: null, webContentsId: null }
    for (const [content, time] of [['old', 100], ['new', 200]] as const) {
      writeFileSync(path, content)
      await fsPromises.utimes(path, time, time)
      const tree = await getFiles(ctx, 'session-1', 'tree') as SessionFileTree
      expect(tree.files[0]?.modifiedAt).toBe(time * 1000)
    }
  })

  it('rejects failed tree reads and distinguishes a missing root from an empty tree', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'craft-session-errors-'))
    const { getFiles } = createHarness(tempRoot)
    const query = () => getFiles({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'session-1', 'tree')
    expect(await query()).toEqual({ files: [], truncated: false })
    const loop = join(tempRoot, 'loop')
    symlinkSync(loop, loop)
    await expect(query()).rejects.toMatchObject({ code: 'ELOOP' })
    rmSync(tempRoot, { recursive: true })
    await expect(query()).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not stat entries beyond the shared 500-entry budget', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'craft-session-bounded-scan-'))
    for (let i = 0; i < 2000; i += 1) writeFileSync(join(tempRoot, `file-${i}.txt`), 'x')

    const stat = fsPromises.stat
    const stats = spyOn(fsPromises, 'stat').mockImplementation(stat)
    try {
      const { getFiles } = createHarness(tempRoot)
      const result = await getFiles({ clientId: 'client-1', workspaceId: null, webContentsId: null }, 'session-1', 'tree') as SessionFileTree
      expect(result.files).toHaveLength(500)
      expect(result.truncated).toBe(true)
      expect(stats).toHaveBeenCalledTimes(500)
    } finally {
      stats.mockRestore()
    }
  })

  it('reports truncation only beyond 500 entries and preserves the legacy array', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'craft-session-files-'))
    for (let i = 0; i < 500; i += 1) {
      writeFileSync(join(tempRoot, `file-${String(i).padStart(3, '0')}.txt`), 'x')
    }
    writeFileSync(join(tempRoot, 'session.jsonl'), '{}')
    writeFileSync(join(tempRoot, '.hidden'), 'internal')

    const { getFiles } = createHarness(tempRoot)
    const ctx = { clientId: 'client-1', workspaceId: null, webContentsId: null }
    const complete = await getFiles(ctx, 'session-1', 'tree')
    expect(complete.truncated).toBe(false)
    expect(complete.files).toHaveLength(500)
    writeFileSync(join(tempRoot, 'file-500.txt'), 'x')
    const files = await getFiles(ctx, 'session-1') as SessionFile[]
    expect(await getFiles(ctx, 'session-1', 'tree')).toEqual({ files, truncated: true })

    expect(countSessionFiles(files)).toBe(500)
    expect(files[0]?.name).toBe('file-000.txt')
    expect(files.every(file => /^file-\d{3}\.txt$/.test(file.name))).toBe(true)
  })
})
