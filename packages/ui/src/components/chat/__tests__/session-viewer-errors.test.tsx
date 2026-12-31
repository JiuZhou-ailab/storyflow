import { expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { StoredMessage } from '@craft-agent/core'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
const { SessionViewer } = await import('../SessionViewer')

function render(messages: StoredMessage[]) {
  return renderToStaticMarkup(<SessionViewer session={{
    id: 'session', workspaceId: 'workspace', createdAt: 1, lastUsedAt: 1, messages,
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
  }} />)
}

it('masks error content before Markdown rendering and leaves info messages alone', () => {
  const html = render([
    { id: 'e', type: 'error', content: 'Failure apiKey=' + 'DemoValue631' },
    { id: 'i', type: 'info', content: 'apiKey=ExampleSetting' },
  ])
  expect(html).toContain('Failure apiKey=')
  expect(html).not.toContain('DemoValue631')
  expect(html).toContain('apiKey=ExampleSetting')
})

it('keeps a legacy error title while masking title and body separately', () => {
  const html = render([{
    id: 'legacy-error',
    type: 'error',
    errorTitle: 'Invalid API Key',
    content: 'Invalid API Key: Your request was rejected',
  }])
  expect(html).toContain('Invalid API Key: Your request was rejected')
  expect(html).toContain('Invalid API Key')
  expect(html).toContain('Your request was rejected')
})

it('renders an empty transcript', () => {
  expect(render([])).toContain('Storyflow')
})
