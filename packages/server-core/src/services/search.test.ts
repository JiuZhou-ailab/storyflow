// input: Temporary files searched with ripgrep and simulated split stdout chunks
// output: Regression proof for bounded conversation and document content hits
// pos: Runnable contract check for the shared full-text search engine

import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import * as childProcess from 'child_process'
import { EventEmitter } from 'events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHeadlessPlatform } from '../runtime/platform-headless'
import {
  SearchUnavailableError,
  searchSessions,
  searchWorkspaceDocuments,
  setSearchPlatform,
} from './search'

const workspaceRoot = mkdtempSync(join(tmpdir(), 'storyflow-search-'))
const sessionsDir = join(workspaceRoot, '.craft-agent', 'sessions')

setSearchPlatform(createHeadlessPlatform())

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true })
})

describe('session search with base64 data', () => {
  const sessionDir = join(sessionsDir, 'session-image')
  const thumbnailBase64 = 'abcd'.repeat(100) + 'Needle42'
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, 'session.jsonl'), [
    '{"type":"header"}',
    JSON.stringify({
      type: 'user',
      attachments: [{ type: 'image', thumbnailBase64 }],
      content: '查看这张星图',
    }),
    JSON.stringify({ type: 'user', content: '解释 base64 编码' }),
    JSON.stringify({ type: 'assistant', content: `data:image/png;base64,${thumbnailBase64}` }),
    JSON.stringify({ type: 'assistant', content: `data:image/png;charset=utf-8;base64,${thumbnailBase64}` }),
    JSON.stringify({ type: 'assistant', content: 'data:image/png;charset=utf-8;base64,Needle42' }),
    JSON.stringify({ type: 'assistant', content: `没有前缀的图片 ${thumbnailBase64}` }),
  ].join('\n'))

  it('finds the caption without returning the thumbnail in matchText', async () => {
    const [result] = await searchSessions('星图', sessionsDir)
    expect(result.matches[0].snippet).toBe('查看这张星图')
    expect(result.matches[0].matchText).not.toContain(thumbnailBase64)
  })

  it('keeps literal base64 in message text', async () => {
    const [result] = await searchSessions('base64 编码', sessionsDir)
    expect(result.matches[0].snippet).toBe('解释 base64 编码')
  })

  it('ignores matches inside thumbnails, data URIs with parameters and bare base64 runs', async () => {
    expect(await searchSessions('needle42', sessionsDir)).toEqual([])
    expect((await searchSessions('没有前缀的图片', sessionsDir))[0]?.matchCount).toBe(1)
  })
})

describe('workspace search service', () => {
  it('preserves a Chinese character split across ripgrep stdout chunks', async () => {
    const stdout = new EventEmitter()
    const child = Object.assign(new EventEmitter(), { stdout, stderr: new EventEmitter() })
    const event = Buffer.from(JSON.stringify({
      type: 'match',
      data: {
        path: { text: join(workspaceRoot, 'chapter.md') },
        line_number: 2,
        lines: { text: '黑曜石' },
      },
    }))
    const split = event.indexOf('曜') + 1
    const spawn = spyOn(childProcess, 'spawn').mockReturnValueOnce(child as unknown as childProcess.ChildProcess)
    try {
      const results = searchWorkspaceDocuments('曜', workspaceRoot)
      stdout.emit('data', event.subarray(0, split))
      stdout.emit('data', event.subarray(split))
      child.emit('close', 0)
      expect((await results)[0]?.matches).toEqual([{ lineNumber: 2, snippet: '黑曜石' }])
    } finally {
      spawn.mockRestore()
    }
  })

  it('finds real session and document content with navigable locators', async () => {
    const sessionDir = join(sessionsDir, 'session-visible')
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(join(sessionDir, 'session.jsonl'), [
      '{"type":"header"}',
      '{"id":"m1","type":"user","content":"The obsidian dragon waits."}',
    ].join('\n'))
    mkdirSync(join(workspaceRoot, 'manuscript'), { recursive: true })
    writeFileSync(join(workspaceRoot, 'manuscript', 'chapter-01.md'), 'The obsidian dragon wakes.\n')

    const [sessions, documents] = await Promise.all([
      searchSessions('obsidian dragon', sessionsDir),
      searchWorkspaceDocuments('obsidian dragon', workspaceRoot),
    ])

    expect(sessions[0]?.sessionId).toBe('session-visible')
    expect(sessions[0]?.matches[0]?.snippet).toContain('obsidian dragon')
    expect(documents[0]).toMatchObject({
      relativePath: 'manuscript/chapter-01.md',
      matches: [{ lineNumber: 1, snippet: 'The obsidian dragon wakes.' }],
    })
  })
})

