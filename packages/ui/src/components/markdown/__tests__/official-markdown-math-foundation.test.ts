import { describe, it, expect } from 'bun:test'
import { Editor } from '@tiptap/core'
import { history } from '@tiptap/pm/history'
import StarterKit from '@tiptap/starter-kit'
import { Mathematics } from '@tiptap/extension-mathematics'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import Image from '@tiptap/extension-image'
import { Markdown } from '@tiptap/markdown'
import {
  createTiptapTableKit,
  ManuscriptImages,
  parseManuscript,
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

  function openMath(content: string) {
    return new Editor({
      extensions: [StarterKit.configure({ paragraph: false }), ProseParagraph, Mathematics, Markdown],
      onBeforeCreate({ editor }) {
        editor.options.content = parseManuscript(editor, content)
      },
    })
  }

  it('normalizes one-line $$...$$ and protects currency ranges', () => {
    const source = 'Inline $$x$$, money $100, range $2M–$4M, formula $$E=mc^2$$'

    const editor = openMath(source)
    const normalized = editor.getMarkdown()
    expect(normalized).toContain('Inline $x$')
    expect(normalized).toContain('money $100')
    expect(normalized).toContain('range $2M–$4M')
    expect(normalized).toContain('formula $E=mc^2$')
    const code = '`$$x$$`\n\n```txt\n$5 ¤5 $$x$$\n```'
    editor.commands.setContent(parseManuscript(editor, code))
    expect(editor.getMarkdown()).toBe(code.replaceAll('$$x$$', '$x$'))
    editor.destroy()
  })

  it.each([
    ['**单价：**$5，共两件。', '单价：$5，共两件。'],
    ['- **单价：**$5\n- **运费：**$2', '单价：$5运费：$2'],
    ['## **单价：**$5', '单价：$5'],
    ['*“走吧。”*$5', '“走吧。”$5'],
    ['2*$5*3', '2*$5*3'],
    ['花了\\*\\*$5\\*\\*元', '花了**$5**元'],
  ])('preserves emphasis and literal stars around amounts after reopening %s', (source, visible) => {
    const editor = openMath(source)
    const saved = editor.getMarkdown()
    const reopened = openMath(saved)
    expect(saved).toBe(source.replaceAll('\\*', '*'))
    expect(reopened.getJSON()).toEqual(editor.getJSON())
    expect(reopened.state.doc.textContent).toBe(visible)
    reopened.destroy()
    editor.destroy()
  })

  it('keeps adjacent currency symbols when every single-symbol marker is taken', () => {
    const symbols = Array.from({ length: 33 }, (_, i) => String.fromCharCode(0x20a0 + i)).join('')
    const source = symbols + '\n\n₠₡₡₠$5₡ ₡$6₠ **单价：**$7'
    const editor = openMath(source)
    expect(editor.getMarkdown()).toBe(source)
    expect(editor.state.doc.textContent).toBe(symbols + '₠₡₡₠$5₡ ₡$6₠ 单价：$7')
    editor.destroy()
  })

  it('matches main when editing mixed formula paragraphs (seed 547)', () => {
    const fragments = [
      '前 $$x$$ 后', '$$u$$ 又 $$v$$', '引出 $$\ny\n$$ 结论', '$$\nz\n$$',
      '前 $$x$$ 后 $$\ny\n$$ 尾', '代码 `$$` 之后 $$\na\n$$',
      '共\n$$100，走了', '$$50 整', '```txt\n$$\n代码 $$k$$\n```', '`$$x$$` 文',
      '> 引用 $$\n> a\n> $$ 结束', '- 列表 $$\n  b\n  $$ 结束', '> 金额 $$100', '- 单价 $$50',
      '$$\na\n\nb\n$$', "$$\n\\text{`a'} + x_1 * y_1\n$$", '$$\n\\text{\\$5} + x_1\n$$',
      '共 $$100', '花了$$100，走了', '又花$$50 整', '# 题', '付$5，见 $$\nx_1 * y_1 \\\\ \\{b\\}\n$$ 后',
      '**单价：**$5，共两件。', '*“走吧。”*$5', '_甲_$5', '**价格：**$2M–$4M',
    ]
    const editor = openMath('正文')
    Object.defineProperty(editor, 'isDestroyed', { value: false })
    // Frozen main (4006fdf2) normalization for these fragments. No literal
    // currency signs in this corpus, so main's save-time replacement is safe.
    const save = (source: string, baseline: boolean) => {
      if (baseline) {
        const formulas: string[] = []
        const normalized = source
          .replace(/\$\$([^\n]+?)\$\$/g, (_, latex) => '@@' + formulas.push(latex) + '@@')
          .replace(/\$(?=\d)/g, '¤')
          .replace(/@@(\d+)@@/g, (_, n) => '$' + formulas[n - 1] + '$')
        editor.commands.setContent(normalized, { contentType: 'markdown' })
      } else {
        editor.commands.setContent(parseManuscript(editor, source))
      }
      editor.view.dispatch(editor.state.tr.insertText('改', editor.state.doc.content.size - 1))
      return getOfficialMarkdown(editor)!
    }
    let seed = 547
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
    for (let i = 0; i < 100; i++) {
      const source = Array.from({ length: 8 }, () =>
        fragments[Math.floor(random() * fragments.length)]! + (random() < 0.5 ? '\n' : '\n\n')
      ).join('') + '末段'
      const saved = save(source, false)
      expect(saved).toBe(save(source, true).replaceAll('¤', '$'))
      expect(saved).not.toContain('\uFEFF')
    }
    editor.destroy()
  })

  it('restores dollars in text, code, links and math without touching literal markers', () => {
    const source = '¤5 \ue000 \ue001 @@CA_INLINE_MATH_0@@ $5\n\n`$6` [价$7](https://example.org/$8 "$9")\n\n```txt\n$10\n```\n\n$$\n\\text{\\$11}\n$$'
    const editor = openMath(source)
    expect(editor.getMarkdown()).toBe(source)
    expect(JSON.stringify(editor.getJSON())).not.toContain('\ue002')
    applyMarkdownReload(editor, source + '\n\n$12')
    expect(editor.getMarkdown()).toBe(source + '\n\n$12')
    editor.destroy()
  })

  it.each([
    ['$$\n\\begin{aligned}\na_1 &= b_1 \\\\\n\nc_1 &= \\{d\\}\n\\end{aligned}\n$$', undefined],
    ["$$\n\\text{`a'} + x_1 * y_1\n$$", undefined],
    ["式 $$\\text{`a'} x_1$$ 尾", "式 $\\text{`a'} x_1$ 尾"],
    ['$$\na\n\nb\n$$\n因此正文 $$c$$ 尾', '$$\na\n\nb\n$$\n\n因此正文 $c$ 尾'],
    ['$$\n\\text{\\$5} + x_1\n$$', undefined],
    ['付$5，见 $$\nx_1 * y_1 \\\\ \\{b\\}\n$$ 后', '付$5，见 \n\n$$\nx_1 * y_1 \\\\ \\{b\\}\n$$\n\n 后'],
    ['共 $$100\n# 题\n式 $$a$$ 尾', '共 $$100\n\n# 题\n\n式 $a$ 尾'],
    ['共 $$100\n- 式 $$a$$ 尾', '共 $$100\n\n- 式 $a$ 尾'],
    ['共 $$100，走了\n$$\ny\n$$\n尾', '共 $$100，走了\n\n$$\ny\n$$\n\n尾'],
    ['共$$100，走了\n式 $$a$$ 尾', '共$$100，走了\n式$a$ 尾'],
    ['花了$$100，走了\n又花$$50 整', undefined],
    ['价 \\$$100\n又 \\$$50', '价 $$100\n又 $$50'],
    ['说 $$\n\n中间正文\n\n又 $$a$$ 尾', '说 \n$$\n\n中间正文\n\n又 $a$ 尾'],
    ['共 $$100 和 `$$`', '共 $100 和 `$\\`'],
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
    ['[甲](https://a.cn/$$a$$)\n\n正文\n\n[乙](https://b.cn/$$b$$)', '[甲](https://a.cn/$a$)\n\n正文\n\n[乙](https://b.cn/$b$)'],
  ] as const)('matches main when editing below %j', (source, expected) => {
    const editor = openMath(source + '\n\n末段')
    editor.view.dispatch(editor.state.tr.insertText('Q', editor.state.doc.content.size - 1))
    const saved = editor.getMarkdown()
    editor.destroy()
    expect(saved).toBe((expected ?? source) + '\n\n末段Q')
  })

  it.each([
    '``$$2+3$$``',
    '    $$2$$',
    '-   item\n    ```txt\n    $$2$$\n    ```',
    '[文](http://a.com/$$2$$)',
    '\\$$2$$',
  ])('never adds a BOM while editing after %j', literal => {
    const editor = openMath(literal + '\n\n正文')
    editor.view.dispatch(editor.state.tr.insertText('Q', editor.state.doc.content.size - 1))
    const saved = editor.getMarkdown()
    expect(saved).not.toContain('\uFEFF')
    expect(saved).toContain('$2')
    expect(saved).toEndWith('正文Q')
    editor.destroy()
  })

  it.each([
    ['花了$5，剩下$三块', 0, undefined],
    ['剩下$三块，花了$5', 0, undefined],
    ['$5 ¤5', 0, undefined],
    ['从$5 到$6，共$7', 0, undefined],
    ['公式 $x$ 价 $5 和 $6', 1, undefined],
    ['a $2x$ b', 0, undefined],
    ['a $2\\text{元}$ b', 0, 'a $2\\\\text{元}$ b'],
    ['a $$2 + 3$$ b', 1, 'a $2 + 3$ b'],
    ['$$2 + 3$$', 1, '$2 + 3$'],
    ['共$$x$$2个', 1, '共$x$2个'],
  ] as const)('tells money from formulas: %s', (source, formulas, saved) => {
    const editor = openMath(source)
    let count = 0
    editor.state.doc.descendants(node => { if (node.type.name === 'inlineMath') count++ })
    expect(count).toBe(formulas)
    expect(editor.getMarkdown()).toBe(saved ?? source)
    editor.destroy()
  })

  it('round-trips official math without inlineMath placeholder leakage', () => {
    const source = 'Inline $$x$$ and value $100 and range $2M–$4M. ¤5\n\n$$E=mc^2$$'
    const editor = openMath(source)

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
