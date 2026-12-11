import { test, expect } from 'bun:test'
import { parseError } from '@craft-agent/shared/agent/errors'
import { fixture } from '../../../pi-agent-server/src/managed-fallback.fixture'
import { normalizeManagedDefaultGatewayAuthError } from './managed-gateway-auth-error'

const modelsByProtocol = {
  'openai-completions': ['deepseek-v4-pro', 'deepseek-v4-flash'],
  'openai-responses': ['gpt-5.6-sol', 'gpt-6.1-sol'],
  'anthropic-messages': ['claude-sonnet-5', 'claude-opus-5-5'],
  'google-generative-ai': ['gemini-3.8-flash', 'gemini-4-argon'],
} as const

const billingRejections = [
  ['wallet_jumeng_unbound', 402],
  ['wallet_jumeng_insufficient_balance', 402],
  ['wallet_payment_due', 402],
] as const

for (const api of Object.keys(modelsByProtocol) as Array<keyof typeof modelsByProtocol>) {
  test.each(billingRejections)(`${api} %s stays non-retryable with Open Wallet action and survives SDK error conversion`, async (code, status) => {
    await fixture(async ({ session, requests, notices, events }) => {
      await session.prompt('test')
      await session.waitForIdle()
      expect(requests).toHaveLength(1)
      expect(notices).toHaveLength(0)
      expect(requests[0]?.headers.get('user-agent') ?? '').not.toContain('Storyflow/')
      expect(events).not.toContain('auto_retry_start')
      const message = session.messages.at(-1)
      if (message?.role !== 'assistant') throw new Error('Missing assistant outcome')
      const raw = new Error(message.errorMessage)
      const projected = await normalizeManagedDefaultGatewayAuthError(parseError(raw), 'storyflow-managed', async () => {
        throw new Error('Wallet denial renewed access')
      })
      expect(projected).toMatchObject({
        code: 'billing_error',
        actions: [expect.objectContaining({ action: 'wallet' })],
        originalError: JSON.stringify({ code }),
        canRetry: false,
      })
    }, () => Response.json({
      error: { code, type: code, message: 'Wallet payment rejected', retryable: false },
    }, { status, headers: { 'x-should-retry': 'false' } }), undefined,
    { api, models: [...modelsByProtocol[api]], providerRetries: 1 })
  })

  test(`${api} wallet_unavailable (503) blocks auto-retry and offers manual retry`, async () => {
    await fixture(async ({ session, requests, notices, events }) => {
      await session.prompt('test')
      await session.waitForIdle()
      expect(requests).toHaveLength(1)
      expect(notices).toHaveLength(0)
      expect(requests[0]?.headers.get('user-agent') ?? '').not.toContain('Storyflow/')
      expect(events).not.toContain('auto_retry_start')
      const message = session.messages.at(-1)
      if (message?.role !== 'assistant') throw new Error('Missing assistant outcome')
      const raw = new Error(message.errorMessage)
      const projected = await normalizeManagedDefaultGatewayAuthError(parseError(raw), 'storyflow-managed', async () => {
        throw new Error('Wallet outage renewed access')
      })
      expect(projected).toMatchObject({
        code: 'service_unavailable',
        actions: [expect.objectContaining({ action: 'retry' })],
        originalError: JSON.stringify({ code: 'wallet_unavailable' }),
        canRetry: true,
      })
      expect(projected.retryDelayMs).toBeUndefined()
    }, () => Response.json({
      error: { code: 'wallet_unavailable', type: 'wallet_unavailable', message: 'Wallet is unavailable', retryable: false },
    }, { status: 503, headers: { 'x-should-retry': 'false' } }), undefined,
    { api, models: [...modelsByProtocol[api]], providerRetries: 1 })
  })
}
