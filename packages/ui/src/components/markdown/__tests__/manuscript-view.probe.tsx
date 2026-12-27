// input: Browser layout and a single editor switching between chapter identities
// output: Toolbar, placeholder, accessibility and reading-position measurements
// pos: Renderer half of the isolated manuscript test
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { Editor } from '@tiptap/core'
import { TiptapMarkdownEditor } from '../TiptapMarkdownEditor'

export async function probe() {
  const host = document.body.appendChild(document.createElement('main'))
  const root = createRoot(host)
  const positions = new Map<string, { head: number; scrollTop: number }>()
  const text = '正文段落。\n\n'.repeat(300)
  async function show(name: string, content: string, loading = false) {
    flushSync(() => root.render(
      <TiptapMarkdownEditor contentIdentity={name} ariaLabel={name} content={content} positions={positions}
        loading={loading} placeholder="空章节" surface="manuscript" showLineNumbers showToolbar
        toolbarAccessory={<span style={{ display: 'block', width: 140 }}>视图</span>} />
    ))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  }

  host.style.width = '320px'
  await show('空.md', '')
  const toolbar = host.querySelector<HTMLElement>('.tiptap-toolbar-scroll')!
  const first = toolbar.querySelector('button')!
  const undoVisible = first.getBoundingClientRect().left >= toolbar.getBoundingClientRect().left
  const toolbarFrame = toolbar.closest<HTMLElement>('.tiptap-toolbar')!
  const toolbarOverflowX = getComputedStyle(toolbarFrame).overflowX
  const toolbarScrollable = toolbarFrame.scrollWidth > toolbarFrame.clientWidth
  const prose = host.querySelector<HTMLElement & { editor: Editor }>('.tiptap-prose')!
  const placeholder = () => {
    const style = getComputedStyle(prose.firstElementChild!, '::before')
    return style.content.includes('空章节') && style.display !== 'none' && style.position !== 'absolute'
  }
  const narrow = placeholder()
  host.style.width = '640px'
  const wide = placeholder()
  await show('第一章.md', text)
  const scroller = host.querySelector<HTMLElement>('.tiptap-editor-content')!
  prose.editor.commands.setTextSelection(703)
  scroller.scrollTop = 3000
  await show('人物.md', '角色')
  const other = [prose.getAttribute('aria-label'), scroller.scrollTop, prose.editor.state.selection.head]
  await show('第一章.md', '', true)
  await show('第一章.md', text)
  return {
    undoVisible, toolbarOverflowX, toolbarScrollable, narrow, wide, other,
    role: prose.getAttribute('role'), multiline: prose.getAttribute('aria-multiline'),
    restored: [prose.getAttribute('aria-label'), scroller.scrollTop, prose.editor.state.selection.head],
  }
}
