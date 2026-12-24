// input: Thumbnail requests for an unchanged and then overwritten file
// output: Cache headers and native thumbnail generation counts
// pos: Main-process thumbnail protocol regression tests

import { expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let handleThumbnail: (request: Request) => Promise<Response>
const toPNG = mock(() => Buffer.from('thumbnail'))
const image = { isEmpty: () => false, toPNG }
mock.module('electron', () => ({
  protocol: {
    handle(scheme: string, handler: typeof handleThumbnail) {
      if (scheme === 'thumbnail') handleThumbnail = handler
    },
  },
  nativeImage: {
    createThumbnailFromPath: async () => image,
    createFromPath: () => ({ ...image, resize: () => image }),
  },
}))
mock.module('../logger', () => ({ mainLog: console }))
mock.module('@craft-agent/shared/config', () => ({ loadStoredConfig: () => null }))
mock.module('@craft-agent/shared/workspaces', () => ({ isPathWithinProjectRoot: () => false }))

test('revalidates hits and misses while reusing PNGs until mtime changes', async () => {
  const { registerThumbnailHandler } = await import('../thumbnail-protocol')
  registerThumbnailHandler()
  const dir = mkdtempSync(join(tmpdir(), 'thumbnail-'))
  try {
    const path = join(dir, 'a #1.png')
    writeFileSync(path, 'old')
    const url = `thumbnail://thumb/${encodeURIComponent(path)}`
    async function check(version: number) {
      const response = await handleThumbnail(new Request(`${url}?mtime=${version}`))
      expect(response.headers.get('Cache-Control')).toBe('no-cache')
      expect(await response.text()).toBe('thumbnail')
    }
    await check(1)
    await check(1)
    expect(toPNG).toHaveBeenCalledTimes(1)

    writeFileSync(path, 'new')
    utimesSync(path, 100, 100)
    await check(2)
    expect(toPNG).toHaveBeenCalledTimes(2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
