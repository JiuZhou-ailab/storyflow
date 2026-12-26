import { describe, expect, it } from 'bun:test'
import { redactErrorDetails } from '../redact-error-details'
import { redactErrorDetails as early } from './fixtures/redact-568-old'
import { redactErrorDetails as late } from './fixtures/redact-568-new'

function seededIndex(seed: number) {
  // Keep the sequence reproducible on every Bun version.
  return (length: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed / 2 ** 32 * length)
  }
}

function* messages(count: number) {
  const index = seededIndex(623)
  const pick = <T>(choices: T[]) => choices[index(choices.length)]
  const names = [
    'Authorization', 'Cookie', 'set-cookie', 'token', 'refresh_token', 'secret', 'clientSecret',
    'password', 'passwd', 'pwd', 'API key provided', 'api-key', 'SERVICE_API_KEY', 'aws_secret_access_key',
    '?key', '&key', 'sessionToken', 'auth-token',
  ]
  const spaces = ['', ' ', '\t', '\n', '\r\n  ', '\u00a0', '\u3000', ' '.repeat(80)]
  const punctuation = [...'(){}[]<>`&\\\'"', '\\"', "\\'", '\n', '\r\n', '\\n', '; ', ', ', ' ']
  const quotes = ['', '"', "'", '\\"']
  const contexts = [
    (s: string) => s,
    (s: string) => '(' + s + ')',
    (s: string) => 'log: ' + s + '\nretry',
    (s: string) => 'trace ' + JSON.stringify(s),
    (s: string) => JSON.stringify({ error: JSON.stringify({ message: s }) }),
    (s: string) => 'failed "' + s + '"',
    (s: string) => 'token: null, ' + s,
    (s: string) => 'api_key: ' + s,
    (s: string) => 'code=401\n' + s + ' and status=403',
  ]
  function field() {
    const quote = pick(quotes)
    return quote + pick(names) + quote + pick(spaces) + pick(['=', ':', '=>']) + pick(spaces)
  }

  for (let i = 0; i < count; i++) {
    const probe = pick(['fixture_', '']) + String(10_000_000 + i)
    const prefix = pick(['', 'data', 'true', 'null', 'missing', 'expected', '1234', '""', 'sid=', 'a=b'])
    const split = pick(punctuation)
    const quote = pick(quotes)
    const value = pick([
      probe, prefix + split + probe, quote + prefix + split + probe + quote,
      quote + split + probe + quote, '<' + probe + '>', '[' + probe + ']',
      prefix + pick(['; ', ', ']) + 'id=' + probe, field() + probe,
      'token:' + String(i) + split + probe,
    ])
    const input = pick([
      field() + value, field() + field() + value, field() + quote + value + quote,
      pick(['Basic ', 'Bearer ', 'Authorization: Bearer ']) + value,
      'test+db://user:' + value + '@example.invalid/path',
    ])
    yield { input: pick(contexts)(input), probe }
  }
}

// Unstructured fragments can join into names or separators that a generator
// starting from complete fields would never exercise.
function* fragments(count: number) {
  const index = seededIndex(568)
  const names = [
    'Authorization', 'x-authorization', 'Cookie', 'set-cookie', 'token', 'access_token',
    'id_token', 'csrf_token', 'secret', 'client_secret', 'secret_key', 'aws_secret_access_key',
    'password', 'passwd', 'pwd', 'db_pwd', 'PWD', 'api_key', 'api key', 'API key provided',
    'x-api-key', 'apikey', 'Bearer', 'bearer', 'Basic', 'key',
  ]
  const separators = [
    '=', ':', ': ', ' = ', ' : ', '=> ', '==', '": "', '":"', '\\": \\"', '\n: ', ' ', '\t', '  ',
  ]
  const atoms = [
    ...names, ...names, ...separators, ...separators,
    '"', "'", '\\', '\\"', '\\\\', '\n', '\r\n', ' ', ',', ';', '&', '?', '#', '/', '@',
    '://', 'postgres://u:', 'https://', ...'()[]{}<>`.-', '--', '_', '1', 'x', 'é', '密',
    'null', 'expected', 'missing', 'not found', 'plan', 'eyJabc', '.abc', 'sk-', 'ghp_', 'token: ', '\u00a0',
  ]
  const probe = 'FixtureValue82'
  for (let i = 0; i < count; i++) {
    const length = 2 + index(7)
    const parts = Array.from({ length }, () => atoms[index(atoms.length)])
    parts.splice(index(length + 1), 0, probe)
    yield { input: parts.join(''), probe }
  }
}

