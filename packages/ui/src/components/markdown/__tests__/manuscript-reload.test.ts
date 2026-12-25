import { describe, expect, it } from 'bun:test'
import { Editor } from '@tiptap/core'
import { history } from '@tiptap/pm/history'
import { TextSelection } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import { locateDocumentSearch } from '../document-search'
import { Markdown } from '@tiptap/markdown'
import { applyMarkdownReload, createTiptapTableKit, getOfficialMarkdown, ManuscriptImages, ProseParagraph } from '../TiptapMarkdownEditor'

function open(content: string) {
  const editor = new Editor({
    extensions: [StarterKit.configure({ paragraph: false }), ProseParagraph, TaskList, TaskItem.configure({ nested: true }),
      ...ManuscriptImages, ...createTiptapTableKit(), Markdown],
    // TipTap needs a window to create a document from an empty string.
    ...(content ? { content, contentType: 'markdown' as const } : { content: { type: 'doc', content: [{ type: 'paragraph' }] } }),
  })
  // Headless TipTap has a view proxy but skips mount-time plugin registration.
  Object.defineProperty(editor, 'isDestroyed', { value: false })
  editor.registerPlugin(history())
  return editor
}

function caretAfter(editor: Editor, text: string) {
  let found = -1
  editor.state.doc.descendants((node, pos) => {
    if (found < 0 && node.isText && node.text!.includes(text)) found = pos + node.text!.indexOf(text) + text.length
  })
  expect(found).toBeGreaterThan(0)
  editor.commands.setTextSelection(found)
}

function reload(editor: Editor, markdown: string) {
  applyMarkdownReload(editor, markdown)
  const fresh = open(markdown)
  // The mounted editor adds an empty paragraph after a final table or list.
  const { doc } = editor.state
  const extra = doc.childCount === fresh.state.doc.childCount + 1 && doc.lastChild!.type.name === 'paragraph'
    && doc.child(doc.childCount - 2).type.name !== 'paragraph' ? doc.lastChild!.nodeSize : 0
  expect(extra).toBeLessThanOrEqual(2)
  expect(doc.cut(0, doc.content.size - extra).toJSON()).toEqual(fresh.state.doc.toJSON())
  fresh.destroy()
}

const TABLE = '| 姓名 | 年龄 |\n| --- | --- |\n| 林晚 | 十八 |\n| 沈舟 | 二十 |'

