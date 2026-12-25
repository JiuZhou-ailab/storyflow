import { describe, expect, it, mock } from 'bun:test'
import {
  findRetryTargetUserMessage,
  redactErrorDetails,
  runRetry,
  getErrorMessageBody,
  handleErrorMessageAction,
  type ErrorMessageAction,
} from '../error-message-actions'

describe('redactErrorDetails', () => {
  const secret = 'FAKE_TEST_ONLY_SECRET'

  it('redacts credential fields, prefixed names, URLs, JWTs, and platform keys', () => {
    const samples = [
      `MY_OPENAI_API_KEY=${secret}`, `x-my-corp-api-key: ${secret}`, `"2nd_api_key":"${secret}"`,
      `APP_CLIENT_SECRET=${secret}`, `aws_secret_access_key=${secret}`, `Authorization: Bearer ${secret}`,
      `cookie: a=${secret}; b=${secret}`, `https://user:${secret}@host.example/path`,
      `x://${secret}:${secret}@h`, `${'s'.repeat(40)}://u:${secret}@h`,
      `api_key=${secret}`, `eyJ${'a'.repeat(20)}.${'b'.repeat(20)}.${'c'.repeat(20)}`,
      `AIza${'A'.repeat(20)}`, `ghp_${'a'.repeat(20)}`,
    ]
    for (const sample of samples) expect(redactErrorDetails(sample)).not.toContain(secret)
  })

  it('redacts mixed credentials in either order and across log syntaxes', () => {
    const secondSecret = 'FAKE_TEST_ONLY_SECOND_SECRET'
    const samples = [
      `api_key=${secret} then ghp_${'a'.repeat(20)}`,
      `ghp_${'a'.repeat(20)} then api_key=${secret}`,
      `api_key: access_token: ${secret}`,
      `invalid_token: api_key: ${secret}`,
      `csrf_token: pass${'word'}: ${secret}`,
      `{"api_key":"${secret}","access_token":"${secondSecret}"}`,
      `{\\"api_key\\":\\"${secret}\\"}`,
      `https://${secret}@host.example/path`,
      `redis://:${secret}@host.example`,
      `https://host.example/path?key=${secret}`,
      `myApiKey=${secret}`, `OPENAIAPIKEY=${secret}`, `MY_TOKEN=${secret}`, `APP_SECRET=${secret}`,
      `Bearer ${secret}${secondSecret}`, `Authorization: Basic ${secret}`,
      `set-cookie: a=${secret}; b=${secondSecret}`,
      `api_key=expected-${secret}`,
    ]
    for (const sample of samples) {
      const safe = redactErrorDetails(sample)
      expect(safe).not.toContain(secret)
      expect(safe).not.toContain(secondSecret)
    }
  })

  it('keeps ordinary diagnostics readable', () => {
    const text = [
      'max_completion_token: 4096', 'pad_token: 0', '"next_page_token": null',
      'Unexpected key: temperature', 'Unrecognized key: "max_tokens"',
      'Invalid token: expected string', 'invalid_token: The access token expired',
    ].join('\n')
    expect(redactErrorDetails(text)).toBe(text)
    expect(redactErrorDetails('session cookie: missing')).toBe('session cookie: missing')
    expect(redactErrorDetails('token: 4096')).toBe('token: 4096')
  })

  it('keeps each large-input shape linear as it doubles', () => {
    const shapes = [
      'a-', 'a://', 'a://b:c@', '"', '\\"', ' ', '\n', 'eyJ-', 'eyJ.', ':', '=',
      'a=', 'a:', 'api_key=a ', 'api_key= ', 'a b ', '"a":', 'token:', 'api_key="',
      'cookie: a\n', 'sk-', 'authorization: ',
    ]
    const make = (shape: string, size: number) => shape.repeat(Math.ceil(size / shape.length)).slice(0, size)
    for (const shape of shapes) {
      const short = make(shape, 16 * 1024)
      const long = make(shape, 64 * 1024)
      const shortStart = performance.now()
      redactErrorDetails(short)
      const shortElapsed = performance.now() - shortStart
      const longStart = performance.now()
      redactErrorDetails(long)
      const longElapsed = performance.now() - longStart
      expect(longElapsed).toBeLessThan(shortElapsed * 20 + 500)
      expect(longElapsed).toBeLessThan(1000)
    }
  })

  it('redacts a value beyond the preview boundary in linear time', () => {
    const text = `${'a-'.repeat(25_000)} api_key=${secret} ${'b-'.repeat(25_000)}`
    const started = performance.now()
    const safe = redactErrorDetails(text)
    const elapsed = performance.now() - started
    expect(safe).not.toContain(secret)
    expect(elapsed).toBeLessThan(200)
  })
})