function checkRedaction(cases: Iterable<{ input: string, probe: string }>) {
  let compared = 0
  const failures: number[] = []
  let index = 0
  for (const { input, probe } of cases) {
    index++
    if (!input.includes(probe)) throw new Error(`Missing test value in case ${index}`)
    if (early(input).includes(probe) && late(input).includes(probe)) continue
    compared++
    if (redactErrorDetails(input).includes(probe)) failures.push(index)
  }
  expect(failures.length, `First failing cases: ${failures.slice(0, 10)}`).toBe(0)
  return compared
}

it('hides synthetic values protected by either revision of PR #568', () => {
  expect(checkRedaction(messages(20_000))).toBeGreaterThan(5000)
})

it('protects values among randomly joined fragments', () => {
  expect(checkRedaction(fragments(50_000))).toBeGreaterThan(2500)
})

it('keeps diagnostic words readable across common error contexts', () => {
  const diagnostics = [
    'max_completion_token: 4096', 'pad_token: 0', '"next_page_token": null',
    'Unexpected key: temperature', 'Unrecognized key: "max_tokens"',
    'Invalid token: expected string', 'invalid_token: The access token expired',
    'Invalid token: expected string, received number', 'token: expired', 'token: missing',
    'secret: missing', 'Your Basic plan does not include this model', 'Basic authentication is required',
    'Bearer authentication required', 'Unexpected token: }', 'Unexpected token: {',
    'Unexpected token: [', 'Unexpected token: "foo"', '--token is required', 'Missing bearer token',
    'max_tokens: 8192 is too large', 'Rate limit reached for requests', 'The api_key is missing',
    'Your Bearer plan does not include this model', 'Invalid token: missing scope',
    'Proxy_Basic authentication is required', 'Token: missing audience',
    'Your token has expired', 'token_count=1532', 'api key: missing', 'session cookie: missing',
    'cookie: missing', 'Secret: not found', 'eos_token: 2', 'stop_token: null', 'unk_token: "<unk>"',
  ]
  function retainedWords(input: string, output: string) {
    const words = input.match(/[\w\u4e00-\u9fff]+/g) ?? []
    return words.filter(word => output.includes(word)).length
  }
  const regressions = []
  for (const message of diagnostics) {
    const contexts = [
      message, 'Error: ' + message, '400 Bad Request: ' + message,
      JSON.stringify({ error: { message }, status: 400 }), message + '.',
      message + '\n    at parse (a.js:1:2)\nrequest_id=req_1', '(' + message + ')', '请求失败：' + message,
    ]
    for (const input of contexts) {
      if (retainedWords(input, redactErrorDetails(input)) < retainedWords(input, late(input))) {
        regressions.push(input)
      }
    }
  }
  // Preserve the original #623 budget across the entire comparison corpus.
  expect(regressions.length, JSON.stringify(regressions)).toBeLessThanOrEqual(4)
})

it('masks a complete JSON value when its tail contains escaped punctuation', () => {
  const tail = 'EscapedPunctuationTail82'
  const value = ['A', 'b', 'c', 'd', '1', '2', '3', '4', 'x', 'y', 'z'].join('')
  const input = `{"message":"fail password=${value}${String.fromCharCode(92)}u0026${tail}"}`

  expect(redactErrorDetails(input)).not.toContain(tail)
})

it('keeps JSON Windows paths unchanged', () => {
  const input = JSON.stringify({ path: String.raw`C:\temp\new\tsk-runner-config.json` })

  expect(redactErrorDetails(input)).toBe(input)
})

