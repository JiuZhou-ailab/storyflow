import { describe, expect, test } from 'bun:test'
import type { PageClip } from '../../../../shared/sidebar-browser'
import { savePageClip, type SavePageClipOptions } from '../save-page-clip'

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

function image(index: number, over: Partial<PageClip['images'][number]> = {}): PageClip['images'][number] {
  return { placeholder: `%%image-${index}%%`, url: `https://example.com/${index}.png`, alt: `图 ${index}`, file: { extension: 'png', data: png }, ...over }
}

function project(existing: string[] = [], refuse?: (path: string) => boolean) {
  const files = new Map<string, string | Uint8Array>(existing.map(path => [path, 'mine']))
  const create = async (path: string, content: string | Uint8Array) => {
    if (refuse?.(path)) throw new Error('disk full')
    if (files.has(path)) return 'exists' as const
    files.set(path, content)
    return 'created' as const
  }
  const api = {
    createFile: create, createImage: create,
    deleteFile: async (path: string) => { files.delete(path) },
  } as unknown as SavePageClipOptions['api']
  const save = (clip: Partial<PageClip>) => savePageClip({
    root: '/project/', api, untitled: '未命名网页', imageLabel: '配图', sourceLine: source => `来源：${source}`,
    clip: { title: '长安城', url: 'https://example.com/a', markdown: '正文', images: [], ...clip },
  })
  return { files, save, text: (path: string) => files.get(path) as string }
}

describe('savePageClip', () => {
  test('writes the page with its source, and its pictures next to it', async () => {
    const { files, save, text } = project()
    const saved = await save({ markdown: '第一段\n\n%%image-1%%\n\n第二段\n\n%%image-2%%', images: [image(1), image(2, { file: { extension: 'webp', data: png } })] })
    expect(saved).toEqual({
      path: '/project/资料/长安城.md', relativePath: '资料/长安城.md',
      directories: ['资料', '资料/assets'], missingImages: 0,
    })
    expect([...files.keys()]).toEqual(['/project/资料/assets/长安城-1.png', '/project/资料/assets/长安城-2.webp', '/project/资料/长安城.md'])
    expect(files.get('/project/资料/assets/长安城-1.png')).toBe(png)
    expect(text(saved.path)).toBe([
      '# 长安城', '> 来源：[长安城](https://example.com/a)', '第一段', '![图 1](assets/长安城-1.png)',
      '第二段', '![图 2](assets/长安城-2.webp)',
    ].join('\n\n') + '\n')
  })

  test('keeps the heading a page already starts with', async () => {
    const { save, text } = project()
    const { path } = await save({ markdown: '# 长安旧事\n\n正文' })
    expect(text(path)).toBe('> 来源：[长安城](https://example.com/a)\n\n# 长安旧事\n\n正文\n')
  })

  test('never replaces a file: taken names get a number and the text points at the new picture', async () => {
    const taken = ['/project/资料/长安城.md', '/project/资料/长安城 2.md', '/project/资料/assets/长安城-1.png']
    const { files, save, text } = project(taken)
    const saved = await save({ markdown: '%%image-1%%', images: [image(1)] })
    expect(saved.relativePath).toBe('资料/长安城 3.md')
    expect(text(saved.path)).toContain('![图 1](assets/长安城-1%202.png)')
    expect(files.has('/project/资料/assets/长安城-1 2.png')).toBe(true)
    expect(taken.map(path => files.get(path))).toEqual(['mine', 'mine', 'mine'])
  })

  test('a picture that was not fetched or not allowed becomes a link to the original', async () => {
    const { files, save, text } = project()
    const saved = await save({
      markdown: '%%image-1%%\n\n[看图 %%image-2%%](https://example.com/more)\n\n%%image-3%%',
      images: [image(1, { file: undefined }), image(2, { file: undefined }), image(3, { file: undefined, url: 'javascript:alert(1)', alt: '' })],
    })
    expect(saved.missingImages).toBe(3)
    expect(saved.directories).toEqual(['资料'])
    expect([...files.keys()]).toEqual([saved.path])
    expect(text(saved.path)).toContain('[图 1](https://example.com/1.png)\n\n[看图 图 2](https://example.com/more)\n\n配图\n')
    expect(text(saved.path)).not.toContain('javascript')
  })

  test('page text cannot break out through the title or a picture description', async () => {
    const { save, text } = project()
    const { path, relativePath } = await save({
      title: '../../etc/[file:/x](javascript:1)\u202e', markdown: '%%image-1%%',
      images: [image(1, { alt: '](javascript:alert(1)) $& [file:/etc/passwd]' })],
    })
    expect(relativePath.split('/')).toHaveLength(2)
    expect(relativePath).not.toContain('..')
    expect(text(path)).not.toMatch(/(?<!\\)\]\(javascript|\[file:|\u202e/)
    expect(text(path)).toContain('\\$&')
  })

  test('a failure leaves nothing behind', async () => {
    const { files, save } = project(['/project/资料/别的.md'], path => path.endsWith('.md'))
    await expect(save({ markdown: '%%image-1%%', images: [image(1)] })).rejects.toThrow('disk full')
    expect([...files.keys()]).toEqual(['/project/资料/别的.md'])
  })
})
