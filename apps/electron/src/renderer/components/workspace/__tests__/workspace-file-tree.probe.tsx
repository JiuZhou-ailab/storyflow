import { createRoot } from 'react-dom/client'
import { WorkspaceFileTree } from '../WorkspaceFileTree'

export async function probe() {
  Object.assign(window, { electronAPI: { getRuntimeEnvironment: () => 'desktop' } })
  const events: string[] = []
  const files = Array.from({ length: 12 }, (_, i) => `上卷/第${i + 1}章.md`).concat('草稿.md')
  createRoot(document.body.appendChild(document.createElement('main'))).render(
    <WorkspaceFileTree fitContent workspaceId="book" workspaceName="项目" rootPath="/book"
      files={files.map(relativePath => ({ relativePath, path: '/book/' + relativePath }))}
      directories={[]} expandedIds={new Set(['writing:project:book'])}
      labels={{ rename: '重命名', delete: '删除' }}
      onExpandedChange={() => events.push('toggle')}
      onSelectFile={() => events.push('open')}
      onDeleteEntry={() => events.push('delete')}
      onRenameEntry={(_, name) => { events.push(name) }}
    />,
  )
  async function waitFor(selector: string) {
    for (let i = 0; i < 100; i++) {
      const element = document.querySelector<HTMLElement>(selector)
      if (element) return element
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(selector)
  }
  const filter = await waitFor('main input') as HTMLInputElement
  async function search(term: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(filter, term)
    filter.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  }
  await search('章')
  const height = document.querySelector('[role=tree] > div')?.clientHeight
  await search('不存在')
  const empty = document.querySelector('[role=status]')?.textContent
  document.querySelector<HTMLButtonElement>('main button')?.click()
  await new Promise(resolve => requestAnimationFrame(resolve))
  const cleared = filter.value === ''
  if (!cleared) await search('')
  async function menu(title: string, index: number) {
    const row = await waitFor(`[title="${title}"]`)
    row.closest<HTMLElement>('[role=treeitem]')?.focus()
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await waitFor('[role=menuitem]')
    document.querySelectorAll<HTMLElement>('[role=menuitem]')[index].click()
    await waitFor('body:not(:has([role=menuitem]))')
    if (index === 0) await waitFor(`input[aria-label="${title}"]`)
  }
  await menu('草稿.md', 1)
  await menu('草稿.md', 0)
  const input = document.querySelector<HTMLInputElement>('input[aria-label="草稿.md"]')
  const selection = document.activeElement === input ? input?.selectionEnd : null
  if (input) {
    input.value = '第二章 相遇'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  }
  await menu('上卷', 0)
  return { events, selection, height, empty, cleared }
}