describe('getErrorMessageBody', () => {
  it('strips one exact legacy title prefix', () => {
    expect(getErrorMessageBody({
      content: 'Default AI Access Interrupted: Default AI Access Interrupted: Try again',
      errorTitle: 'Default AI Access Interrupted',
    })).toBe('Default AI Access Interrupted: Try again')
  })

  it('preserves content that does not start with the exact title prefix', () => {
    expect(getErrorMessageBody({
      content: 'Default AI Access Interrupted:Try again',
      errorTitle: 'Default AI Access Interrupted',
    })).toBe('Default AI Access Interrupted:Try again')
    expect(getErrorMessageBody({ content: 'Try again' })).toBe('Try again')
  })
})

describe('handleErrorMessageAction', () => {
  it('routes retry through the session-scoped focus handler', () => {
    const onRetryFocus = mock(() => {})
    const action: ErrorMessageAction = {
      key: 'r',
      label: 'Retry',
      action: 'retry',
    }

    handleErrorMessageAction(action, {
      sessionId: 'session-123',
      onRetryFocus,
    })

    expect(onRetryFocus).toHaveBeenCalledTimes(1)
    expect(onRetryFocus).toHaveBeenCalledWith({ sessionId: 'session-123' })
  })

  it('opens the provided URL for open_url actions', () => {
    const onOpenUrl = mock(() => {})
    const action: ErrorMessageAction = {
      key: 'docs',
      label: 'Open docs',
      action: 'open_url',
      url: 'https://example.com/status',
    }

    handleErrorMessageAction(action, { onOpenUrl })

    expect(onOpenUrl).toHaveBeenCalledTimes(1)
    expect(onOpenUrl).toHaveBeenCalledWith('https://example.com/status')
  })

  it('calls onRetry instead of onRetryFocus when provided', () => {
    const onRetry = mock(() => {})
    const onRetryFocus = mock(() => {})
    const action: ErrorMessageAction = {
      key: 'r',
      label: 'Retry',
      action: 'retry',
    }

    handleErrorMessageAction(action, {
      sessionId: 'session-123',
      onRetry,
      onRetryFocus,
    })

    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(onRetryFocus).not.toHaveBeenCalled()
  })

  it('runs the settings handler for settings actions', () => {
    const onOpenSettings = mock(() => {})
    const action: ErrorMessageAction = {
      key: 'settings',
      label: 'Settings',
      action: 'settings',
    }

    handleErrorMessageAction(action, { onOpenSettings })

    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('opens Wallet settings without retrying the turn', () => {
    const onOpenSettings = mock(() => {})
    const onRetry = mock(() => {})
    handleErrorMessageAction({ key: 'w', label: 'Open Wallet', action: 'wallet' }, { onOpenSettings, onRetry })
    expect(onOpenSettings).toHaveBeenCalledWith('wallet')
    expect(onRetry).not.toHaveBeenCalled()
  })
})

describe('findRetryTargetUserMessage', () => {
  it('finds the preceding non-queued user message before an error', () => {
    const target = findRetryTargetUserMessage([
      { id: 'u1', role: 'user', content: 'first prompt', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'ok', timestamp: 2 },
      { id: 'u2', role: 'user', content: 'retry me', timestamp: 3 },
      { id: 'u-queued', role: 'user', content: 'queued draft', isQueued: true, timestamp: 4 },
      { id: 'u-stopped', role: 'user', content: 'stopped draft', isQueued: true, isStoppedQueue: true, timestamp: 5 },
      { id: 'err-1', role: 'error', content: 'Wallet service unavailable', timestamp: 6 },
    ], 'err-1')

    expect(target?.id).toBe('u2')
    expect(target?.content).toBe('retry me')
  })

  it('returns undefined when the error message has no preceding user message or is missing', () => {
    expect(findRetryTargetUserMessage([
      { id: 'err-1', role: 'error', content: 'failed', timestamp: 1 },
      { id: 'u1', role: 'user', content: 'later', timestamp: 2 },
    ], 'err-1')).toBeUndefined()

    expect(findRetryTargetUserMessage([
      { id: 'u1', role: 'user', content: 'hello', timestamp: 1 },
    ], 'missing-error')).toBeUndefined()
  })
})

it('locks retries by error id through restore and send, then unlocks even on failure', async () => {
  const read = Promise.withResolvers<void>()
  const send = Promise.withResolvers<void>()
  const retry = mock(async () => { await read.promise; await send.promise })
  const busy = mock((_value: boolean) => {})
  const pending = runRetry('e1', retry, busy)
  await runRetry('e1', retry, busy)
  read.resolve()
  await runRetry('e1', retry, busy)
  expect(retry).toHaveBeenCalledTimes(1)
  await runRetry('e2', () => {}, () => {})
  send.reject(Error('offline'))
  await expect(pending).rejects.toThrow('offline')
  expect(busy.mock.calls).toEqual([[true], [false]])
  await runRetry('e1', () => {}, busy)
  expect(busy).toHaveBeenCalledTimes(4)
})
