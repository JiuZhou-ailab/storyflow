// input: Novel document tabs, editor content, and review changes
// output: SSR regression coverage for the visible tab and editable manuscript surfaces
// pos: Verifies user-visible writing behavior without asserting implementation source text

import * as React from 'react'
import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { setupI18n } from '@craft-agent/shared/i18n/setupI18n'
import { TooltipProvider } from '@craft-agent/ui/tooltip'
import { I18nextProvider, initReactI18next } from 'react-i18next'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

const testI18n = setupI18n([initReactI18next]).cloneInstance({
  lng: 'en',
})

let NovelDocumentEditorPanel: typeof import('../NovelDocumentEditorPanel').NovelDocumentEditorPanel
let NovelDocumentTabStrip: typeof import('../NovelDocumentTabStrip').NovelDocumentTabStrip
let countMarkdownTextCharacters: typeof import('../NovelDocumentEditorPanel').countMarkdownTextCharacters

function renderLocalized(node: React.ReactNode): string {
  return renderToStaticMarkup(
    <TooltipProvider>
      <I18nextProvider i18n={testI18n}>{node}</I18nextProvider>
    </TooltipProvider>
  )
}

beforeAll(async () => {
  const editorModule = await import('../NovelDocumentEditorPanel')
  const tabStripModule = await import('../NovelDocumentTabStrip')
  NovelDocumentEditorPanel = editorModule.NovelDocumentEditorPanel
  NovelDocumentTabStrip = tabStripModule.NovelDocumentTabStrip
  countMarkdownTextCharacters = editorModule.countMarkdownTextCharacters
})

describe('novel writing workspace layout', () => {
  it('renders multiple closable files in one shared accessible tab header', () => {
    const html = renderLocalized(
      <NovelDocumentTabStrip
        files={[
          { path: '/novel/a.md', relativePath: 'a.md' },
          { path: '/novel/b.md', relativePath: 'b.md' },
        ]}
        activePath="/novel/b.md"
        onActivate={() => {}}
        onClose={() => {}}
        onCreateFile={() => {}}
        trailingActions={<button type="button">目录</button>}
      />
    )

    expect(html).toContain('role="tablist"')
    expect(html).toContain('role="tab"')
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain('a.md')
    expect(html).toContain('b.md')
    expect(html).toContain('data-workspace-action="create-file"')
    expect(html).toContain('aria-label="New file"')
    expect(html).toContain('title="New file"')
    expect(html).not.toContain('Where would you like to start?')
    expect(html).toContain('目录')
  })

  it('grows along the row it is embedded in, and keeps its own height when it heads a column', () => {
    const strip = (embedded: boolean) => {
      const html = renderLocalized(
        <NovelDocumentTabStrip files={[]} activePath={null} embedded={embedded} onActivate={() => {}} onClose={() => {}} />
      )
      return /data-panel-role="writing-file-tabs" class="([^"]*)"/.exec(html)![1]!.split(' ')
    }

    expect(strip(true)).toContain('flex-1')
    expect(strip(false)).not.toContain('flex-1')
    expect(strip(false)).toContain('h-[38px]')
  })

  it('hides the new-file control when the surface cannot create files', () => {
    const html = renderLocalized(
      <NovelDocumentTabStrip
        files={[{ path: '/novel/a.md', relativePath: 'a.md' }]}
        activePath="/novel/a.md"
        onActivate={() => {}}
        onClose={() => {}}
      />
    )

    expect(html).toContain('a.md')
    expect(html).not.toContain('data-workspace-action="create-file"')
    expect(html).not.toContain('aria-label="New file"')
  })

  it('renders unsaved indicators, overflow search trigger, and full-view controls on 10+ tabs', () => {
    const files = Array.from({ length: 12 }, (_, index) => ({
      path: `/novel/story/chapters/chapter-${index + 1}.md`,
      relativePath: `story/chapters/chapter-${index + 1}.md`,
    }))

    const normalHtml = renderLocalized(
      <NovelDocumentTabStrip
        files={files}
        activePath={files[10]!.path}
        dirtyPaths={new Set([files[2]!.path, files[10]!.path])}
        onActivate={() => {}}
        onClose={() => {}}
        onToggleMaximize={() => {}}
        forceOverflowMenu
      />
    )

    expect(normalHtml).toContain('data-testid="tab-overflow-trigger"')
    expect(normalHtml).toContain('data-testid="tab-dirty-dot"')
    expect(normalHtml).toContain('data-dirty="true"')
    expect(normalHtml).toContain('data-testid="right-workspace-maximize-toggle"')
    expect(normalHtml).toContain('aria-pressed="false"')
    expect(normalHtml).not.toContain('data-testid="right-workspace-return-to-chat"')

    const maximizedHtml = renderLocalized(
      <NovelDocumentTabStrip
        files={files}
        activePath={files[10]!.path}
        onActivate={() => {}}
        onClose={() => {}}
        leadingActions={<button type="button" data-testid="dir-toggle-slot">目录</button>}
        maximized
        onToggleMaximize={() => {}}
        onReturnToChat={() => {}}
        onRevealInFinder={() => {}}
        forceOverflowMenu
      />
    )

    expect(maximizedHtml).toContain('aria-pressed="true"')
    expect(maximizedHtml).toContain('data-testid="right-workspace-return-to-chat"')
    expect(maximizedHtml).toContain('data-testid="dir-toggle-slot"')
    expect(maximizedHtml).toContain('Return to chat')
  })

  it('renders the selected Markdown document in a single editable writing surface', () => {
    const html = renderLocalized(
      <NovelDocumentEditorPanel
        file={{ path: '/novel/story/chapters/chapter-01.md', relativePath: 'story/chapters/chapter-01.md' }}
        content={'# 第一章\n\n你好 world'}
        loading={false}
        saving={false}
        onChange={() => {}}
      />
    )

    expect(html).toContain('tiptap-editor--with-toolbar')
    expect(html).toContain('tiptap-editor--manuscript')
    expect(html).toContain('tiptap-editor--line-numbers')
    expect(html).toContain('Total 10 characters')
    // Readiness metadata carries identity without adding another visible title.
    expect(html).toContain('data-document-path="/novel/story/chapters/chapter-01.md"')
    expect(html).toContain('data-document-loading="false"')
    expect(html.replace(/<[^>]+>/g, '')).not.toContain('story/chapters/chapter-01.md')
    expect(html).not.toContain('Save')
    expect(html).not.toContain('Open')
    expect(html).not.toContain('Write')
    expect(html).not.toContain('Preview')
    expect(html).not.toContain('Source')
  })

  it('offers source view for hidden headers as well as read-only comments and footnotes', () => {
    const render = (content: string) => renderLocalized(
      <NovelDocumentEditorPanel
        file={{ path: '/novel/a.md', relativePath: 'a.md' }}
        content={content}
        loading={false}
        saving={false}
        onSwitchToSource={() => {}}
      />
    )
    expect(render('Body <!-- comment -->')).toContain('Switch to Source view</button>')
    const withHeader = render('---\ntitle: Chapter\n---\n\n正文')
    expect(withHeader).toContain('The file header is hidden.')
    expect(withHeader).toContain('Switch to Source view</button>')
    expect(render('正文')).not.toContain('Switch to Source view')
    expect(render('---\n---')).toContain('The file header is hidden.')
    expect(withHeader).toContain('Total 2 characters')
  })

  it('counts punctuation while folding ellipsis variants as one writing character', () => {
    expect(countMarkdownTextCharacters('他说：“你好。”')).toBe(8)
    expect(countMarkdownTextCharacters('番茄……起点......结束。')).toBe(9)
  })
})
