import { test, expect } from 'bun:test'
import { parseError } from '@craft-agent/shared/agent/errors'
import { fixture } from '../../../pi-agent-server/src/managed-fallback.fixture'
import { normalizeManagedDefaultGatewayAuthError } from './managed-gateway-auth-error'

const modelsByProtocol = {
  'openai-completions': ['deepseek-v4-flash', 'deepseek-v4-pro'],
  'openai-responses': ['gpt-5.6-sol', 'gpt-6.1-sol'],
  'anthropic-messages': ['claude-sonnet-5', 'claude-opus-5-5'],
  'google-generative-ai': ['gemini-3.8-flash', 'gemini-4-argon'],
} as const

const walletRejections = [
  ['wallet_payment_due', 402],
  ['wallet_unavailable', 503],
] as const

for (const api of Object.keys(modelsByProtocol) as Array<keyof typeof modelsByProtocol>) {
  test.each(walletRejections)(`${api} %s is terminal and survives SDK error conversion`, async (code, status) => {
    await fixture(async ({ session, requests, notices, events }) => {
      await session.prompt('test')
      await session.waitForIdle()
      expect(requests).toHaveLength(1)
      expect(notices).toHaveLength(0)
      expect(requests[0]?.headers.get('user-agent')).toMatch(/(?:^|,\s*)Storyflow\/\d+\.\d+\.\d+/)
      expect(events).not.toContain('auto_retry_start')
      const message = session.messages.at(-1)
      if (message?.role !== 'assistant') throw new Error('Missing assistant outcome')
      const raw = new Error(message.errorMessage)
      const projected = await normalizeManagedDefaultGatewayAuthError(parseError(raw), 'storyflow-managed', async () => {
        throw new Error('Wallet denial renewed access')
      })
      expect(projected).toMatchObject({
        actions: [expect.objectContaining({ action: 'wallet' })],
        originalError: JSON.stringify({ code }),
        canRetry: false,
      })
    }, () => Response.json({
      error: { code, type: code, message: 'Wallet payment rejected', retryable: false },
    }, { status, headers: { 'x-should-retry': 'false' } }), undefined,
    { api, models: [...modelsByProtocol[api]], providerRetries: 1 })
  })

  test(`${api} does not set the Storyflow User-Agent on custom providers`, async () => {
    await fixture(async ({ session, requests }) => {
      await session.prompt('test')
      expect(requests).toHaveLength(1)
      expect(requests[0]?.headers.get('user-agent') ?? '').not.toContain('Storyflow/')
    }, () => Response.json({ error: { message: 'Fixture rejected' } }, { status: 403 }), undefined,
    { api, models: [...modelsByProtocol[api]], custom: true })
  })
}