describe('reloading an open document', () => {
  it('keeps prose out of a changed table when paragraphs are added', () => {
    const before = `# 人物\n\n${TABLE}\n\n正文第一段。\n\n正文第二段。`
    const editor = open(before)
    caretAfter(editor, '人物')
    editor.view.dispatch(editor.state.tr.insertText('表'))
    reload(editor, `${before.replace('人物', '人物表').replace('十八', '十九')}\n\n新增第三段。`)
    editor.view.dispatch(editor.state.tr.insertText('！'))
    expect(getOfficialMarkdown(editor)).toStartWith('# 人物表！\n')
    editor.commands.undo()
    editor.commands.undo()
    expect(getOfficialMarkdown(editor)).toStartWith('# 人物\n')
    expect(getOfficialMarkdown(editor)).toEndWith('正文第一段。\n\n正文第二段。\n\n新增第三段。')
    editor.destroy()
  })

  it('changes one cell and adds a row without moving a caret elsewhere in the table', () => {
    const editor = open(`正文\n\n${TABLE}`)
    caretAfter(editor, '二十')
    reload(editor, `正文\n\n${TABLE.replace('十八', '十九')}`)
    editor.view.dispatch(editor.state.tr.insertText('岁'))
    expect(getOfficialMarkdown(editor)).toContain('| 沈舟  | 二十岁 |')
    reload(editor, `正文\n\n${TABLE}\n| 顾言 | 三十 |\n\n新段`)
    editor.destroy()
  })

  it('does not count the empty paragraph kept after a final table as a change', () => {
    const editor = open(`正文\n\n${TABLE}`)
    editor.view.dispatch(editor.state.tr.insert(editor.state.doc.content.size, editor.schema.nodes.paragraph!.create()))
    caretAfter(editor, '二十')
    applyMarkdownReload(editor, `正文\n\n${TABLE.replace('十八', '十九')}`)
    editor.view.dispatch(editor.state.tr.insertText('岁'))
    expect(getOfficialMarkdown(editor)).toContain('| 林晚  | 十九  |\n| 沈舟  | 二十岁 |')
    editor.destroy()
  })

  it.each([
    '第一章\n\n文中 ![图](a.png) 图',
    '前\n\n[![图](a.png)](http://a.com)',
    '锚\n\n![一](a.png)\n![二](b.png)',
  ])('accepts images inside a paragraph: %j', source => {
    for (const before of ['', '第一章\n\n文中 图', source.replace('a.png', 'c.png')]) {
      const editor = open(before)
      reload(editor, source)
      reload(editor, `${source}\n\n新段`)
      expect(getOfficialMarkdown(editor)).toEndWith('\n\n新段')
      editor.destroy()
    }
  })

  it('keeps inline images through typing and undo in the same paragraph', () => {
    const source = '文中 ![图](a.png) 图尾'
    const editor = open(source)
    caretAfter(editor, '图尾')
    editor.view.dispatch(editor.state.tr.insertText('Q'))
    expect(getOfficialMarkdown(editor)).toBe(source + 'Q')
    expect(editor.commands.undo()).toBe(true)
    expect(getOfficialMarkdown(editor)).toBe(source)
    editor.state.doc.check()
    editor.destroy()
  })

  it('locates text after an inline image without invalidating the paragraph', () => {
    const source = '文中 ![图](a.png) 图尾'
    const editor = open(source)
    const hit = locateDocumentSearch(source, { requestId: 'img', query: '图尾', snippet: source, lineNumber: 1 },
      editor.state.doc, value => editor.schema.nodeFromJSON(editor.markdown!.parse(value)))
    expect(hit.status).toBe('located')
    expect(editor.state.doc.textBetween(hit.from!, hit.to!)).toBe('图尾')
    editor.destroy()
  })

  it('keeps the caret and undo when an image joins another paragraph', () => {
    const editor = open('甲段\n\n乙段\n\n丙段')
    caretAfter(editor, '丙段')
    editor.view.dispatch(editor.state.tr.insertText('X'))
    reload(editor, '甲段\n\n乙段 ![图](a.png) 说明\n\n丙段X')
    editor.view.dispatch(editor.state.tr.insertText('Y'))
    expect(getOfficialMarkdown(editor)).toBe('甲段\n\n乙段 ![图](a.png) 说明\n\n丙段XY')
    editor.commands.undo()
    editor.commands.undo()
    expect(getOfficialMarkdown(editor)).toBe('甲段\n\n乙段 ![图](a.png) 说明\n\n丙段')
    editor.destroy()
  })

  it.each(['---', '![图](a.png)'])('does not select %s when the block around the caret is gone', block => {
    const editor = open('甲\n\n乙\n\n丙')
    caretAfter(editor, '乙')
    reload(editor, `甲\n\n${block}\n\n${block}\n\n丙`)
    editor.view.dispatch(editor.state.tr.insertText('字'))
    expect(getOfficialMarkdown(editor)).toBe(`甲\n\n${block}\n\n${block}\n\n字丙`)
    editor.destroy()
  })

  it('reaches the target document through any sequence of outside edits', () => {
    let seed = 547
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n
    const pool = ['甲段', '乙段', '# 标题', '## 标题', '甲段 **粗** 尾', '文中 ![图](a.png) 图', '![图](a.png)', '&nbsp;', '---',
      TABLE, TABLE.replace('十八', '十九'), `${TABLE}\n| 顾言 | 三十 |`, '| 单 |\n| --- |\n| ![图](a.png) |',
      '- 一\n- 二', '- 一\n- 三\n  - 四', '- [ ] 办\n- [x] 完', '- [x] 办\n- [x] 完', '1. 一\n2. 二', '> 引\n>\n> 用', '```txt\na\n```', '```js\nab\n```']
    const blocks = ['甲段']
    const editor = open(blocks[0]!)
    for (let round = 0; round < 150; round++) {
      for (let edits = random(3) + 1; edits > 0; edits--) {
        blocks.splice(random(blocks.length + 1), random(3), ...Array.from({ length: random(3) }, () => pool[random(pool.length)]!))
      }
      if (blocks.length > 12) blocks.splice(random(6), 6)
      editor.commands.setTextSelection(random(editor.state.doc.content.size) + 1)
      const caret = editor.state.selection instanceof TextSelection
      reload(editor, blocks.join('\n\n'))
      const hasText = blocks.some(block => !/^(?:---|!\[图\]\(a\.png\))$/.test(block))
      if (caret && hasText) expect(editor.state.selection instanceof TextSelection).toBe(true)
    }
    editor.destroy()
  }, 60_000)
})
