import { describe, expect, it, mock } from 'bun:test'
import {
  findRetryTargetUserMessage,
  runRetry,
  redactErrorDetails,
  getErrorMessageBody,
  handleErrorMessageAction,
  type ErrorMessageAction,
} from '../error-message-actions'

it('keeps the diagnostic tail and removes credentials before previewing long errors', () => {
  const raw = 'x'.repeat(190) + ' Authorization: Bearer confidential\n{"api_key":"private key"} ?token=abc&code=tail'
  const safe = redactErrorDetails(raw)
  expect(safe).not.toContain('confidential')
  expect(safe).not.toContain('private key')
  expect(safe).not.toContain('abc')
  expect(safe).toEndWith('code=tail')
})

it('masks credentials in diagnostic text before rendering', () => {
  const fake = 'FAKE_TEST_ONLY'
  const samples = [
    ...['accessToken', 'refresh_token', 'id_token', 'session_token', 'clientSecret', 'secret_key',
      'aws_secret_access_key', 'FAKE_API_KEY', 'passwd', 'pwd', 'password'].map(key => key + '=' + fake),
    ...['Authorization: Token ', 'Bearer ', 'API key: ', 'Incorrect API key provided: ',
      'x-goog-api-key: ', 'https://example.invalid/?key=', 'sk-', 'sf-', 'ghp_', 'AIza', 'AKIA',
      'eyJfake.fake.'].map(prefix => prefix + fake),
    JSON.stringify({ Authorization: 'Bearer ' + fake, apiKey: fake }),
    JSON.stringify({ error: JSON.stringify({ token: fake, api_key: fake }) }),
    'Set-Cookie: name=' + fake + '; extra=' + fake,
    'postgres://fake:' + fake + '@example.invalid/db',
  ]
  for (const sample of samples) expect(redactErrorDetails(sample)).not.toContain(fake)
})

it('keeps legacy prefixed credential fields redacted without backtracking', () => {
  const secret = 'ZZSECRETZZ'
  const samples = [
    `MY_OPENAI_API_KEY=${secret}`,
    `my_openai_api_key: ${secret}`,
    `x-my-corp-api-key: ${secret}`,
    `"2nd_api_key":"${secret}"`,
    `${'a'.repeat(45)}_api_key=${secret}`,
    `MY_ACCESS_TOKEN=${secret}`,
    `APP_CLIENT_SECRET=${secret}`,
    `https://user:${'p'.repeat(260)}${secret}@host.example/path`,
  ]
  for (const sample of samples) expect(redactErrorDetails(sample)).not.toContain(secret)
})

it('preserves parser, context limit and authentication diagnostics', () => {
  const text = [
    'Invalid token: expected string at line 8',
    'Unexpected token < in JSON',
    'Unexpected key: temperature in request body',
    'Unrecognized key: "max_tokens"',
    '{"key":"model","message":"unsupported"}',
    'max_tokens: 800 exceeds limit 400',
    'Model context is 1000 tokens. prompt_tokens: 1200',
    'Your basic plan expired. Bearer authentication is required.',
    'secret: missing', 'token: expired at 09:00',
    'task-1234567890 https://example.invalid/image@2.png',
  ].join('\n')
  expect(redactErrorDetails(text)).toBe(text)
})

it('redacts secrets across the preview boundary without slowing on hyphen-heavy errors', () => {
  const secret = 'cross-boundary-secret'
  const text = `${'segment-'.repeat(25_000)} api_key=${secret} ${'tail-'.repeat(25_000)}`
  const started = performance.now()
  const safe = redactErrorDetails(text)
  const elapsed = performance.now() - started
  expect(safe).not.toContain(secret)
  expect(elapsed).toBeLessThan(2_000)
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
