import { expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { setupI18n } from '@craft-agent/shared/i18n/setupI18n'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { WorkspaceFileTreeRow, WorkspaceFileTreeRowContext } from '../WorkspaceFileTreeRow'

it('highlights only the open file, independently of folder or stale tree selection', () => {
  function render(type: 'root' | 'file', path: string, selectedPath?: string) {
    return renderToStaticMarkup(
      <WorkspaceFileTreeRowContext.Provider value={{ selectedPath, labels: { rename: 'Rename', delete: 'Delete' } }}>
        <WorkspaceFileTreeRow node={{
          data: { type, path, name: 'Entry', relativePath: path, fileCount: 0 },
          isSelected: true, isLeaf: type === 'file',
        } as never} style={{}} tree={null as never} />
      </WorkspaceFileTreeRowContext.Provider>,
    )
  }
  expect(render('file', '/a.md', '/a.md')).toContain('data-active="true"')
  expect(render('file', '/a.md', '/b.md')).not.toContain('data-active')
  expect(render('file', '/a.md')).not.toContain('data-active')
  const folder = render('root', '', '/a.md')
  expect(folder).not.toContain('data-active')
  expect(folder).not.toContain('bg-foreground/[0.07]')
})

it('names both folder actions in the active language', () => {
  const i18n = setupI18n([initReactI18next]).cloneInstance({ lng: 'zh-Hans' })
  for (const isOpen of [true, false]) {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <WorkspaceFileTreeRowContext.Provider value={{ labels: { rename: '重命名', delete: '删除' } }}>
          <WorkspaceFileTreeRow node={{
            data: { type: 'directory', name: '章节', relativePath: '章节', fileCount: 0 },
            isOpen, isLeaf: false,
          } as never} style={{}} tree={null as never} />
        </WorkspaceFileTreeRowContext.Provider>
      </I18nextProvider>,
    )
    expect(html).toContain(isOpen ? 'aria-label="折叠文件夹"' : 'aria-label="展开文件夹"')
  }
})