// Stands in for the ripgrep process so timing and failure output can be controlled.
function fakeRipgrep() {
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  const child = Object.assign(new EventEmitter(), { stdout, stderr, kill: () => true })
  const spawn = spyOn(childProcess, 'spawn').mockReturnValueOnce(child as unknown as childProcess.ChildProcess)
  const hit = JSON.stringify({
    type: 'match',
    data: { path: { text: join(workspaceRoot, 'kept.md') }, line_number: 1, lines: { text: '保留' } },
  }) + '\n'
  return { child, stdout, stderr, spawn, hit, summary: '{"type":"summary","data":{}}\n' }
}

describe('files that change or fail during a document search', () => {
  const missing = `rg: ${join(workspaceRoot, 'autosave.tmp')}: No such file or directory (os error 2)\n`

  it('keeps existing hits when a file disappears mid-search', async () => {
    const rg = fakeRipgrep()
    try {
      const results = searchWorkspaceDocuments('保留', workspaceRoot, { onCoverage() {} })
      rg.stdout.emit('data', Buffer.from(rg.hit + rg.summary))
      rg.stderr.emit('data', Buffer.from(missing))
      rg.child.emit('close', 2)
      expect((await results).map(result => result.relativePath)).toEqual(['kept.md'])
      expect(rg.spawn).toHaveBeenCalledTimes(1)
    } finally {
      rg.spawn.mockRestore()
    }
  })

  it('still reports unfinished scans and other file errors, without diagnostics in the message', async () => {
    const debug = 'rg: DEBUG|ignore::walk|walk.rs:1: ignoring /private/draft.md: Ignore(Hidden)\n'
    const denied = 'rg: /locked.md: Permission denied (os error 13)\n'
    for (const [stdout, stderr] of [['', missing], ['{"type":"summary","data":{}}\n', missing + denied]] as const) {
      const rg = fakeRipgrep()
      try {
        const results = searchWorkspaceDocuments('保留', workspaceRoot, { onCoverage() {} })
        rg.stdout.emit('data', Buffer.from(rg.hit + stdout))
        rg.stderr.emit('data', Buffer.from(debug + stderr))
        rg.child.emit('close', 2)
        const error = await results.then(() => undefined, reason => reason)
        expect(error).toBeInstanceOf(SearchUnavailableError)
        expect(error.message).toContain('os error')
        expect(error.message).not.toContain('draft.md')
      } finally {
        rg.spawn.mockRestore()
      }
    }
  })

  it('decodes a skipped path split across stderr chunks', async () => {
    const rg = fakeRipgrep()
    try {
      const skipped: string[] = []
      const results = searchWorkspaceDocuments('保留', workspaceRoot, { onCoverage: (_, paths) => skipped.push(...paths) })
      const line = Buffer.from(`rg: DEBUG|ignore::walk|walk.rs:1: ignoring ${join(workspaceRoot, '长稿: 9 bytes.md')}: 2097153 bytes\n`)
      const split = line.indexOf('稿') + 1
      rg.stderr.emit('data', line.subarray(0, split))
      rg.stderr.emit('data', line.subarray(split))
      rg.child.emit('close', 1)
      expect(await results).toEqual([])
      expect(skipped).toEqual(['长稿: 9 bytes.md'])
    } finally {
      rg.spawn.mockRestore()
    }
  })
})

