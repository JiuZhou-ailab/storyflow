import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Provider, createStore } from 'jotai'
import { TooltipProvider } from '@craft-agent/ui/tooltip'
import { TabOverflowSearchPopover } from '../../right-sidebar/TabOverflowSearchPopover'
import { ResizableColumn } from '../ResizableColumn'
import SettingsNavigator from '@/pages/settings/SettingsNavigator'
import { ActivityRail } from '../ActivityRail'
import { FocusProvider } from '@/context/FocusContext'
import { setupI18n } from '@craft-agent/shared/i18n'
import { initReactI18next } from 'react-i18next'
import type { Workspace } from '../../../../shared/types'

async function run() {
  await setupI18n([initReactI18next]).changeLanguage('en')
  const opened: string[] = []
  const lists: boolean[] = []
  const calls: string[] = []
  const listeners = new Set<(event: any) => void>()
  const api = {
    listSessionsByWorkspace: async (id: string) => {
      calls.push(id)
      await new Promise(resolve => setTimeout(resolve, 400))
      if (id === 'empty') return []
      if (id === 'broken') throw new Error('Session list unavailable')
      return [{ id: `session-${id}`, workspaceId: id, name: `Pinned ${id}`, isPinned: true, createdAt: 1, lastMessageAt: 1, messageCount: 1, messages: [] }]
    },
    getActiveSessions: async () => [],
    getUnreadSummary: async () => ({ hasUnreadByWorkspace: {} }),
    onUnreadSummaryChanged: () => () => {},
    onSessionEvent: (listener: (event: any) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
  }
  Object.defineProperty(window, 'electronAPI', { value: api, configurable: true })
  const root = createRoot(document.getElementById('root')!)
  const store = createStore()
  const projects: Workspace[] = ['alpha', 'beta'].map(id => ({ id, name: id, slug: id, rootPath: `/fixture/${id}`, createdAt: 1 }))
  const draw = (workspaces: Workspace[]) => flushSync(() => root.render(
    <Provider store={store}><FocusProvider><ActivityRail workspaces={workspaces} activeItem="writing" onSelectSession={() => {}}
      onOpenProject={id => opened.push(id)} onBrowseSessions={archived => lists.push(archived)} /></FocusProvider></Provider>,
  ))
  const settle = () => new Promise(resolve => setTimeout(resolve, 650))
  const check = (condition: unknown, message: string) => { if (!condition) throw new Error(message) }
  try {
    draw(projects)
    await new Promise(resolve => setTimeout(resolve, 100))
    const expand = document.querySelector<HTMLButtonElement>('button[aria-label="Toggle alpha"]')
    check(expand, 'Project expansion must be available during metadata loading')
    expand!.click()
    document.querySelector<HTMLButtonElement>('button[aria-label="Project: alpha"]')!.click()
    check(opened.join() === 'alpha', 'Project name opens once, disclosure only expands')
    const clickText = (label: string) => Array.from(document.querySelectorAll('button')).find(button => button.textContent === label)!.click()
    clickText('Filter Chats')
    clickText('Archived chats')
    check(lists.join() === 'false,true', 'Rail must expose both session lists')
    await new Promise(resolve => setTimeout(resolve, 500))
    check(calls.filter(id => id === 'alpha').length === 1 && calls.filter(id => id === 'beta').length === 1, 'Initial catalog must query each project once')
    check(document.body.textContent?.includes('Pinned alpha') && document.body.textContent?.includes('Pinned beta'), 'Collapsed projects must retain cross-project pinned conversations')
    draw(projects.map(p => ({ ...p, name: `${p.name} renamed`, lastAccessedAt: 20 })))
    await settle()
    check(calls.filter(id => id === 'alpha').length === 1 && calls.filter(id => id === 'beta').length === 1, 'Display-only catalog updates must not refetch project histories')
    draw(projects.map(p => p.id === 'alpha' ? { ...p, rootPath: '/fixture/relinked' } : { ...p }))
    await settle()
    check(calls.filter(id => id === 'alpha').length === 2 && calls.filter(id => id === 'beta').length === 1, 'Relinking must refresh only the changed project')
    draw(projects.map(p => ({ ...p, rootAvailable: false })))
    await settle()
    const beforeRecovery = calls.length
    draw(projects)
    await settle()
    check(calls.length === beforeRecovery + 2, 'Recovered project roots must reload histories')
    const beforeEvent = calls.filter(id => id === 'beta').length
    for (const listener of listeners) listener({ type: 'session_pinned', sessionId: 'other' })
    await settle()
    check(calls.filter(id => id === 'beta').length === beforeEvent + 1, 'Session events must still refresh cached cross-project pins')
    draw(['empty', 'broken'].map(id => ({ ...projects[0]!, id, name: id })))
    for (const name of ['empty', 'broken']) {
      document.querySelector<HTMLButtonElement>(`button[aria-label="Toggle ${name}"]`)!.click()
    }
    await settle()
    clickText('Open project')
    check(opened.at(-1) === 'empty', 'The empty state opens its project')
    check(document.querySelector('[role="alert"] button'), 'Failed sessions must retain retry')

    let activated = ''
    const items = Array.from({ length: 12 }, (_, index) => ({ id: 'chapter ' + index, title: 'Chapter ' + index }))
    flushSync(() => root.render(
      <TooltipProvider>
        <TabOverflowSearchPopover items={items} activeId={items[11]!.id} onActivate={item => { activated = item.id }} onClose={() => {}} />
      </TooltipProvider>,
    ))
    document.querySelector<HTMLButtonElement>('[data-testid="tab-overflow-trigger"]')!.click()
    await settle()
    const input = document.querySelector<HTMLInputElement>('[data-testid="tab-overflow-search"]')!
    const key = (target: Element, key: string, isComposing = false) => target.dispatchEvent(
      new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true }),
    )
    check(key(input, 'ArrowDown', true) && key(input, 'Enter', true) && !activated, 'IME selection must not activate a tab')
    check(input.role === 'combobox' && document.getElementById(input.getAttribute('aria-controls')!)?.role === 'listbox', 'Search controls the listbox')
    flushSync(() => { key(input, 'ArrowDown') })
    const candidate = document.getElementById(input.getAttribute('aria-activedescendant')!)
    check(candidate?.dataset.tabOverflowItem === items[0]!.id && candidate?.getAttribute('aria-selected') === 'true', 'Highlight wraps and is announced')
    key(input, 'Enter')
    check(activated === items[0]!.id, 'Enter opens the announced chapter')

    const widths: number[] = []
    flushSync(() => root.render(
      <ResizableColumn mode="document-dock" role="document" width={460} sashLabel="Resize" onResizeStart={() => {}}
        keyboardResize={{ min: 450, max: 465, onChange: width => widths.push(width) }}>
        <div />
      </ResizableColumn>,
    ))
    const sash = document.querySelector<HTMLElement>('[role="separator"]')!
    check(sash.tabIndex === 0 && sash.ariaValueNow === '460' && sash.ariaValueMin === '450' && sash.ariaValueMax === '465', 'Focusable bounded separator')
    key(sash, 'ArrowLeft')
    key(sash, 'ArrowRight')
    check(widths.join() === '465,450', 'Left edge grows leftwards within bounds')

    const settings = (selectedSubpage: 'workspace' | 'permissions') => flushSync(() => root.render(
      <SettingsNavigator selectedSubpage={selectedSubpage} onSelectSubpage={() => {}} />,
    ))
    settings('workspace')
    const group = document.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    check(group.ariaExpanded === 'true', 'Project settings open on entry')
    flushSync(() => group.click())
    check(group.ariaExpanded === 'false', 'User can collapse the selected group')
    settings('permissions')
    await settle()
    check(group.ariaExpanded === 'true', 'Selecting another project page reopens the group')
    return { calls, pinnedVisible: true, relinkRefreshed: true, eventRefreshed: true }
  } finally { root.unmount() }
}
run().then(result => parent.postMessage({ railProbe: { result } }, '*'), error => parent.postMessage({ railProbe: { error: String(error) } }, '*'))
