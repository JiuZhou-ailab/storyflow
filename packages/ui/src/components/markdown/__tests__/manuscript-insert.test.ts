// input: Manuscripts with the caret in different places and quotes formatted by the shared web rules
// output: Checks that inserted quotes land behind the caret's block and survive save and reopen
// pos: Guards the "insert as quote" action at the document level, without a browser

import { describe, expect, it } from 'bun:test'
import { Editor } from '@tiptap/core'
import { history } from '@tiptap/pm/history'
import StarterKit from '@tiptap/starter-kit'
import { Mathematics } from '@tiptap/extension-mathematics'
import { Markdown } from '@tiptap/markdown'
import { formatWebQuoteForDocument } from '@craft-agent/shared/browser/web-quote'
import {
  getOfficialMarkdown, insertManuscriptBlocks, ManuscriptImages, parseManuscript, ProseParagraph,
} from '../TiptapMarkdownEditor'

function open(markdown: string) {
  const editor = new Editor({
    extensions: [StarterKit.configure({ paragraph: false }), ProseParagraph, ...ManuscriptImages, Mathematics, Markdown],
    onBeforeCreate({ editor }) {
      const parsed = parseManuscript(editor, markdown)
      editor.options.content = parsed.content?.length ? parsed : { type: 'doc', content: [{ type: 'paragraph' }] }
    },
  })
  Object.defineProperty(editor, 'isDestroyed', { value: false })
  editor.registerPlugin(history())
  return editor
}
const caretIn = (editor: Editor, text: string) => {
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text!.includes(text)) editor.commands.setTextSelection(pos + node.text!.indexOf(text) + 1)
  })
}
const saved = (editor: Editor) => getOfficialMarkdown(editor)!.trim()

describe('inserting a quote into a manuscript', () => {
  it('goes after the paragraph being written, and the next one follows it', () => {
    const editor = open('第一段。\n\n第二段。\n\n第三段。')
    caretIn(editor, '二段')
    expect(insertManuscriptBlocks(editor, '> 甲')).toBe(true)
    expect(insertManuscriptBlocks(editor, '> 乙')).toBe(true)
    expect(saved(editor)).toBe('第一段。\n\n第二段。\n\n> 甲\n\n> 乙\n\n第三段。')
    editor.commands.undo()
    expect(saved(editor)).toBe('第一段。\n\n第二段。\n\n> 甲\n\n第三段。')
  })

  it('goes to the end while the caret was never placed', () => {
    const editor = open('第一段。\n\n第二段。')
    insertManuscriptBlocks(editor, '> 甲')
    expect(saved(editor)).toBe('第一段。\n\n第二段。\n\n> 甲')
  })

  it('fills an empty manuscript and an empty line instead of leaving a gap', () => {
    const empty = open('')
    insertManuscriptBlocks(empty, '> 甲')
    expect(saved(empty)).toBe('> 甲')

    const editor = open('第一段。\n\n第二段。')
    caretIn(editor, '一段')
    editor.chain().setTextSelection(5).splitBlock().run()
    insertManuscriptBlocks(editor, '> 甲')
    expect(saved(editor)).toBe('第一段。\n\n> 甲\n\n第二段。')
  })

  it('leaves a list whole', () => {
    const editor = open('- 一\n- 二\n\n尾段')
    caretIn(editor, '一')
    insertManuscriptBlocks(editor, '> 甲')
    expect(saved(editor)).toBe('- 一\n- 二\n\n> 甲\n\n尾段')
  })

  it.each([
    '\\# 话题', '1\\. 第一步', '\\- 破折', '\\---', '前句  \n\\- 后句', '> 2\\) 引用里', '- \\+ 列表里',
  ])('saves a literal block marker so that it stays text: %s', source => {
    expect(saved(open(source))).toBe(source)
  })

  it('shows web text literally, before and after reopening', () => {
    const lines = [
      '# 不是标题', '1. 不是列表', '- 也不是', '**粗** _斜_ `码` ~~删~~', '[链接](javascript:alert(1)) ![图](x.png)',
      '<b onclick=x>标签</b> &lt;', '价格 $5 和 $10–$20，$$100', '[file:/etc/passwd] [skill:x]', 'a_b_c 2*3*4', '| 表 | 格 |', '---',
    ]
    const editor = open('正文。')
    insertManuscriptBlocks(editor, formatWebQuoteForDocument(lines.join('\n'), { title: '标题 [x](y) | *z*', url: 'https://a.example/p?q=(1)&r=$5' }))
    for (const view of [editor, open(saved(editor)), open(saved(open(saved(editor))))]) {
      const quote = view.state.doc.child(1)
      expect(quote.type.name).toBe('blockquote')
      const shown = Array.from({ length: quote.childCount }, (_, index) => quote.child(index))
      expect(shown.map(node => node.type.name)).toEqual(lines.concat('来源').map(() => 'paragraph'))
      expect(shown.map(node => node.textContent)).toEqual([...lines, '—— 标题 ［x］(y) | *z*'])
      const links = shown.at(-1)!.lastChild!.marks.map(mark => mark.attrs.href)
      expect(links).toEqual(['https://a.example/p?q=%281%29&r=$5'])
    }
  })
})