it('leaves tool output lines out of the ripgrep stream', async () => {
  const dir = join(sessionsDir, 'tool-heavy')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.jsonl'), [
    { type: 'header' },
    { type: 'tool', toolResult: '{"type":"user"} 白鹭' + 'x'.repeat(2 ** 20) },
    { type: 'user', content: '白鹭' },
  ].map(message => JSON.stringify(message)).join('\n'))
  const real = childProcess.spawn
  let bytes = 0
  const spawn = spyOn(childProcess, 'spawn').mockImplementation(((...args: Parameters<typeof real>) => {
    const child = real(...args)
    child.stdout?.on('data', (chunk: Buffer) => { bytes += chunk.length })
    return child
  }) as typeof real)
  try {
    expect((await searchSessions('白鹭', sessionsDir))[0]).toMatchObject({ sessionId: 'tool-heavy', matchCount: 1 })
    expect(bytes).toBeLessThan(10_000)
  } finally {
    spawn.mockRestore()
  }
})

describe('literal visible message search', () => {
  const dir = join(sessionsDir, 'dialogue')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.jsonl'), [
    { type: 'header' },
    { type: 'user', content: '他说"晚安"就离开，夏  夜' },
    ...Array.from({ length: 10 }, () => ({ type: 'assistant', isIntermediate: true, content: '林深' })),
    { type: 'assistant', content: '林深' },
    { type: 'user', content: '序'.repeat(220) + '苏白月亮月亮月亮' },
    { type: 'user', content: [{ type: 'text', text: '正文' }], metadata: '隐藏字段' },
  ].map(message => JSON.stringify(message)).join('\n'))

  for (const query of ['"晚安"', '夏  夜', '林深', '苏白', '正文']) {
    it(`returns the actual context for ${query}`, async () => {
      const [result] = await searchSessions(query, sessionsDir)
      expect(result?.matchCount).toBe(1)
      expect(result?.matches[0]?.snippet).toContain(query)
    })
  }

  it('counts occurrences only in message bodies', async () => {
    expect(await searchSessions('隐藏字段', sessionsDir)).toEqual([])
    expect((await searchSessions('月亮', sessionsDir))[0]?.matchCount).toBe(3)
  })
})

it('counts beyond the document snippet limit', async () => {
  writeFileSync(join(workspaceRoot, 'clouds.md'), '云朵\n'.repeat(7))
  const [result] = await searchWorkspaceDocuments('云朵', workspaceRoot)
  expect(result?.matchCount).toBe(7)
  expect(result?.matches).toHaveLength(3)
})

it('reports oversized paths and pages past 50 files in stable order', async () => {
  for (let i = 0; i < 51; i++) writeFileSync(join(workspaceRoot, `chapter-${i}.md`), '翻页')
  writeFileSync(join(workspaceRoot, 'large.md'), '翻页' + 'x'.repeat(2 ** 21))
  const skipped: string[] = []
  let total = 0
  const spawn = spyOn(childProcess, 'spawn')
  const first = await searchWorkspaceDocuments('翻页', workspaceRoot, {
    onCoverage: (count, paths) => { total = count; skipped.push(...paths) },
  })
  // The skipped list comes from the bundled rg's debug log; this run is what notices a format change.
  expect(spawn).toHaveBeenCalledTimes(1)
  spawn.mockRestore()
  expect(total).toBe(51)
  expect(skipped).toEqual(['large.md'])
  expect(first).toHaveLength(50)
  const last = await searchWorkspaceDocuments('翻页', workspaceRoot, { offset: 50 })
  expect(last).toHaveLength(1)
  expect(new Set([...first, ...last].map(hit => hit.path)).size).toBe(51)
})
