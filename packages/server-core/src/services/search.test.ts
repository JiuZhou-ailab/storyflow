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

  it('ignores matches inside thumbnails and inline image data', async () => {
    expect(await searchSessions('needle42', sessionsDir)).toEqual([])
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
