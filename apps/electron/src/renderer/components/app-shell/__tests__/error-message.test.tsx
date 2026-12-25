import { expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { setupI18n } from '@craft-agent/shared/i18n'
import { ErrorMessage } from '../ErrorMessage'

it('renders only masked card text and keeps technical details closed initially', () => {
  const sample = 'SyntheticExample42'
  const title = `Connection failed (token=${sample})`
  const html = renderToStaticMarkup(
    <I18nextProvider i18n={setupI18n()}>
      <ErrorMessage message={{
        id: 'error', role: 'error', timestamp: 1,
        errorTitle: title,
        content: `${title}: Request failed with apiKey=${sample}`,
        errorActions: [{ action: 'retry', key: 'retry', label: `Retry token=${sample}` }],
        errorDetails: ['Trace data'],
        errorOriginal: 'Long diagnostic output',
      }} />
    </I18nextProvider>,
  )
  expect(html).toContain('Connection failed (token=[REDACTED])')
  expect(html).toContain('>Request failed with apiKey=[REDACTED]</p>')
  expect(html).toContain('Retry token=[REDACTED]')
  expect(html).not.toContain(sample)
  expect(html).not.toContain('Trace data')
  expect(html).not.toContain('Long diagnostic output')
})

it('removes a legacy title before interpreting the body as a separate message', () => {
  const errorTitle = 'Invalid token'
  const html = renderToStaticMarkup(
    <I18nextProvider i18n={setupI18n()}>
      <ErrorMessage message={{
        id: 'legacy', role: 'error', timestamp: 1, errorTitle,
        content: errorTitle + ': Please try again',
      }} />
    </I18nextProvider>,
  )
  expect(html).toContain('>Please try again</p>')
})
