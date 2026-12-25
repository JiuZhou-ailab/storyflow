import { beforeAll, expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { setupI18n } from '@craft-agent/shared/i18n/setupI18n'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { documentModel, releaseDocument, updateDocument, type DocumentState } from '../text-document-state'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
const i18n = setupI18n([initReactI18next]).cloneInstance({ lng: 'zh-Hans' })
let TextDocumentBar: typeof import('../TextDocument').TextDocumentBar
beforeAll(async () => {
  TextDocumentBar = (await import('../TextDocument')).TextDocumentBar
})

function bar(state: Partial<DocumentState>, path = '/feedback.txt') {
  const model = documentModel('test', { path })
  updateDocument(model, { loading: false, ...state })
  const html = renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <TextDocumentBar model={model} state={model.state} save={async () => false} />
    </I18nextProvider>,
  )
  updateDocument(model, { content: '', conflict: false })
  releaseDocument(model)
  return html
}

it('waits for permissions before reporting read-only', () => {
  const html = bar({ loading: true })
  expect(html).not.toContain('只读')
  expect(html).toContain('正在加载…')
})

it('only promises a retained draft when there are local changes', () => {
  const first = bar({ error: 'missing' })
  expect(first).not.toContain(i18n.t('textDocument.missing'))
  expect(first).toContain(i18n.t('common.retry'))
  expect(bar({ error: 'missing', content: 'draft', readOnly: false })).toContain(i18n.t('textDocument.missing'))
})

for (const [error, key] of [
  ['Unsupported text encoding', 'encoding'], ['Mixed or unsupported line endings', 'lineEndings'],
  ['Error: EACCES: permission denied', 'permission'], ['ENOSPC', 'diskFull'], ['EBUSY', 'busy'],
  ['File is too large to read as text', 'limit'],
]) {
  it(`explains ${error} in the active locale`, () => {
    const html = bar({ error })
    expect(html).not.toContain(`>${error}<`)
    expect(html).toContain(i18n.t(`textDocument.${key}`))
  })
}

it('offers retry with the permission fix after a rejected save', () => {
  const html = bar({ readOnly: false, content: 'draft', saveFailure: { content: 'draft', message: 'Error: EACCES: permission denied' } })
  expect(html).toContain(i18n.t('textDocument.permission'))
  expect(html).toContain(i18n.t('common.retry'))
  expect(html).not.toContain('EACCES')
})

it('identifies the control character to delete before saving', () => {
  const message = 'Error: Remove the unsupported control character U+000C before saving.'
  const html = bar({ readOnly: false, content: 'a\f', saveFailure: { content: 'a\f', message } })
  expect(html).toContain('请删除控制字符 U+000C 后再保存')
  expect(html).not.toContain('权限')
})

it('keeps the original reason for unrecognized failures', () => {
  expect(bar({ error: 'Error: Invalid Unicode' })).toContain('Error: Invalid Unicode')
})

it('counts plain text literally and excludes Markdown markers and hidden headers in source', () => {
  expect(bar({ content: '*甲* 乙……' })).toContain('总字数 5')
  expect(bar({ content: '---\ntitle: A\n---\n# 甲\n\n**乙**……' }, '/chapter.md')).toContain('总字数 3')
  expect(bar({ content: '' })).toContain('总字数 0')
  expect(bar({ loading: true })).not.toContain('总字数')
  expect(bar({ error: 'missing' })).not.toContain('总字数')
  expect(bar({ content: '第一页', page: { index: 0, count: 3 } })).not.toContain('总字数')
})

it('distinguishes external document, archive, video and unknown formats', async () => {
  const { externalFileIcon } = await import('../external-file-icon')
  const { FileText, FileArchive, FileVideo, File } = await import('lucide-react')
  expect(externalFileIcon('文稿.DOCX')).toBe(FileText)
  expect(externalFileIcon('文稿.zip')).toBe(FileArchive)
  expect(externalFileIcon('视频.mkv')).toBe(FileVideo)
  expect(externalFileIcon('未知.bin')).toBe(File)
})

it('names the normal file action reload, reserving retry for failures', async () => {
  const { WorkspaceFileHeaderActions } = await import('../../workspace/WorkspaceFileHeaderActions')
  const { TooltipProvider } = await import('@craft-agent/ui')
  const html = renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <TooltipProvider><WorkspaceFileHeaderActions path="/feedback.txt" onRefresh={() => {}} /></TooltipProvider>
    </I18nextProvider>,
  )
  expect(html).toContain('aria-label="重新载入"')
  expect(html).not.toContain('重试')
})
