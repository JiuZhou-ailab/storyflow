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

  it('masks every credential regardless of its neighbors or order', () => {
    const values = [
      ['MY_OPENAI_API_KEY=' + secret, 'MY_OPENAI_API_KEY=[REDACTED]'],
      ['x://user:' + secret + '@db.example/', 'x://[REDACTED]@db.example/'],
      ['eyJtest.payload.' + secret, '[REDACTED]'],
      ['ghp_' + secret, '[REDACTED]'],
    ]
    for (const [first, maskedFirst] of values) {
      for (const [second, maskedSecond] of values) {
        expect(redactErrorDetails(first + ' then ' + second)).toBe(maskedFirst + ' then ' + maskedSecond)
      }
    }
  })

  it('recognizes platform key formats without consuming surrounding text', () => {
    for (const prefix of ['sk-', 'sf-', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_',
      'xoxb-', 'xoxa-', 'xoxp-', 'xoxr-', 'xoxs-', 'AIza', 'AKIA']) {
      expect(redactErrorDetails('log-' + prefix + secret + ' status=403')).toBe('log-[REDACTED] status=403')
    }
  })

  it('handles adjacent credential names and quoted or compound values', () => {
    const secondSecret = 'FAKE_TEST_ONLY_SECOND_SECRET'
    const samples = [
      `api_key: access_token: ${secret}`,
      `invalid_token: api_key: ${secret}`,
      `csrf_token: password: ${secret}`,
      `{"api_key":"${secret}","access_token":"${secondSecret}"}`,
      `{\\"api_key\\":\\"${secret}\\"}`,
      `https://${secret}@host.example/path`,
      `redis://:${secret}@host.example`,
      `https://host.example/path?key=${secret}`,
      `myApiKey=${secret}`, `OPENAIAPIKEY=${secret}`, `MY_TOKEN=${secret}`, `APP_SECRET=${secret}`,
      `Bearer ${secret}${secondSecret}`, `Authorization: Basic ${secret}`,
      `set-cookie: a=${secret}; b=${secondSecret}`,
      `access_token: Bearer ${secret}`, `Bearer: ${secret}`,
      `api_key=expected-${secret}`,
    ]
    for (const sample of samples) {
      const safe = redactErrorDetails(sample)
      expect(safe).toContain('[REDACTED]')
      for (const value of [secret, secondSecret]) {
        if (sample.includes(value)) expect(safe).not.toContain(value)
      }
    }
  })

  it('keeps ordinary diagnostics readable', () => {
    const text = [
      'max_completion_token: 4096', 'pad_token: 0', '"next_page_token": null',
      'Unexpected key: temperature', 'Unrecognized key: "max_tokens"',
      'Invalid token: expected string', 'invalid_token: The access token expired',
      'control_token: 7', 'mask_token: "<mask>"', 'stop_token: null', '{"token":null}',
      'token: false', 'token: true', 'token: ""', 'token: 4096', 'session cookie: missing',
      'Missing bearer token', 'bearer authentication required', 'Secret: not found',
      'Unexpected token: "name"', 'Unexpected token : in JSON', 'Unexpected token: }',
      'See https://example.org/doc:7 or mail support@example.org', 'task-list: update',
    ].join('\n')
    expect(redactErrorDetails(text)).toBe(text)
  })

  it('does not exempt a field merely because it often holds diagnostic values', () => {
    for (const name of ['pad_token', 'next_page_token', 'invalid_token', 'unk_token', 'pwd']) {
      expect(redactErrorDetails(name + ': ' + secret)).toBe(name + ': [REDACTED]')
    }
  })

  it('allows at most seven numeric digits only in token settings', () => {
    for (const prefix of ['password=', 'secret: ', 'apiKey=', 'Cookie: ', 'Authorization: ', 'Authorization: Token ', 'Bearer ']) {
      expect(redactErrorDetails(prefix + '3210')).toBe(prefix + '[REDACTED]')
    }
    for (const value of ['1234567', '-1234.567']) {
      const setting = 'model_TOKEN: ' + value
      expect(redactErrorDetails(setting)).toBe(setting)
    }
    for (const value of ['01234567', '1234.5678']) {
      expect(redactErrorDetails('token=' + value)).toBe('token=[REDACTED]')
      expect(redactErrorDetails('{"refreshToken":"' + value + '"}')).toBe('{"refreshToken":[REDACTED]}')
    }
  })

  it('keeps the full arrow separator and masks the following value', () => {
    for (const separator of [' => ', '=>', '\t=>\t']) {
      const field = '"client_secret"' + separator
      expect(redactErrorDetails(field + '"' + secret + '", status=401')).toBe(field + '[REDACTED], status=401')
    }
  })

  const shapes = [
    'a-', 'a://', 'a://b:c@', '"', '\\"', ' ', '\n', 'eyJ-', 'eyJ.', ':', '=',
    'a=', 'a:', 'api_key=a ', 'api_key= ', 'a b ', '"a":', 'token:', 'api_key="',
    'token: expected ', 'Unexpected token: [\n', 'Bearer plan ',
    'cookie: a\n', 'sk-', 'authorization: ', 'token="a\nb" ', 'secret=\\"a\n',
    'api_key: {{{{{{{{{{{',
  ]

  it.each(shapes)('scans repeated %j in linear time through 320 KiB', shape => {
    const inputs = [80, 160, 320].map(kib => {
      const size = kib * 1024
      return shape.repeat(Math.ceil(size / shape.length)).slice(0, size)
    })
    // Interleave sizes and compare CPU time to keep scheduling pauses out of
    // both the growth ratio and the 320 KiB latency budget.
    const cpu = inputs.map(() => [] as number[])
    for (const input of inputs) redactErrorDetails(input)
    for (let run = 0; run < 5; run++) {
      inputs.forEach((input, i) => {
        const before = process.cpuUsage()
        redactErrorDetails(input)
        const { user, system } = process.cpuUsage(before)
        cpu[i].push((user + system) / 1000)
      })
    }
    const median = (samples: number[]) => samples.sort((a, b) => a - b)[2]
    const [small, medium, large] = cpu.map(median)
    expect(medium).toBeLessThan(small * 3.25 + 1)
    expect(large).toBeLessThan(medium * 3.25 + 1)
    expect(large).toBeLessThan(200)
  })

  it('scans unmatched quoted values with varying escape depths in linear time', () => {
    const makeInput = (size: number) => {
      let input = ''
      let depth = 0
      while (input.length < size) {
        input += 'secret=' + '\\'.repeat(depth++) + '"unfinished\n'
      }
      return input.slice(0, size)
    }
    const inputs = [80, 160, 320].map(kib => {
      const size = kib * 1024
      return makeInput(size)
    })
    const cpu = inputs.map(() => [] as number[])
    for (const input of inputs) redactErrorDetails(input)
    for (let run = 0; run < 5; run++) {
      inputs.forEach((input, i) => {
        const before = process.cpuUsage()
        redactErrorDetails(input)
        const { user, system } = process.cpuUsage(before)
        cpu[i].push((user + system) / 1000)
      })
    }
    const median = (samples: number[]) => samples.sort((a, b) => a - b)[2]
    const [small, medium, large] = cpu.map(median)
    expect(medium).toBeLessThan(small * 3.25 + 1)
    expect(large).toBeLessThan(medium * 3.25 + 1)
    expect(large).toBeLessThan(200)
  })

  it('redacts each credential form across surrounding contexts', () => {
    const forms = [
      `api_key=${secret}`, `api_key = ${secret}`, `api_key: ${secret}`, `_api_key=${secret}`,
      `2nd_api_key=${secret}`, `--api-key=${secret}`, `--api-key ${secret}`, `API key: ${secret}`, `password=${secret}`,
      `sk-${secret}`, `eyJ${'a'.repeat(20)}.${'b'.repeat(20)}.${secret}`, `Bearer ${secret}${secret}`,
      `Authorization: Bearer ${secret}`, `https://u:${secret}@h.example/x`,
      `https://h.example/x?a=1&key=${secret}`, `https://h.example/x?access_token=${secret}`,
      `cookie: a=${secret}`, `{"api_key": "${secret}"}`, `{'api_key': '${secret}'}`,
      `api_key=["${secret}"]`, `key-sk-${secret}`,
      `x-my-corp-api-key: ${secret}`, `APP_CLIENT_SECRET=${secret}`, `aws_secret_access_key=${secret}`,
      `API key provided: ${secret}`, `Basic ${secret}`, `Authorization: Token ${secret}`,
      `${'s'.repeat(60)}+v2://:${secret}@cache.example`, `api_key="value with spaces ${secret}"`,
      `api_key=["first", "${secret}"]`, `set-cookie: token=first; data=${secret}`,
    ]
    const wrappers = [
      (value: string) => value,
      (value: string) => `warning "${value}" end`,
      (value: string) => `request '${value}' end`,
      (value: string) => `{"error": {"message": ${JSON.stringify(`cannot send ${value}`)}}}`,
      (value: string) => `{"error":{"message":${JSON.stringify(`cannot send ${value}`)}}}`,
      (value: string) => JSON.stringify({ e: JSON.stringify({ m: `bad ${value}` }) }),
      (value: string) => `wasn't accepted, retry ${value}`,
      (value: string) => `log "incomplete ${value}`,
      (value: string) => `(${value})`,
      (value: string) => `错误：${value}。`,
      (value: string) => `\`${value}\``,
      (value: string) => `line1\n${value}\nline3`,
      (value: string) => `https://h.example/a?b=1 ${value}`,
      (value: string) => `status: 429, ${value}`,
      (value: string) => `token=opaque123 ${value}`,
    ]
    for (const form of forms) {
      for (const wrap of wrappers) {
        const text = wrap(form)
        expect(text).toContain(secret)
        expect(redactErrorDetails(text), text).not.toContain(secret)
      }
    }
  })

  it('redacts the entire value before slicing a preview at character 200', () => {
    const prefix = 'x'.repeat(184) + ' api_key='
    const safe = redactErrorDetails(prefix + secret + ' end')
    expect(safe.slice(0, 200)).toBe((prefix + '[REDACTED]').slice(0, 200))
    expect(safe).toBe(prefix + '[REDACTED] end')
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
