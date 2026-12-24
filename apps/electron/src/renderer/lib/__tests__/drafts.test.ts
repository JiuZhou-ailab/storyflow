import { describe, expect, it } from 'bun:test'
import type { FileAttachment } from '@craft-agent/shared/protocol'
import {
  CONTENT_PERSIST_CAP,
  canRestoreWithoutPrompt,
  loadDraftFiles,
  seedDraftFiles,
  attachmentFromContentRef,
  isAbsolutePath,
  toDraftRef,
} from '../drafts'

function makeAttachment(overrides: Partial<FileAttachment> = {}): FileAttachment {
  return {
    type: 'image',
    path: '/tmp/foo.png',
    name: 'foo.png',
    mimeType: 'image/png',
    size: 4,
    base64: 'AAAA',
    thumbnailBase64: 'TTTT',
    ...overrides,
  }
}

describe('isAbsolutePath', () => {
  it('accepts POSIX absolute paths', () => {
    expect(isAbsolutePath('/tmp/foo.png')).toBe(true)
    expect(isAbsolutePath('/Users/me/a.txt')).toBe(true)
  })

  it('accepts Windows drive-letter paths', () => {
    expect(isAbsolutePath('C:\\Users\\me\\a.txt')).toBe(true)
    expect(isAbsolutePath('D:/data/file.pdf')).toBe(true)
  })

  it('rejects filename-only / relative / empty paths', () => {
    expect(isAbsolutePath('image.png')).toBe(false)
    expect(isAbsolutePath('./image.png')).toBe(false)
    expect(isAbsolutePath('foo/bar.txt')).toBe(false)
    expect(isAbsolutePath('')).toBe(false)
  })
})

describe('toDraftRef', () => {
  it('emits path-only ref for attachments with absolute paths (Track P)', () => {
    const ref = toDraftRef(makeAttachment({ path: '/Users/me/pic.png', name: 'pic.png' }))
    expect(ref).toEqual({ path: '/Users/me/pic.png', name: 'pic.png' })
  })

  it('embeds content for synthetic-path attachments (Track C)', () => {
    const ref = toDraftRef(makeAttachment({
      path: 'pasted-image-1.png',
      name: 'pasted-image-1.png',
      base64: 'AAAA',
      text: undefined,
    }))
    expect(ref).toEqual({
      path: 'pasted-image-1.png',
      name: 'pasted-image-1.png',
      content: {
        type: 'image',
        mimeType: 'image/png',
        size: 4,
        base64: 'AAAA',
        thumbnailBase64: 'TTTT',
      },
    })
  })

  it('preserves text content for text-only attachments', () => {
    const ref = toDraftRef({
      type: 'text',
      path: 'pasted.txt',
      name: 'pasted.txt',
      mimeType: 'text/plain',
      size: 5,
      text: 'hello',
    })
    expect(ref).toEqual({
      path: 'pasted.txt',
      name: 'pasted.txt',
      content: { type: 'text', mimeType: 'text/plain', size: 5, text: 'hello' },
    })
  })

  it('returns null when Track C content exceeds the per-attachment cap', () => {
    // 1.34× the cap in base64 chars → decoded bytes exceed the 20 MB cap
    const oversized = 'A'.repeat(Math.ceil(CONTENT_PERSIST_CAP / 0.75) + 1)
    const ref = toDraftRef(makeAttachment({
      path: 'huge.png',
      name: 'huge.png',
      base64: oversized,
      size: oversized.length,
    }))
    expect(ref).toBeNull()
  })

  it('does NOT apply the cap to Track P refs (path-only, cheap to persist)', () => {
    const oversized = 'A'.repeat(Math.ceil(CONTENT_PERSIST_CAP / 0.75) + 1)
    const ref = toDraftRef(makeAttachment({
      path: '/Users/me/huge.png',
      name: 'huge.png',
      base64: oversized,
      size: oversized.length,
    }))
    // Track P: just path+name, content never inlined — cap doesn't apply
    expect(ref).toEqual({ path: '/Users/me/huge.png', name: 'huge.png' })
  })
})

describe('attachmentFromContentRef', () => {
  it('reconstructs an image FileAttachment from a content-backed ref', () => {
    const restored = attachmentFromContentRef({
      path: 'pasted.png',
      name: 'pasted.png',
      content: { type: 'image', mimeType: 'image/png', size: 4, base64: 'AAAA', thumbnailBase64: 'TTTT' },
    })
    expect(restored).toEqual({
      type: 'image',
      path: 'pasted.png',
      name: 'pasted.png',
      mimeType: 'image/png',
      size: 4,
      base64: 'AAAA',
      text: undefined,
      thumbnailBase64: 'TTTT',
    })
  })

  it('returns null for refs without content (Track P case — caller must use RPC instead)', () => {
    const restored = attachmentFromContentRef({ path: '/Users/me/a.png', name: 'a.png' })
    expect(restored).toBeNull()
  })
})

describe('composer recovery', () => {
  it('requires consent for existing drafts and edits during rewind', () => {
    const empty = { text: '', attachments: [] }
    expect(canRestoreWithoutPrompt(empty, empty)).toBe(true)
    const existing = { ...empty, text: 'next chapter' }
    expect(canRestoreWithoutPrompt(existing, existing)).toBe(false)
    expect(canRestoreWithoutPrompt(empty, existing)).toBe(false)
    expect(canRestoreWithoutPrompt(empty, { ...empty, attachments: [makeAttachment()] })).toBe(false)
    expect(canRestoreWithoutPrompt(existing, empty)).toBe(false)
  })

  it('merges delayed reads without resurrecting removals or dropping a new same-path file', async () => {
    const original = makeAttachment()
    const removed = makeAttachment({ path: '/old', name: 'old' })
    const seed = seedDraftFiles([toDraftRef(original)!, toDraftRef(removed)!])
    const read = Promise.withResolvers<FileAttachment>()
    const pending = loadDraftFiles(seed, () => read.promise)
    const added = makeAttachment({ base64: 'NEW' })
    const edited = [seed[0], added]
    expect(edited.map(toDraftRef)).toEqual([toDraftRef(original), toDraftRef(added)])
    read.resolve(original)
    const merge = await pending
    expect(merge(edited)).toEqual([original, added])
    expect(merge([])).toEqual([])
  })

  it('keeps missing files named, removable and persistable after null or failed reads', async () => {
    const refs = [{ path: '/a', name: 'a' }, { path: '/b', name: 'b' }]
    const seed = seedDraftFiles(refs)
    const merge = await loadDraftFiles(seed, async path => {
      if (path === '/b') throw Error('moved')
      return null
    })
    const missing = merge(seed)
    expect(missing.map(file => file.draftStatus)).toEqual(['missing', 'missing'])
    expect(missing.map(toDraftRef)).toEqual(refs)
    expect(missing.slice(1).map(toDraftRef)).toEqual([refs[1]])
  })
})
