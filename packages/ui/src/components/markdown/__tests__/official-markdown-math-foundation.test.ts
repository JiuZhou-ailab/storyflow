import { describe, it, expect } from 'bun:test'
import { Editor } from '@tiptap/core'
import { history } from '@tiptap/pm/history'
import StarterKit from '@tiptap/starter-kit'
import { InlineMath } from '@tiptap/extension-mathematics'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import Image from '@tiptap/extension-image'
import { Markdown } from '@tiptap/markdown'
import {
  createTiptapTableKit,
  ManuscriptBlockMath,
  ManuscriptImages,
  Currency,
  ProseParagraph,
  getOfficialMarkdown,
  applyMarkdownReload,
  insertImageNode,
} from '../TiptapMarkdownEditor'
import { requiresSourceView } from '../manuscript-source'
import { applySelectionAiResult } from '../TiptapBubbleMenus'
import { tiptapCodeBlock } from '../TiptapCodeBlockView'
import { MermaidBlock } from '../extensions/MermaidBlock'
import { LatexBlock } from '../extensions/LatexBlock'

describe('official markdown + mathematics foundation', () => {
  it('parses markdown content when contentType is markdown', () => {
    const editor = new Editor({
      extensions: [StarterKit, Markdown],
      content: '# Hello\n\n**World**',
      contentType: 'markdown',
    })

    const md = editor.getMarkdown()
    expect(md).toContain('# Hello')
    expect(md).toContain('**World**')

    editor.destroy()
  })

  it('normalizes one-line $$...$$ and protects currency ranges', () => {
    const source = 'Inline $$x$$, money $100, range $2M–$4M, formula $$E=mc^2$$'

    const editor = new Editor({
      extensions: [StarterKit, ManuscriptBlockMath, InlineMath, Currency, Markdown],
      content: source,
      contentType: 'markdown',
    })
    const normalized = editor.getMarkdown()
    expect(normalized).toContain('Inline $x$')
    expect(normalized).toContain('money $100')
    expect(normalized).toContain('range $2M–$4M')
    expect(normalized).toContain('formula $E=mc^2$')
    const code = '`$$x$$`\n\n```txt\n$5 ¤5 $$x$$\n```'
    editor.commands.setContent(code, { contentType: 'markdown' })
    expect(editor.getMarkdown()).toBe(code)
    editor.destroy()
  })

  it('preserves prose and code in order across mixed formula paragraphs (seed 547)', () => {
    const fragments = [
      '前 $$x$$ 后', '$$u$$ 又 $$v$$', '引出 $$\ny\n$$ 结论', '$$\nz\n$$',
      '前 $$x$$ 后 $$\ny\n$$ 尾', '代码 `$$` 之后 $$\na\n$$',
      '共\n$$100，走了', '$$50 整', '```txt\n$$\n代码 $$k$$\n```', '`$$x$$` 文',
      '> 引用 $$\n> a\n> $$ 结束', '- 列表 $$\n  b\n  $$ 结束', '> 金额 $$100', '- 单价 $$50',
    ]
    const editor = new Editor({
      content: '正文', contentType: 'markdown',
      extensions: [StarterKit.configure({ paragraph: false }), ProseParagraph, ManuscriptBlockMath, InlineMath, Currency, Markdown],
    })
    Object.defineProperty(editor, 'isDestroyed', { value: false })
    const load = (content: string) => editor.commands.setContent(content, { contentType: 'markdown' })
    // Parse each fragment in isolation so a later delimiter can never
    // influence the expected nodes or Markdown of an earlier fragment.
    let seed = 547
    for (let i = 0; i < 100; i++) {
      const parts = Array.from({ length: 8 }, (_, j) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        const fragment = fragments[Math.floor(seed / 2 ** 32 * fragments.length)]!
        const source = fragment + '\n\n正文' + j
        load(source)
        return { source, nodes: editor.getJSON().content!, saved: getOfficialMarkdown(editor) }
      })
      load(parts.map(part => part.source).join('\n\n'))
      expect(editor.getJSON().content).toEqual(parts.flatMap(part => part.nodes))
      editor.view.dispatch(editor.state.tr.insertText('改', editor.state.doc.content.size - 1))
      expect(getOfficialMarkdown(editor)).toBe(parts.map(part => part.saved).join('\n\n') + '改')
    }
    editor.destroy()
  })

  it.each([
    ['共 $$100 和 `$$`', '共 $$100 和 `$$`'],
    ['$$100\n~~~txt\n$$\n~~~', '$$100\n\n```txt\n$$\n```'],
    ['$$x$$ 文 $$\ny\n$$', '$x$ 文 \n\n$$\ny\n$$'],
    ['文 $$\ny\n$$ 后\n\n中间正文。\n\n再 $$b$$ 尾', '文 \n\n$$\ny\n$$\n\n 后\n\n中间正文。\n\n再 $b$ 尾'],
    ['由此得 $$\nE=mc^2\n$$\n因此正文。\n\n$$\nz\n$$', '由此得 \n\n$$\nE=mc^2\n$$\n\n因此正文。\n\n$$\nz\n$$'],
    ['共\n$$100\n\n中间正文。\n\n式 $$a$$ 尾', '共\n$$100\n\n中间正文。\n\n式 $a$ 尾'],
    ['花了\n$$100，走了\n\n中间正文。\n\n又花$$50 整', '花了\n$$100，走了\n\n中间正文。\n\n又花$$50 整'],
    ['文 $$\ny\n$$ 后\n\n```txt\n$$\n```', '文 \n\n$$\ny\n$$\n\n 后\n\n```txt\n$$\n```'],
    ['式 $$a$$ 后\n\n中间正文。\n\n再 $$b$$ 尾', '式 $a$ 后\n\n中间正文。\n\n再 $b$ 尾'],
    ['$$x$$\n\n$$y$$', '$x$\n\n$y$'],
    ['式 $$a$$ 后\n\n```\n$$\n```\n\n再写一段', '式 $a$ 后\n\n```\n$$\n```\n\n再写一段'],
    ['式 $$a$$ 后\n$$\ny\n$$', '式 $a$ 后\n\n$$\ny\n$$'],
    ['[甲](https://a.cn/$$a$$)\n\n正文\n\n[乙](https://b.cn/$$b$$)', '[甲](https://a.cn/$$a$$)\n\n正文\n\n[乙](https://b.cn/$$b$$)'],
  ])('keeps text between double dollars intact when editing below %j', (source, expected) => {
    const editor = new Editor({
      extensions: [StarterKit, ManuscriptBlockMath, InlineMath, Currency, Markdown],
      content: source + '\n\n末段',
      contentType: 'markdown',
    })
    editor.view.dispatch(editor.state.tr.insertText('Q', editor.state.doc.content.size - 1))
    const saved = editor.getMarkdown()
    editor.destroy()
    expect(saved).toBe(expected + '\n\n末段Q')
  })

  it.each([
    '``$$2+3$$``',
    '    $$2$$',
    '-   item\n    ```txt\n    $$2$$\n    ```',
    '[文](http://a.com/$$2$$)',
    '\\$$2$$',
  ])('never adds a BOM while editing after %j', literal => {
    const editor = new Editor({
      extensions: [StarterKit, ManuscriptBlockMath, InlineMath, Currency, Markdown],
      content: literal + '\n\n正文',
      contentType: 'markdown',
    })
    editor.view.dispatch(editor.state.tr.insertText('Q', editor.state.doc.content.size - 1))
    const saved = editor.getMarkdown()
    expect(saved).not.toContain('\uFEFF')
    expect(saved).toContain('$$2')
    expect(saved).toEndWith('正文Q')
    editor.destroy()
  })

  it.each([
    ['花了$5，剩下$三块', 0, undefined],
    ['剩下$三块，花了$5', 0, undefined],
    ['$5 ¤5', 0, undefined],
    ['从$5 到$6，共$7', 0, undefined],
    ['公式 $x$ 价 $5 和 $6', 1, undefined],
    ['a $2x$ b', 1, undefined],
    ['a $2\\text{元}$ b', 1, undefined],
    ['a $$2 + 3$$ b', 1, 'a $2 + 3$ b'],
    ['$$2 + 3$$', 1, '$2 + 3$'],
    ['共$$x$$2个', 1, '共$x$2个'],
  ] as const)('tells money from formulas: %s', (source, formulas, saved) => {
    const editor = new Editor({
      extensions: [StarterKit.configure({ paragraph: false }), ProseParagraph, ManuscriptBlockMath, InlineMath, Currency, Markdown],
      content: source,
      contentType: 'markdown',
    })
    let count = 0
    editor.state.doc.descendants(node => { if (node.type.name === 'inlineMath') count++ })
    expect(count).toBe(formulas)
    expect(editor.getMarkdown()).toBe(saved ?? source)
    editor.destroy()
  })

  it('round-trips official math without inlineMath placeholder leakage', () => {
    const source = 'Inline $$x$$ and value $100 and range $2M–$4M. ¤5\n\n$$E=mc^2$$'
    const editor = new Editor({
      extensions: [
        StarterKit,
        ManuscriptBlockMath,
        InlineMath.configure({
          katexOptions: {
            throwOnError: false,
            strict: false,
          },
        }),
        Currency,
        Markdown,
      ],
      content: source,
      contentType: 'markdown',
    })

    const md = editor.getMarkdown()
    const json = editor.getJSON()

    expect(md).not.toContain('[inlineMath]')
    expect(md).toContain('$x$')
    expect(md).toContain('$100')
    expect(md).toContain('$2M–$4M')
    expect(md).toContain('E=mc^2')

    // Guardrails: ensure math nodes exist while currency range remains literal text.
    const jsonText = JSON.stringify(json)
    expect(jsonText).toContain('inlineMath')
    expect(editor.state.doc.textContent).toContain('$2M–$4M. ¤5')
    expect(md).toContain('¤5')

    editor.destroy()
  })

  it('parses mermaid/latex fences into dedicated rich nodes and keeps regular fences as codeBlock', () => {
    const source = [
      'before',
      '',
      '```mermaid',
      'graph TD',
      '  A --> B',
      '```',
      '',
      '```latex',
      'E = mc^2',
      '```',
      '',
      '```ts',
      'const x = 1',
      '```',
      '',
      'after',
    ].join('\n')

    const editor = new Editor({
      extensions: [
        StarterKit.configure({ codeBlock: false }),
        MermaidBlock,
        LatexBlock,
        tiptapCodeBlock,
        Markdown,
      ],
      content: source,
      contentType: 'markdown',
    })

    const json = editor.getJSON()
    const md = editor.getMarkdown()
    const jsonText = JSON.stringify(json)

    expect(jsonText).toContain('"type":"mermaidBlock"')
    expect(jsonText).toContain('"type":"latexBlock"')
    expect(jsonText).toContain('"type":"codeBlock"')
    expect(jsonText).toContain('"language":"ts"')
    expect(md).toContain('```mermaid')
    expect(md).toContain('graph TD')
    expect(md).toContain('```latex')
    expect(md).toContain('E = mc^2')
    expect(md).toContain('```ts')
    expect(md).toContain('const x = 1')

    editor.destroy()
  })

  it('round-trips markdown task lists in official markdown mode', () => {
    const source = [
      '- [ ] Draft release notes',
      '- [x] Ship task list slash command',
      '  - [ ] Add follow-up docs',
    ].join('\n')

    const editor = new Editor({
      extensions: [
        StarterKit,
        TaskList,
        TaskItem.configure({ nested: true }),
        Markdown,
      ],
      content: source,
      contentType: 'markdown',
    })

    const json = editor.getJSON()
    const md = editor.getMarkdown()
    const jsonText = JSON.stringify(json)

    expect(jsonText).toContain('"type":"taskList"')
    expect(jsonText).toContain('"type":"taskItem"')
    expect(jsonText).toContain('"checked":true')
    expect(jsonText).toContain('"checked":false')
    expect(md).toContain('- [ ] Draft release notes')
    expect(md).toContain('- [x] Ship task list slash command')
    expect(md).toContain('  - [ ] Add follow-up docs')

    editor.destroy()
  })

  it('round-trips GFM tables without dropping cells', () => {
    const source = [
      '| Name | Value |',
      '| --- | --- |',
      '| Alpha | 1 |',
    ].join('\n')

    const editor = new Editor({
      extensions: [
        StarterKit,
        ...createTiptapTableKit(),
        Markdown.configure({ markedOptions: { gfm: true } }),
      ],
      content: source,
      contentType: 'markdown',
    })

    editor.commands.insertContentAt(editor.state.doc.content.size, {
      type: 'paragraph',
      content: [{ type: 'text', text: 'After edit' }],
    })

    const jsonText = JSON.stringify(editor.getJSON())
    const markdown = editor.getMarkdown()

    expect(jsonText).toContain('"type":"table"')
    expect(jsonText).toContain('Alpha')
    expect(markdown).toMatch(/\|\s*Alpha\s*\|\s*1\s*\|/)
    expect(markdown).toContain('After edit')

    editor.destroy()
  })

  it('preserves GFM table column alignment after editing', () => {
    const source = [
      '| Left | Center | Right |',
      '| :--- | :---: | ---: |',
      '| A | B | C |',
    ].join('\n')

    const editor = new Editor({
      extensions: [
        StarterKit,
        ...createTiptapTableKit(),
        Markdown.configure({ markedOptions: { gfm: true } }),
      ],
      content: source,
      contentType: 'markdown',
    })

    editor.commands.insertContentAt(editor.state.doc.content.size, {
      type: 'paragraph',
      content: [{ type: 'text', text: 'After edit' }],
    })

    const jsonText = JSON.stringify(editor.getJSON())
    const separator = editor.getMarkdown().split('\n').find((line) => line.includes('---'))

    expect(jsonText).toContain('"align":"left"')
    expect(jsonText).toContain('"align":"center"')
    expect(jsonText).toContain('"align":"right"')
    expect(separator).toMatch(/^\|\s*:-{3,}\s*\|\s*:-{3,}:\s*\|\s*-{3,}:\s*\|$/)

    editor.destroy()
  })

  it('round-trips markdown images with alt, src, and title in official markdown mode', () => {
    const source = [
      'Before image',
      '',
      '![Planner board](https://picsum.photos/seed/planner-image-test/1200/600 "Planner Board")',
      '',
      'After image',
    ].join('\n')

    const editor = new Editor({
      extensions: [StarterKit, Image, Markdown],
      content: source,
      contentType: 'markdown',
    })

    const json = editor.getJSON()
    const md = editor.getMarkdown()
    const jsonText = JSON.stringify(json)

    expect(jsonText).toContain('"type":"image"')
    expect(jsonText).toContain('"src":"https://picsum.photos/seed/planner-image-test/1200/600"')
    expect(jsonText).toContain('"alt":"Planner board"')
    expect(jsonText).toContain('"title":"Planner Board"')
    expect(md).toContain('![Planner board](https://picsum.photos/seed/planner-image-test/1200/600 "Planner Board")')

    editor.destroy()
  })
})

