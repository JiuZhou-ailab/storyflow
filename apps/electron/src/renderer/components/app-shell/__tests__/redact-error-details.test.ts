import { expect, it } from 'bun:test'
import { redactErrorDetails } from '../redact-error-details'
import { redactErrorDetails as early } from './fixtures/redact-568-old'
import { redactErrorDetails as late } from './fixtures/redact-568-new'

function* messages(count: number) {
  // Keep the sequence reproducible on every Bun version.
  let seed = 623
  function pick<T>(choices: T[]): T {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return choices[Math.floor(seed / 2 ** 32 * choices.length)]
  }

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

it('hides synthetic values protected by either revision of PR #568', () => {
  let compared = 0
  const failures: number[] = []
  let index = 0
  for (const { input, probe } of messages(20_000)) {
    index++
    if (!input.includes(probe)) throw new Error(`Missing test value in case ${index}`)
    if (early(input).includes(probe) && late(input).includes(probe)) continue
    compared++
    if (redactErrorDetails(input).includes(probe)) failures.push(index)
  }
  expect(compared).toBeGreaterThan(5000)
  expect(failures.length, `First failing cases (seed 623): ${failures.slice(0, 10)}`).toBe(0)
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
