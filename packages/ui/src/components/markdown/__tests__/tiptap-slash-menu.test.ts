import { describe, it, expect } from 'bun:test'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { createSlashCommandItems, filterSlashCommandItems, SlashCommandPluginKey, TiptapSlashMenu } from '../TiptapSlashMenu'
import { RICH_BLOCK_EDIT_EVENT } from '../rich-block-events'

function createMockEditor() {
  const calls: string[] = []

  const chainApi = {
    focus: () => {
      calls.push('focus')
      return chainApi
    },
    setParagraph: () => {
      calls.push('setParagraph')
      return chainApi
    },
    toggleHeading: ({ level }: { level: number }) => {
      calls.push(`toggleHeading:${level}`)
      return chainApi
    },
    toggleBulletList: () => {
      calls.push('toggleBulletList')
      return chainApi
    },
    toggleOrderedList: () => {
      calls.push('toggleOrderedList')
      return chainApi
    },
    toggleTaskList: () => {
      calls.push('toggleTaskList')
      return chainApi
    },
    setBlockquote: () => {
      calls.push('setBlockquote')
      return chainApi
    },
    setHorizontalRule: () => {
      calls.push('setHorizontalRule')
      return chainApi
    },
    setCodeBlock: ({ language }: { language: string }) => {
      calls.push(`setCodeBlock:${language}`)
      return chainApi
    },
    insertContent: (payload: unknown) => {
      calls.push(`insertContent:${JSON.stringify(payload)}`)
      return chainApi
    },
    insertContentAt: (pos: number, payload: unknown) => {
      calls.push(`insertContentAt:${pos}:${JSON.stringify(payload)}`)
      return chainApi
    },
    setTextSelection: (selection: number | { from: number; to: number }) => {
      calls.push(`setTextSelection:${JSON.stringify(selection)}`)
      return chainApi
    },
    setNodeSelection: (pos: number) => {
      calls.push(`setNodeSelection:${pos}`)
      return chainApi
    },
    run: () => {
      calls.push('run')
      return true
    },
  }

  const editor = {
    state: {
      selection: {
        from: 5,
      },
      doc: {
        nodesBetween: () => {},
      },
    },
    can: () => ({
      setCodeBlock: () => true,
    }),
    isActive: () => false,
    getAttributes: () => ({}),
    chain: () => chainApi,
    emit: (event: string) => {
      calls.push(`emit:${event}`)
    },
  }

  return {
    editor: editor as unknown as Editor,
    calls,
  }
}

describe('tiptap slash menu', () => {
  it('only suggests commands at line start or after a space', () => {
    const editor = new Editor({
      extensions: [StarterKit, TiptapSlashMenu],
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    })
    try {
      const state = editor.state.reconfigure({ plugins: editor.extensionManager.plugins })
      const active = (text: string) => SlashCommandPluginKey.getState(state.apply(state.tr.insertText(text))).active
      expect(active('他/她走了')).toBe(false)
      expect(active('2026/12/22')).toBe(false)
      expect(active('进度1/2')).toBe(false)
      expect(active('/2')).toBe(true)
      expect(active('正文 /2')).toBe(true)
      expect(active('\u3000/2')).toBe(true)
      expect(active('\u3000\u3000/标题')).toBe(true)
      expect(active('正文\u3000/2')).toBe(true)
      expect(active('正文\u00a0/2')).toBe(true)
      expect(active('正文\u00a0/标题')).toBe(true)

      const formatted = state.tr.insertText('进度1/2').addMark(1, 4, editor.schema.marks.bold.create())
      expect(SlashCommandPluginKey.getState(state.apply(formatted)).active).toBe(false)
      const line = state.tr.insertText('正文').replaceSelectionWith(editor.schema.nodes.hardBreak.create()).insertText('/2')
      expect(SlashCommandPluginKey.getState(state.apply(line)).active).toBe(true)
    } finally {
      editor.destroy()
    }
  })

  it('filters by title, description, and aliases', () => {
    const { editor } = createMockEditor()
    const items = createSlashCommandItems(editor)

    expect(filterSlashCommandItems(items, 'heading').some((item) => item.id === 'heading-1')).toBe(true)
    expect(filterSlashCommandItems(items, 'divider').some((item) => item.id === 'horizontal-rule')).toBe(true)
    expect(filterSlashCommandItems(items, 'flow').some((item) => item.id === 'mermaid-code-block')).toBe(true)
    expect(filterSlashCommandItems(items, 'checklist').some((item) => item.id === 'task-list')).toBe(true)
  })

  it('returns all items for empty query and includes icons', () => {
    const { editor } = createMockEditor()
    const items = createSlashCommandItems(editor)
    const filtered = filterSlashCommandItems(items, '   ')

    expect(filtered.length).toBe(items.length)
    expect(filtered.every((item) => item.icon.length > 0)).toBe(true)
    expect(filtered.some((item) => (item as { group: string }).group === 'Visual')).toBe(false)
  })

  it('maps commands to expected chain calls', async () => {
    const { editor, calls } = createMockEditor()
    const items = createSlashCommandItems(editor)

    const heading = items.find((item) => item.id === 'heading-1')
    heading?.run(editor)
    expect(calls.slice(-3)).toEqual(['focus', 'toggleHeading:1', 'run'])

    const code = items.find((item) => item.id === 'code-block')
    code?.run(editor)
    expect(calls).toContain('insertContentAt:5:{"type":"codeBlock","attrs":{"language":"plaintext"},"content":[{"type":"text","text":" "}]}')
    expect(calls).toContain('setTextSelection:{"from":6,"to":6}')

    const taskList = items.find((item) => item.id === 'task-list')
    taskList?.run(editor)
    expect(calls.slice(-3)).toEqual(['focus', 'toggleTaskList', 'run'])

    const quote = items.find((item) => item.id === 'blockquote')
    quote?.run(editor, 5)
    expect(calls.slice(-4)).toEqual(['focus', 'setTextSelection:5', 'setBlockquote', 'run'])
    expect(calls).not.toContain('toggleBlockquote')

    const mermaid = items.find((item) => item.id === 'mermaid-code-block')
    mermaid?.run(editor, 5)
    await Promise.resolve()

    expect(calls).toContain('insertContentAt:5:{"type":"mermaidBlock","attrs":{"code":"graph TD\\n  A[Start] --> B[End]"}}')
    expect(calls).toContain('setNodeSelection:5')
    expect(calls).toContain(`emit:${RICH_BLOCK_EDIT_EVENT}`)

    const latex = items.find((item) => item.id === 'latex-code-block')
    latex?.run(editor, 5)
    await Promise.resolve()

    expect(calls).toContain('insertContentAt:5:{"type":"latexBlock","attrs":{"code":"E = mc^2"}}')
  })
})

it('searches translated slash titles and retains English shortcuts', () => {
  const { editor } = createMockEditor()
  const items = createSlashCommandItems(editor, (key, fallback) => {
    if (key === 'editor.heading-1') return '一级标题'
    if (key === 'editor.groupFormat') return '格式'
    return fallback
  })
  const headings = filterSlashCommandItems(items, '标题')
  expect(headings.map(item => [item.title, item.group])).toEqual([['一级标题', '格式']])
  expect(filterSlashCommandItems(items, 'h1')).toEqual(headings)
  expect(filterSlashCommandItems(items, 'Heading 1')).toEqual(headings)
})
