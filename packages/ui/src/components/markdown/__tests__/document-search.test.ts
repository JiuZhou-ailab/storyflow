import { describe, expect, it } from 'bun:test'
import { Editor } from '@tiptap/core'
import { Fragment } from '@tiptap/pm/model'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from '@tiptap/markdown'
import { locateDocumentSearch, locateSourceSearch, mapSearchLocation } from '../document-search'

describe('source search navigation', () => {
  it('reveals the source occurrence through Markdown structure, not visual lines', () => {
    for (const source of [
      '# needle\n\n- first needle\n- second **needle**\n\n[needle][ref]\n\n[ref]: https://example.com',
      'needle\n\n```ts\nneedle\n```\n\n尾声 needle',
      'first needle\nsecond needle\nthird needle',
      '[needle]\n\n[needle]: https://example.com',
      '[needle][]\n\n[needle]: https://example.com',
      '<https://needle.test>',
    ]) {
      const editor = new Editor({ extensions: [StarterKit, Markdown], content: source, contentType: 'markdown' })
      const parse = (text: string) => editor.schema.nodeFromJSON(editor.markdown.parse(text))
      for (const [i, line] of source.split('\n').entries()) {
        if (!line.includes('needle') || line.startsWith('[needle]:')) continue
        const result = locateDocumentSearch(source, { lineNumber: i + 1, query: 'needle', snippet: line, requestId: 'test' }, editor.state.doc, parse)
        expect(result.status).toBe('located')
        expect(editor.state.doc.textBetween(result.from!, result.to!)).toBe('needle')
        const preceding = source.split('\n').slice(0, i).join('\n').match(/needle/g)?.length ?? 0
        expect(editor.state.doc.textBetween(0, result.from!).match(/needle/g)?.length ?? 0).toBe(preceding)
      }
      editor.destroy()
    }
  })
  it('reports relocated, missing, and non-visible source matches truthfully', () => {
    const source = 'first\n\nnew needle\n\n[link](https://needle.test)'
    const editor = new Editor({ extensions: [StarterKit, Markdown], content: source, contentType: 'markdown' })
    const parse = (text: string) => editor.schema.nodeFromJSON(editor.markdown.parse(text))
    const target = { lineNumber: 1, query: 'needle', snippet: 'old needle', requestId: 'test' }
    expect(locateDocumentSearch(source, target, editor.state.doc, parse).status).toBe('relocated')
    expect(locateDocumentSearch(source, { ...target, query: 'missing' }, editor.state.doc, parse).status).toBe('missing')
    expect(locateDocumentSearch(source, { ...target, lineNumber: 5, snippet: '[link](https://needle.test)' }, editor.state.doc, parse).status).toBe('not-visible')
    const withTrailingParagraph = editor.state.doc.copy(editor.state.doc.content.append(Fragment.from(editor.schema.nodes.paragraph!.create())))
    expect(locateDocumentSearch(source, target, withTrailingParagraph, parse).status).toBe('relocated')
    editor.destroy()
  })

  it('keeps the selected hit valid when text is inserted before it, but not when it is deleted', () => {
    const target = { lineNumber: 2, query: '春风', snippet: '这里有春风吹过', requestId: 'test' }
    const original = '开头\n这里有春风吹过\n结尾'
    const selected = locateSourceSearch(original, target)
    expect(selected.status).toBe('located')
    expect(mapSearchLocation(original, '开头\n这里有一阵春风吹过\n结尾', selected)?.status).toBe('located')
    expect(mapSearchLocation(original, '新行\n开头\n这里有春风吹过\n结尾', selected)?.status).toBe('located')
  })

  it('does not revive a missed search when the query appears later', () => {
    const target = { lineNumber: 1, query: '春风', snippet: '没有命中', requestId: 'test' }
    const selected = locateSourceSearch('没有命中', target)
    expect(selected.status).toBe('missing')
    expect(mapSearchLocation('没有命中', '没有命中\n后来出现春风', selected)?.status).toBe('missing')
  })

  it('maps an exact hit through edits outside its range and invalidates edits inside it', () => {
    const target = { lineNumber: 2, query: '春风', snippet: '这里有春风吹过', requestId: 'test' }
    const original = '开头\n这里有春风吹过\n结尾'
    const selected = locateSourceSearch(original, target)
    expect(selected.status).toBe('located')

    const before = mapSearchLocation(original, '新行\n' + original, selected)!
    expect(before.status).toBe('located')
    expect(('新行\n' + original).slice(before.from!, before.to!)).toBe('春风')
    expect(mapSearchLocation(original, '新行\n' + original, before)).toEqual(before)

    const after = mapSearchLocation('新行\n' + original, '新行\n' + original.replace('吹过', '吹走'), before)!
    expect(after.status).toBe('located')

    const sameLine = mapSearchLocation(original, original.replace('这里有', '这里有一阵'), selected)!
    expect(sameLine.status).toBe('located')
    expect(mapSearchLocation(original, original.replace('吹过', '吹走'), selected)?.status).toBe('located')
    expect(mapSearchLocation(original, original.replace('结尾', '结尾改字'), selected)?.status).toBe('located')
    const removed = mapSearchLocation(original, original.replace('春风', '微风'), selected)!
    expect(removed.status).toBe('missing')
    expect(removed.from).toBe(removed.to)
    expect(mapSearchLocation(original.replace('春风', '微风'), '春风' + original.replace('春风', '微风'), removed)?.status).toBe('missing')
    const otherOccurrence = mapSearchLocation(original, '开头\n这里没有了\n别处有春风', selected)!
    expect(otherOccurrence.status).toBe('missing')
    const replacedWithOtherOccurrence = locateSourceSearch('前缀甲乙丙春风后缀', { lineNumber: 1, query: '春风', snippet: '前缀甲乙丙春风后缀', requestId: 'other-occurrence' })
    expect(mapSearchLocation('前缀甲乙丙春风后缀', '前缀甲乙丙微风后缀春风', replacedWithOtherOccurrence)?.status).toBe('missing')
    const restored = mapSearchLocation(original.replace('春风', '微风'), original, removed)!
    expect(restored.status).toBe('located')
    expect(restored.from).toBe(selected.from)
    expect(restored.to).toBe(selected.to)

    const missingAfterDelete = mapSearchLocation(original, original.replace('春风', ''), selected)!
    expect(missingAfterDelete.status).toBe('missing')
    const insertedElsewhere = mapSearchLocation(original.replace('春风', ''), '春风\n' + original.replace('春风', ''), missingAfterDelete)!
    expect(insertedElsewhere.status).toBe('missing')
    const shiftedMissing = mapSearchLocation('春风\n' + original.replace('春风', ''), '春风\n' + original.replace('春风', '') + '\n前', insertedElsewhere)!
    expect(shiftedMissing.status).toBe('missing')
    const restoredAfterShift = mapSearchLocation(
      '春风\n' + original.replace('春风', '') + '\n前',
      '春风\n' + original + '\n前',
      shiftedMissing,
    )!
    expect(restoredAfterShift.status).toBe('located')
  })

  it('keeps a missed result missing when the query is later added', () => {
    const target = { lineNumber: 1, query: '春风', snippet: '没有命中', requestId: 'test' }
    const selected = locateSourceSearch('没有命中', target)
    expect(mapSearchLocation('没有命中', '没有命中\n后来出现春风', selected)?.status).toBe('missing')
  })
})
