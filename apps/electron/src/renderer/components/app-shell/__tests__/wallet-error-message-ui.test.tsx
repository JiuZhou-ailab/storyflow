import { describe, expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { setupI18n } from '@craft-agent/shared/i18n'
import { normalizeManagedDefaultGatewayAuthError } from '../../../../../../../packages/server-core/src/sessions/managed-gateway-auth-error'
import { ErrorMessage } from '../ErrorMessage'
import type { Message } from '../../../../shared/types'

function toMessage(typedError: Awaited<ReturnType<typeof normalizeManagedDefaultGatewayAuthError>>): Message {
  return {
    id: 'err-1',
    role: 'error',
    content: typedError.message,
    timestamp: 1,
    errorCode: typedError.code,
    errorTitle: typedError.title,
    errorDetails: typedError.details,
    errorOriginal: typedError.originalError,
    errorCanRetry: typedError.canRetry,
    errorActions: typedError.actions,
  }
}

describe('wallet error message rendering', () => {
  it('renders 503 wallet_unavailable with Retry button and 402 wallet rejections with Open Wallet button', async () => {
    const i18n = setupI18n()
    await i18n.changeLanguage('zh-Hans')
    try {
      const unavailableError = await normalizeManagedDefaultGatewayAuthError(
        {
          code: 'service_error',
          title: 'Service Error',
          message: 'Service Error',
          actions: [],
          canRetry: true,
          originalError: '503 {"error":{"code":"wallet_unavailable","type":"wallet_unavailable","retryable":false}}',
        },
        'storyflow-managed',
        async () => { throw new Error('must not renew') },
      )
      const unavailableHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ErrorMessage message={toMessage(unavailableError)} onRetry={() => {}} />
        </I18nextProvider>,
      )
      expect(unavailableHtml).toContain('钱包服务暂时不可用，请稍后重试。')
      expect(unavailableHtml).toContain('重试')
      expect(unavailableHtml).not.toContain('打开钱包')

      const collecting = await normalizeManagedDefaultGatewayAuthError(
        { ...unavailableError, originalError: '402 {"error":{"code":"wallet_payment_collecting","retryable":false}}' },
        'storyflow-managed',
        async () => { throw new Error('must not renew') },
      )
      const collectingHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ErrorMessage message={toMessage(collecting)} onRetry={() => {}} />
        </I18nextProvider>,
      )
      expect(collectingHtml).toContain('正在补扣之前的费用，请稍后重试。')
      expect(collectingHtml).toContain('>重试<')
      expect(collectingHtml).not.toContain('补充积分')

      const dueError = await normalizeManagedDefaultGatewayAuthError(
        {
          code: 'billing_error',
          title: 'Payment Required',
          message: 'Payment Required',
          actions: [],
          canRetry: false,
          originalError: '402 {"error":{"code":"wallet_payment_due","type":"wallet_payment_due","retryable":false}}',
        },
        'storyflow-managed',
        async () => { throw new Error('must not renew') },
      )
      const dueHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ErrorMessage message={toMessage(dueError)} onRetry={() => {}} />
        </I18nextProvider>,
      )
      expect(dueHtml).toContain('打开钱包')
      expect(dueHtml).not.toContain('>重试<')
    } finally {
      await i18n.changeLanguage('en')
    }
  })
})
