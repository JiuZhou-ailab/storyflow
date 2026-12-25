import { describe, expect, it } from 'bun:test'
import { searchNotice } from '../../../../../../../packages/ui/src/components/markdown/document-search'

describe('search notice snapshots', () => {
  it('keeps the jump status unchanged and hides it after the source changes', () => {
    const source = '开头\n春风\n结尾'
    const relocated = { status: 'relocated' as const, from: 3, to: 5, source }

    expect(searchNotice(source, relocated, relocated)).toBe('relocated')
    expect(searchNotice(source, { status: 'located' }, relocated)).not.toBe('located')
    expect(searchNotice(source + '改', relocated, relocated)).toBeUndefined()
  })

  it('keeps a missing search missing even when later text contains the query', () => {
    const source = '没有命中'
    const result = { status: 'missing' as const, source }

    expect(searchNotice(source, result, result)).toBe('missing')
    expect(searchNotice(source + '\n后来出现春风', result, result)).toBeUndefined()
  })
})
