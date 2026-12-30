import { afterEach, describe, expect, mock, test } from 'bun:test'
import type { WebSource } from '@craft-agent/shared/browser/web-quote'
import { documentModel, releaseDocument, updateDocument, type DocumentModel, type DocumentState } from '../../files/text-document-state'
import type { WebPageActionAccess } from '../web-page-actions'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
const { insertQuote } = await import('../web-page-actions')

const source: WebSource = { title: '长安志', url: 'https://example.com/changan' }
const selection = { text: '朱雀大街宽约 150 米。\n# 坊市', source }
const opened: DocumentModel[] = []

// Unsaved drafts outlive their view on purpose, so drop these before the next file runs.
afterEach(() => {
  for (const document of opened.splice(0)) {
    updateDocument(document, { content: '', baseline: '', conflict: false })
    releaseDocument(document)
  }
})

function open(name: string, state: Partial<DocumentState> = {}) {
  const document = documentModel('web-page-actions', { kind: 'project', path: `/project/${name}` } as never)
  opened.push(document)
  updateDocument(document, { loading: false, readOnly: false, content: '开头\n\n', baseline: '开头\n\n', ...state })
  const inserted: string[] = []
  const editorRef = { current: { insertMarkdown: (markdown: string) => { inserted.push(markdown); return true } } } as unknown as WebPageActionAccess['editorRef']
  return {
    document, inserted,
    insert: (documentView: WebPageActionAccess['documentView'], from = selection) => insertQuote({ document, documentView, editorRef }, from),
  }
}

describe('insertQuote', () => {
  test('gives the writing view a blockquote with its source', () => {
    const { document, inserted, insert } = open('第01章.md')
    expect(insert('writing')).toBe(true)
    expect(inserted).toEqual(['> 朱雀大街宽约 150 米。\n>\n> \\# 坊市\n>\n> —— [长安志](https://example.com/changan)'])
    expect(document.state.content).toBe('开头\n\n')
  })

  test('appends to the draft in the source view, after edits the view still holds', () => {
    const { document, insert } = open('第01章.md')
    document.flush = () => {
      document.flush = undefined
      updateDocument(document, { content: '开头，刚写的一句' })
      return true
    }
    expect(insert('source')).toBe(true)
    expect(document.state.content).toBe('开头，刚写的一句\n\n> 朱雀大街宽约 150 米。\n>\n> \\# 坊市\n>\n> —— [长安志](https://example.com/changan)\n')
  })

  test('plain text gets the quote without Markdown escapes', () => {
    const { document, insert } = open('大纲.txt', { content: '', baseline: '' })
    expect(insert('source')).toBe(true)
    expect(document.state.content).toBe('朱雀大街宽约 150 米。\n# 坊市\n—— 长安志 https://example.com/changan\n')
  })

  test.each([
    ['still loading', '第01章.md', { loading: true }],
    ['read-only', '第01章.md', { readOnly: true }],
    ['in conflict with the disk', '第01章.md', { conflict: true }],
    ['shown page by page', '第01章.md', { page: {} as never }],
    ['code', 'main.ts', {}],
    ['data', 'data.json', {}],
  ])('refuses a file that is %s and leaves it alone', (_, name, state) => {
    for (const view of ['writing', 'source'] as const) {
      const { document, inserted, insert } = open(name, state)
      const before = document.state.content
      expect(insert(view)).toBe(false)
      expect(inserted).toEqual([])
      expect(document.state.content).toBe(before)
    }
  })
})