describe('manuscript snapshots', () => {
  function open(content: string) {
    const editor = new Editor({
      extensions: [StarterKit.configure({ paragraph: false }), ProseParagraph, ...ManuscriptImages, Markdown],
      // TipTap needs a window to create a document from an empty string.
      ...(content ? { content, contentType: 'markdown' as const } : { content: { type: 'doc', content: [{ type: 'paragraph' }] } }),
    })
    // Headless TipTap has a view proxy but skips mount-time plugin registration.
    Object.defineProperty(editor, 'isDestroyed', { value: false })
    editor.registerPlugin(history())
    return editor
  }

  it('leaves formatted chat context untouched and rejects stale rewrites', () => {
    const editor = open('**春风拂面。**')
    editor.commands.setTextSelection({ from: 1, to: 6 })
    const original = editor.state
    expect(applySelectionAiResult(editor, original, undefined)).toBe(true)
    expect(editor.state.doc).toBe(original.doc)
    editor.commands.setContent('白雪漫天飘落。', { contentType: 'markdown' })
    editor.commands.setTextSelection({ from: 1, to: 6 })
    expect(applySelectionAiResult(editor, original, '春风拂面。')).toBe(false)
    expect(getOfficialMarkdown(editor)).toBe('白雪漫天飘落。')
    const current = editor.state
    editor.commands.setTextSelection(1)
    expect(applySelectionAiResult(editor, current, 'stale')).toBe(false)
    editor.commands.setTextSelection({ from: 1, to: 6 })
    expect(applySelectionAiResult(editor, editor.state, '雪')).toBe(true)
    expect(editor.state.doc.textContent).toBe('雪落。')
    editor.destroy()
  })

  it('keeps indentation, empty paragraphs and the original final newline', () => {
    const editor = open('　　')
    expect(getOfficialMarkdown(editor)).toBe('　　')
    editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }, { type: 'paragraph' }] })
    expect(getOfficialMarkdown(editor)).toBe('\n')
    editor.commands.setContent('new', { contentType: 'markdown' })
    expect(getOfficialMarkdown(editor, 'old\n')).toBe('new\n')
    expect(getOfficialMarkdown(editor, 'old')).toBe('new')
    editor.destroy()
  })

  it('keeps unambiguous prose readable without unescaping code or Markdown syntax', () => {
    const source = '开头。<旁白>他说[待定]5*3\n\n```txt\n&nbsp; \\[x\\] 5*3\n```'
    const editor = open(source)
    expect(getOfficialMarkdown(editor)).toBe(source)
    editor.commands.setContent({ type: 'doc', content: [{
      type: 'paragraph', content: [{ type: 'text', text: '[待定](url) *literal* \\' }],
    }] })
    const snapshot = getOfficialMarkdown(editor)!
    const reopened = open(snapshot)
    expect(reopened.state.doc.textContent).toBe(editor.state.doc.textContent)
    reopened.destroy()
    editor.destroy()
  })

  it('keeps list brackets escaped so they do not reopen as checkboxes', () => {
    const source = '- \\[ \\] 待定\n- \\[x\\] 甲\n- [备注] 乙'
    const editor = open(source)
    expect(getOfficialMarkdown(editor)).toBe(source)
    editor.commands.setContent('\\[ \\] 段落', { contentType: 'markdown' })
    expect(getOfficialMarkdown(editor)).toBe('[ ] 段落')
    editor.destroy()
  })

  it('escapes typed text that would lock the document as a footnote or comment', () => {
    for (const text of ['[^1]: 说明 文字', '[^1]: 说明', '<!-- 旁白 -->', '甲 <!-- 旁白 --> 乙', '甲 <!-- 乙']) {
      const editor = open('')
      editor.view.dispatch(editor.state.tr.insertText(text))
      const snapshot = getOfficialMarkdown(editor)!
      expect(requiresSourceView(snapshot)).toBe(false)
      const reopened = open(snapshot)
      expect(reopened.state.doc.textContent).toBe(text)
      reopened.destroy()
      editor.destroy()
    }
  })

  it('keeps a user-written &nbsp; line, with or without blank lines around it', () => {
    for (const source of ['甲\n\n&nbsp;\n\n乙', '甲\n\n&nbsp;\n\n&nbsp;\n\n乙', '甲  \n&nbsp;  \n乙', '&nbsp;', '> &nbsp;\n>\n> 乙']) {
      const editor = open(source)
      expect(getOfficialMarkdown(editor)).toBe(source)
      editor.destroy()
    }
    const editor = open('甲\n\n&nbsp;\n\n乙')
    editor.commands.setTextSelection(4)
    editor.view.dispatch(editor.state.tr.insertText('写'))
    expect(getOfficialMarkdown(editor)).toBe('甲\n\n写\n\n乙')
    editor.destroy()
  })

  it('leaves a text cursor after consecutive pasted images', () => {
    const editor = open('body')
    editor.commands.setTextSelection(5)
    insertImageNode(editor, 'one.png')
    insertImageNode(editor, 'two.png')
    editor.view.dispatch(editor.state.tr.insertText('next'))
    expect(getOfficialMarkdown(editor)).toBe('body\n\n![](one.png)\n\n![](two.png)\n\nnext')
    editor.destroy()
  })

  it('maps the caret through a same-file change and retains the earlier undo step', () => {
    const editor = open('a\n\none\n\ntwo')
    editor.commands.setTextSelection(7)
    editor.view.dispatch(editor.state.tr.insertText('!'))
    applyMarkdownReload(editor, 'above\n\none!\n\nchanged')
    expect(editor.state.selection.from).toBe(12)
    expect(editor.commands.undo()).toBe(true)
    expect(getOfficialMarkdown(editor)).toBe('above\n\none\n\nchanged')
    editor.destroy()
  })
})