it('keeps ordinary quoted Windows paths unchanged', () => {
  const inputs = [
    String.raw`open, ".\new\tsk-runner-config.json" failed`,
    String.raw`open, "C:\temp\new\tsk-runner-config.json "`,
    String.raw`see, "C:\temp\new\tsk-runner-config" ok`,
    String.raw`open, "C:\temp\new\tsk-runner-config.properties" ok`,
    String.raw`open, "C:\temp\new\tsk-runner-config.gitignore" ok`,
    String.raw`see, "C:\temp\new\tsk-runner-config.json" ok`,
    String.raw`see ["C:\temp\new\tsk-runner-config.json"] ok`,
    String.raw`list: [1, "C:\repo\bsk-installer.exe"]`,
    String.raw`["C:\temp\new\tsk-runner-config"]`,
    String.raw`x = ["C:\temp\new\tsk-runner-config"]`,
    String.raw`{"a":1}, "C:\temp\new\tsk-runner-config.json"`,
  ]

  for (const input of inputs) expect(redactErrorDetails(input)).toBe(input)
})

it('keeps ordinary quoted escaped text unchanged', () => {
  const input = String.raw`note, "first\npwd=FAKEfake1234567890abcd"`

  expect(redactErrorDetails(input)).toBe(input)
})

it('keeps nested JSON error output parseable after redaction', () => {
  const inner = { error: { message: 'Invalid token: "abc"' } }
  const inputs = [
    JSON.stringify({ error: JSON.stringify(inner) }),
    JSON.stringify({ error: JSON.stringify({ error: JSON.stringify(inner) }) }),
    JSON.stringify({ error: JSON.stringify(inner) }, null, 2),
  ]

  for (const input of inputs) {
    const output = redactErrorDetails(input)
    expect(() => JSON.parse(output)).not.toThrow()
    expect(output).not.toContain('abc')
    expect(redactErrorDetails(output)).toBe(output)
  }
})

it('does not exempt credentials beginning with a diagnostic word', () => {
  for (const prefix of ['token: expected', 'secret: missing', 'Basic plan', 'Bearer authentication']) {
    for (const suffix of ['Fixture82', '-Fixture82', '.Fixture82']) {
      expect(redactErrorDetails(prefix + suffix)).not.toContain(suffix)
    }
  }
})

it('masks a short numeric token that extends a containing credential past whitespace', () => {
  expect(redactErrorDetails('apiKey=token: 5274')).not.toContain('5274')
})

it('keeps settings readable only outside credential values', () => {
  for (const value of ['48', 'true', 'null']) {
    const setting = 'model_token=' + value
    expect(redactErrorDetails(setting)).toBe(setting)
    for (const outer of ['apiKey', 'secret', 'Authorization']) {
      expect(redactErrorDetails(outer + '=' + setting)).not.toContain(value)
      expect(redactErrorDetails(outer + '=' + value)).not.toContain(value)
    }
  }
})

it('limits an unmatched quote to its own line', () => {
  const tail = '\nRetry in 10 seconds'
  const result = redactErrorDetails('apiKey="unfinished' + tail)
  expect(result).not.toContain('unfinished')
  expect(result.endsWith(tail)).toBe(true)
})

