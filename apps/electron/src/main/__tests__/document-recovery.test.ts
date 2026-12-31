// input: A temporary app-owned recovery directory
// output: Atomic recovery persistence, replacement, listing, and cleanup guarantees
// pos: Isolated filesystem contract for forced-termination document recovery

import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  deleteDocumentRecovery,
  getDocumentRecoveryId,
  listDocumentRecoveries,
  saveDocumentRecovery,
} from '../document-recovery'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('document recovery store', () => {
  it('keeps content in an app-owned directory and replaces one record per path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'storyflow-recovery-'))
    roots.push(root)
    const first = await saveDocumentRecovery(root, {
      path: '/project/第一章.md', content: '# 第一章\n\n合成稿件内容', version: 'v1', format: { bom: false, crlf: false },
    })
    await new Promise(resolve => setTimeout(resolve, 2))
    const second = await saveDocumentRecovery(root, {
      path: '/project/第一章.md', content: '# 第一章\n\n更新后的合成稿件内容', version: 'v2', format: { bom: false, crlf: false },
    })
    expect(second.id).toBe(first.id)
    expect(await listDocumentRecoveries(root)).toEqual([second])
    expect(existsSync('/project/第一章.md')).toBe(false)
    expect((await stat(root)).mode & 0o777).toBe(0o700)
    expect((await stat(join(root, `${first.id}.json`))).mode & 0o777).toBe(0o600)
    expect((await readFile(join(root, `${first.id}.json`), 'utf8'))).not.toContain('diagnostic')
  })

  it('ignores corrupt entries and deletes only the selected copy', async () => {
    const root = await mkdtemp(join(tmpdir(), 'storyflow-recovery-'))
    roots.push(root)
    const record = await saveDocumentRecovery(root, {
      path: '/project/a.md', content: 'a', version: 'v1', format: { bom: false, crlf: false },
    })
    await Bun.write(join(root, 'broken.json'), '{')
    const other = await saveDocumentRecovery(root, {
      path: '/project/b.md', content: 'b', version: 'v1', format: { bom: false, crlf: false },
    })
    expect(getDocumentRecoveryId('/project/a.md')).toBe(record.id)
    expect((await listDocumentRecoveries(root)).map(item => item.path).sort()).toEqual(['/project/a.md', '/project/b.md'])
    await deleteDocumentRecovery(root, record.id)
    expect((await listDocumentRecoveries(root)).map(item => item.path)).toEqual([other.path])
  })
})
