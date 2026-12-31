// input: Representative provider, protocol, authentication, and stream failures
// output: Regression coverage for shared typed-error classification
// pos: Protects actionable UI error semantics from raw provider status codes

import { describe, expect, it } from 'bun:test'
import { setupI18n } from '../../i18n/index.ts'
import { parseError } from '../errors.ts'

describe('parseError', () => {
  it('maps interceptor proxy marker message to proxy_error', () => {
    const message = 'Received an unexpected HTML error page (HTTP 400) instead of a JSON API response. This may be caused by your network proxy (http://example.com:8080). Check your proxy settings in Settings > Network.'
    const parsed = parseError(new Error(message))

    expect(parsed.code).toBe('proxy_error')
    expect(parsed.message).toBe(message)
  })

  it('does not misclassify an upstream ALB HTML error as a local proxy failure', () => {
    const rawHtml = `<html>
<head><title>400 Bad Request</title></head>
<body>
<center><h1>400 Bad Request</h1></center>
<hr><center>alb</center>
</body>
</html>`

    const parsed = parseError(new Error(rawHtml))

    expect(parsed.code).toBe('service_error')
    expect(parsed.message.toLowerCase()).not.toContain('proxy settings')
    expect(parsed.message.toLowerCase()).not.toContain('<html')
    expect(parsed.originalError).toBe(rawHtml)
  })

  it('classifies Cloudflare-specific upstream failures as service errors', () => {
    expect(parseError(new Error('520 error code: 520')).code).toBe('service_error')
    expect(parseError(new Error('524 error code: 524')).code).toBe('service_error')
    const parsed = parseError(new Error('525 error code: 525'))
    expect(parsed.code).toBe('service_error')
    expect(parsed.message).not.toContain('error code:')
  })

  it('offers manual retry in the current language only for the explicit model timeout code', async () => {
    const i18n = setupI18n()
    const previous = i18n.language
    await i18n.changeLanguage('zh-Hans')
    try {
      const raw = '504 {"error":{"code":"upstream_response_timeout","upstream_status":524,"retryable":false}}'
      for (const text of [raw, JSON.stringify({ message: raw })]) {
        expect(parseError(new Error(text))).toMatchObject({
          code: 'service_error',
          title: '等待模型响应超时，已停止自动重试',
          message: '你可以手动重试、切换模型，或让 AI 分段写。',
          actions: [{ key: 'r', label: '重试', action: 'retry' }],
          canRetry: false,
        })
      }
      for (const legacy of ['524 error code: 524', '504 {"error":{"code":"upstream_html_response","upstream_status":524}}']) {
        expect(parseError(new Error(legacy))).toMatchObject({ code: 'service_error', canRetry: true })
      }
    } finally {
      await i18n.changeLanguage(previous)
    }
  })

  it('does not remap regular 401 auth errors as proxy_error', () => {
    expect(parseError(new Error('401 Unauthorized')).code).toBe('invalid_api_key')
    expect(parseError(new Error('API key is required')).code).toBe('invalid_api_key')
    expect(parseError(new Error('Authentication required')).code).toBe('invalid_api_key')
  })

  it('classifies model access token rejection as auth, not a missing model', () => {
    expect(parseError(new Error('401 "Invalid model access token"')).code).toBe('invalid_api_key')
    expect(parseError(new Error('Invalid model access token')).code).toBe('invalid_api_key')
    expect(parseError(new Error('model_access_token_invalid')).code).toBe('invalid_api_key')
    expect(parseError(new Error('Provided authentication token is expired.')).code).toBe('expired_oauth_token')
    expect(parseError(new Error('Model not found.')).code).toBe('invalid_model')
  })

  it('keeps gateway upstream credential failures out of the client auth retry path', () => {
    const parsed = parseError(new Error(
      '502 {"error":"Model provider authentication failed","code":"upstream_auth_failed"}',
    ))

    expect(parsed.code).toBe('service_error')
  })

  it('maps unsupported upstream protocol conversion to a non-retryable request error', () => {
    const parsed = parseError(new Error(
      'OpenAI API error (500): {"message":"not implemented","code":"convert_request_failed"}',
    ))

    expect(parsed.code).toBe('invalid_request')
    expect(parsed.title).toBe('Model Protocol Unsupported')
    expect(parsed.canRetry).toBe(false)
    expect(parsed.actions.some(action => action.action === 'retry')).toBe(false)
  })

  it('maps an unrecovered encrypted-reasoning rejection to a non-retryable new-session hint', () => {
    const raw = 'custom-endpoint API error (400): {"message":"The encrypted conversation context could not be validated","code":"invalid_encrypted_content","upstream_status":400,"scope":"upstream_request","retryable":false}'
    const parsed = parseError(new Error(raw))

    expect(parsed.code).toBe('invalid_request')
    expect(parsed.title).toBe('Conversation context expired')
    expect(parsed.message).toContain('new session')
    expect(parsed.canRetry).toBe(false)
    expect(parsed.actions.some(action => action.action === 'retry')).toBe(false)
    expect(parsed.originalError).toBe(raw)
  })

  it('maps provider overloads to a retryable service error', () => {
    const parsed = parseError(new Error('Provider is overloaded'))

    expect(parsed.code).toBe('service_error')
    expect(parsed.canRetry).toBe(true)
  })

  it('maps missing Anthropic message_stop stream endings to retryable provider_error', () => {
    const parsed = parseError(new Error('Anthropic stream ended before message_stop'))

    expect(parsed.code).toBe('provider_error')
    expect(parsed.canRetry).toBe(true)
    expect(parsed.actions.some(action => action.action === 'retry')).toBe(true)
    expect(parsed.message.toLowerCase()).toContain('stream')
  })

  it('turns a generic provider HTTP 400 into one localized, expandable error', async () => {
    const i18n = setupI18n()
    const previous = i18n.language
    await i18n.changeLanguage('zh-Hans')
    try {
      for (const raw of [
        'Provider returned HTTP 400 Bad Request',
        'custom-endpoint API error (400): {"message":"invalid argument"}',
      ]) {
        const parsed = parseError(new Error(raw))
        expect(parsed).toMatchObject({
          code: 'invalid_request',
          title: '模型请求被拒绝',
          message: '模型服务拒绝了这次请求。请重试，或切换模型后继续。',
          actions: [{ action: 'retry' }],
          canRetry: true,
          details: [raw],
        })
      }
    } finally {
      await i18n.changeLanguage(previous)
    }
  })

  it('classifies the Gemini SDK request_body_invalid JSON shape as a localized 400', async () => {
    const i18n = setupI18n()
    const previous = i18n.language
    await i18n.changeLanguage('zh-Hans')
    try {
      const raw = JSON.stringify({
        error: {
          message: 'Request contains an invalid argument.',
          type: 'invalid_request_error',
          code: 'request_body_invalid',
          upstream_status: 400,
          scope: 'upstream_request',
          retryable: false,
        },
      })
      expect(parseError(new Error(raw))).toMatchObject({
        code: 'invalid_request',
        title: '模型请求被拒绝',
        message: '模型服务拒绝了这次请求。请重试，或切换模型后继续。',
        details: [raw],
      })
    } finally {
      await i18n.changeLanguage(previous)
    }
  })

  it('keeps specific 400 classifications ahead of the generic provider rejection', () => {
    const cases = [
      ['API error (400): token is expired', 'expired_oauth_token'],
      ['API error (400): image dimensions exceed 8000px', 'image_too_large'],
      ['API error (400): wallet_jumeng_insufficient_balance', 'billing_error'],
      ['API error (400): content_filtered by provider safety filter', 'content_filtered'],
    ] as const

    for (const [raw, code] of cases) {
      expect(parseError(new Error(raw)).code).toBe(code)
    }
  })

  it('maps provider content filtering to non-retryable content_filtered', () => {
    const parsed = parseError(new Error('Provider finish_reason: content_filtered'))

    expect(parsed.code).toBe('content_filtered')
    expect(parsed.canRetry).toBe(false)
    expect(parsed.message.toLowerCase()).toContain('safety filter')
    expect(parsed.originalError).toBe('Provider finish_reason: content_filtered')
  })

  it('classifies gateway wallet errors even when HTTP status numbers are omitted', () => {
    expect(parseError(new Error('{"error":{"code":"wallet_unavailable","message":"Wallet is unavailable"}}')).code).toBe('service_error')
    expect(parseError(new Error('{"error":{"code":"wallet_payment_due"}}')).code).toBe('billing_error')
    expect(parseError(new Error('{"error":{"code":"wallet_jumeng_unbound"}}')).code).toBe('billing_error')
    expect(parseError(new Error('{"error":{"code":"wallet_jumeng_insufficient_balance"}}')).code).toBe('billing_error')
  })
})