describe('credential boundaries in error messages', () => {
  const value = 'SampleOnly631'
  const mask = '[REDACTED]'

  it('covers provider credentials in fields and nested payloads', () => {
    for (const field of ['AWS_ACCESS_KEY_ID', 'accessKey', 'ssh_passphrase']) {
      const payload = JSON.stringify({ [field]: [{ data: value }] })
      expect(redactErrorDetails(payload)).toBe('{"' + field + '":' + mask + '}')
    }
    for (const prefix of ['ASIA', 'gsk_', 'hf_', 'xai-', 'csk-', 'glpat-', 'sk_live_', 'sk_test_', 'xapp-']) {
      expect(redactErrorDetails('failed ' + prefix + value + ', retry')).toBe('failed ' + mask + ', retry')
    }
  })

  it('recognizes prefixed authentication schemes with either joiner', () => {
    for (const scheme of ['Client_Basic', 'Proxy-Bearer', '--service_bearer']) {
      expect(redactErrorDetails(scheme + ' ' + value)).toBe(scheme + ' ' + mask)
      for (const description of ['plan', 'authentication']) {
        const message = scheme + ' ' + description + ' is required'
        expect(redactErrorDetails(message)).toBe(message)
      }
    }
    expect(redactErrorDetails('token_basic: 3')).toBe('token_basic: 3')
  })

  it('keeps complete diagnostics but masks subsequent values', () => {
    for (const phrase of ['Token: missing', 'Secret: expired', 'Token: expected', 'Proxy_Basic plan',
      'Bearer authentication', '--token is required']) {
      for (const mark of ['!', '?', '。', '！', '？']) {
        const message = JSON.stringify({ message: phrase + mark })
        expect(redactErrorDetails(message)).toBe(message)
      }
      for (const suffix of [value, '"' + value + ' other"', '["' + value + '"]']) {
        expect(redactErrorDetails(phrase + '\t' + suffix)).toBe(phrase + '\t' + mask)
      }
      expect(redactErrorDetails(phrase + '\t123')).toBe(phrase + '\t123')
    }
  })

  it('recognizes secret-like diagnostic values with punctuation and dates', () => {
    for (const value of ['ab12-cd34', 'ab12-cd34.', 'ab12-cd34)', 'abcdefghijklmnopqrst']) {
      const result = redactErrorDetails('token: expired ' + value)
      expect(result).not.toContain(value.replace(/[.)]$/, ''))
    }
    for (const date of ['2026-12-26', '2026-12-26T07:19:06Z', '2026/12/26 07:19:06+08:00',
      '(2026-12-26T07:19:06Z)']) {
      const message = 'token: expired ' + date
      expect(redactErrorDetails(message)).toBe(message)
    }
  })

  it('keeps masking after repeated closing punctuation', () => {
    for (const suffix of ['))', ').']) {
      const value = '{{SECRET_ab12cd34}}'
      const message = 'token: expired' + suffix + value
      expect(redactErrorDetails(message)).not.toContain(value)
    }
  })

  it('keeps masking after alternating closing punctuation', () => {
    const value = '{{SECRET_r7n4q2zx}}'
    const message = 'token: expired).]!}?' + value
    expect(redactErrorDetails(message)).not.toContain(value)
  })

  it('masks values beginning with punctuation when no diagnostic phrase matches', () => {
    const value = 'q7Lm2x9R'
    for (const prefix of ['token: ', 'secret: ', 'Bearer ', '--token ']) {
      expect(redactErrorDetails(prefix + '.)' + value)).not.toContain(value)
    }
  })

  it('tracks multiline quoted values through nested escaping and trailing backslashes', () => {
    for (const depth of [0, 1, 2, 3]) {
      const slash = '\\'.repeat(2 ** depth - 1)
      const quote = slash + '"'
      const escaped = '\\'.repeat(2 ** (depth + 1) - 1) + '"'
      const trailing = '\\'.repeat(2 ** (depth + 1))
      const input = 'secret=' + quote + 'line' + escaped + '\r\n' + value + trailing + quote + ', ok'
      expect(redactErrorDetails(input)).toBe('secret=' + mask + ', ok')
    }
  })

  it('keeps parser delimiters and continues scanning the stack', () => {
    for (const open of ['[', '{', '(']) {
      const message = 'SyntaxError: Unexpected token: ' + open + '\n  at parse\napi_key='
      expect(redactErrorDetails(message + value)).toBe(message + mask)
      if (open !== '(') expect(redactErrorDetails('token: ' + open + '\n' + value)).not.toContain(value)
    }
  })

  it('limits angle bracket exemptions to short token markers', () => {
    expect(redactErrorDetails('token: <' + value + '>')).toBe('token: ' + mask)
    expect(redactErrorDetails('token: <longmarker>')).toBe('token: ' + mask)
    expect(redactErrorDetails('token: </s>')).toBe('token: </s>')
  })
})
