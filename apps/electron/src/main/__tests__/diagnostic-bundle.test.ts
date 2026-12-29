// input: Synthetic transcripts and logs seeded with fake credentials, user paths and content markers
// output: Regression coverage for bundle redaction, manifest entries and size limits
// pos: Guards what may leave the machine inside a diagnostic bundle

import { describe, expect, it } from 'bun:test'
import { strFromU8, unzipSync } from 'fflate'
import { buildDiagnosticBundle, zipDiagnosticBundle, type DiagnosticBundleLimits, type DiagnosticBundleSource } from '../diagnostic-bundle'
import { createDiagnosticRedactor } from '../diagnostic-redaction'

// Assembled at runtime so secret scanners do not flag the fixtures.
const fake = (...parts: string[]) => parts.join('')
const SECRETS = {
  platformKey: fake('sk', '-', 'FAKEfake0123456789abcdef'),
  jwt: fake('eyJ', 'hbGciOiJub25lIn0', '.', 'eyJzdWIiOiJmYWtlIn0', '.', 'c2lnbmF0dXJl'),
  cookie: 'fakecookievalue42',
  jsonKey: 'fakejsonkey4242',
  escapedKey: fake('sk', '-', 'ESCAPEDfake9876543210'),
  keyMaterial: 'MIIFAKEKEYMATERIAL0123456789abcdefghijklmnop',
  pairValue: 'fakepairvalue77',
  argument: 'fakeargument88',
  jarValue: 'fakejarvalue99',
  urlUser: 'fakeuser:fakepass11',
}
const HOME = '/Users/fakewriter'
const CONTENT = '正文标记：雨夜里的灯塔'
const TITLE = '会话标题标记'
const TOOL_TEXT = 'tool-output-marker'
const pem = (label: string) => fake('-----', label, ' RSA PRIVATE', ' KEY-----')

const jsonl = (...records: unknown[]) => records.map(record => JSON.stringify(record)).join('\n') + '\n'

const transcript = jsonl(
  {
    id: '261230-fake-session', schemaVersion: 2, name: TITLE, preview: CONTENT, createdAt: 1, model: 'vendor/model-x',
    workspaceRootPath: `${HOME}/novel`, workingDirectory: `${HOME}/novel`, sharedUrl: 'https://viewer.example/s/share-marker', sharedId: 'share-marker',
  },
  { id: 'm1', type: 'user', timestamp: Date.UTC(2026, 11, 30, 1), content: `${CONTENT} ${SECRETS.platformKey} ${HOME}/novel/ch1.md`, attachments: [{ id: 'a1', name: 'cover.png', thumbnailBase64: 'thumbnail-marker' }] },
  {
    id: 'm2', type: 'tool', timestamp: Date.UTC(2026, 11, 30, 2), content: '', toolName: 'Bash', toolStatus: 'completed', toolUseId: 'call_1', turnId: 't1',
    toolInput: {
      command: `curl -H "Authorization: Bearer ${SECRETS.jwt}" https://${SECRETS.urlUser}@host.example/`,
      headers: [{ name: 'Cookie', value: SECRETS.pairValue }],
      jar: [{ name: 'sid', value: SECRETS.jarValue, httpOnly: true }],
      args: ['--api-key', SECRETS.argument, '--verbose'],
    },
    toolResult: JSON.stringify({ apiKey: SECRETS.jsonKey, log: `first\n${SECRETS.escapedKey}`, note: TOOL_TEXT }),
  },
  { id: 'm3', type: 'error', timestamp: Date.UTC(2026, 11, 30, 3), content: `Set-Cookie: sid=${SECRETS.cookie}; Path=/\nstill here`, errorCode: 'service_error', isError: true },
  { id: 'm4', type: 'tool', timestamp: Date.UTC(2026, 11, 30, 4), content: '', toolName: 'Read', toolResult: `${pem('BEGIN')}\n${SECRETS.keyMaterial}\nafter-unclosed-key, done` },
)

function source(overrides: Partial<DiagnosticBundleSource> = {}): DiagnosticBundleSource {
  return {
    sessionId: '261230-fake-session',
    transcript,
    diagnostics: [
      jsonl({ ts: 'a', event: 'model_request', session_id: '261230-fake-session', model_call_id: 'call-old' }),
      jsonl(
        { ts: 'b', event: 'model_stream_end', session_id: '261230-fake-session', model_call_id: 'call-new' },
        { ts: 'c', event: 'model_request', session_id: 'another-session', model_call_id: 'call-foreign' },
        { ts: 'd', event: 'log', level: 'error', scope: 'main' },
      ),
    ],
    startup: [jsonl({ id: 'r1', stage: 'main-module', category: 'initialization' })],
    environment: { app_version: '0.0.0', connection: 'custom' },
    homeDir: HOME,
    ...overrides,
  }
}

async function unpack(input: DiagnosticBundleSource, includeContent: boolean, limits?: DiagnosticBundleLimits) {
  const bundle = await buildDiagnosticBundle(input, { diagnosticId: 'diag-1', createdAt: new Date(0), includeContent, limits })
  const files = Object.fromEntries(Object.entries(unzipSync(zipDiagnosticBundle(bundle))).map(([name, data]) => [name, strFromU8(data)]))
  return { files, manifest: JSON.parse(files['manifest.json']!), all: Object.values(files).join('\n') }
}

describe('diagnostic bundle contents', () => {
  it('includes conversation text by default choice but never credentials, user paths, share links or thumbnails', async () => {
    const { files, all } = await unpack(source(), true)
    expect(files['session.jsonl']).toContain(CONTENT)
    expect(files['session.jsonl']).toContain(TOOL_TEXT)
    expect(files['session.jsonl']).toContain('[USER_PATH]/novel/ch1.md')
    // Masking one value must not swallow what follows it.
    expect(files['session.jsonl']).toContain('still here')
    expect(files['session.jsonl']).toContain('after-unclosed-key, done')
    expect(files['session.jsonl']).toContain('--verbose')
    for (const secret of [...Object.values(SECRETS), HOME, 'share-marker', 'thumbnail-marker']) expect(all, secret).not.toContain(secret)
  })

  it('writes only the whitelisted outline when conversation text is left out', async () => {
    const { files, manifest, all } = await unpack(source(), false)
    expect(Object.keys(files).sort()).toEqual(['diagnostics.jsonl', 'environment.json', 'manifest.json', 'session-outline.jsonl', 'startup.jsonl'])
    for (const text of [...Object.values(SECRETS), HOME, CONTENT, TITLE, TOOL_TEXT, 'cover.png', 'share-marker']) expect(all, text).not.toContain(text)
    const outline = files['session-outline.jsonl']!.trim().split('\n').map(line => JSON.parse(line))
    expect(outline[0]).toEqual({ type: 'session', id: '261230-fake-session', schemaVersion: 2, createdAt: 1, model: 'vendor/model-x' })
    expect(outline[2]).toMatchObject({ seq: 2, type: 'tool', toolName: 'Bash', toolStatus: 'completed', toolUseId: 'call_1', turnId: 't1', contentChars: 0 })
    expect(outline[3]).toMatchObject({ seq: 3, type: 'error', errorCode: 'service_error', isError: true })
    expect(manifest.session_content_included).toBe(false)
    expect(manifest.files).toContainEqual({ name: 'session.jsonl', status: 'excluded', bytes: 0 })
  })

  it('lists every file, the time range and only this session\'s model calls', async () => {
    const { files, manifest } = await unpack(source(), true)
    expect(manifest).toMatchObject({
      diagnostic_id: 'diag-1',
      session_content_included: true,
      session_time_range: { from: '2026-12-30T01:00:00.000Z', to: '2026-12-30T04:00:00.000Z' },
      correlation: { session_id: '261230-fake-session', model_call_ids: ['call-old', 'call-new'] },
    })
    expect(files['diagnostics.jsonl']).not.toContain('another-session')
    expect(files['diagnostics.jsonl']).toContain('"level":"error"')
    const listed = manifest.files.map((entry: { name: string }) => entry.name)
    expect([...listed, 'manifest.json'].sort()).toEqual(Object.keys(files).sort())
    const actualSizes = listed.map((name: string) => Buffer.byteLength(files[name]!))
    expect(manifest.files.map((entry: { bytes: number }) => entry.bytes)).toEqual(actualSizes)
  })

  it('states that the diagnostics log is missing and still exports without a session', async () => {
    const { files, manifest } = await unpack(source({ sessionId: undefined, transcript: undefined, diagnostics: [] }), true)
    expect(Object.keys(files).sort()).toEqual(['environment.json', 'manifest.json', 'startup.jsonl'])
    expect(manifest.files).toContainEqual({ name: 'diagnostics.jsonl', status: 'missing', bytes: 0 })
    expect(manifest.notes[0]).toContain('diagnostics.jsonl is missing')
    expect(manifest.correlation).toEqual({ session_id: null, model_call_ids: [] })
  })

  it('reports an unreadable transcript as missing', async () => {
    for (const text of [undefined, '', '{"broken']) {
      const { files, manifest } = await unpack(source({ transcript: text }), true)
      expect(files['session.jsonl']).toBeUndefined()
      expect(manifest.files).toContainEqual({ name: 'session.jsonl', status: 'missing', bytes: 0 })
      expect(manifest.files).toContainEqual({ name: 'session-outline.jsonl', status: 'missing', bytes: 0 })
    }
  })

  it('keeps the header and the newest complete lines within both limits', async () => {
    const messages = Array.from({ length: 200 }, (_, index) => ({ id: `m${index}`, type: 'user', content: `第${index}段` }))
    const long = jsonl({ id: '261230-fake-session' }, ...messages) + '{"id":"cut'
    const limits = { fileBytes: 2_000, totalBytes: 3_000 }
    const { files, manifest } = await unpack(source({ transcript: long }), true, limits)
    const kept = files['session.jsonl']!.trim().split('\n').map(line => JSON.parse(line))
    const entry = manifest.files.find((item: { name: string }) => item.name === 'session.jsonl')
    expect(kept[0].id).toBe('261230-fake-session')
    expect(kept.at(-1).id).toBe('m199')
    expect(entry).toMatchObject({ status: 'truncated', droppedLines: 200 - (kept.length - 1), invalidLines: 1 })
    expect(entry.bytes).toBeLessThanOrEqual(limits.fileBytes)
    expect(manifest.files.reduce((sum: number, item: { bytes: number }) => sum + item.bytes, 0)).toBeLessThanOrEqual(limits.totalBytes)
  })

  it('stays within both limits when the session header alone exceeds them', async () => {
    const messages = Array.from({ length: 200 }, (_, index) => ({ id: `m${index}`, type: 'user', content: `第${index}段` }))
    const limits = { fileBytes: 2_000, totalBytes: 4_000 }
    const { files, manifest } = await unpack(source({ transcript: jsonl({ id: '261230-fake-session', name: '长'.repeat(7_000) }, ...messages) }), true, limits)
    const kept = files['session.jsonl']!.trim().split('\n').map(line => JSON.parse(line))
    const entry = manifest.files.find((item: { name: string }) => item.name === 'session.jsonl')
    // The oversized header is dropped and counted; the newest messages still use the budget.
    expect(kept.at(-1).id).toBe('m199')
    expect(entry).toMatchObject({ status: 'truncated', bytes: Buffer.byteLength(files['session.jsonl']!), droppedLines: 201 - kept.length })
    expect(JSON.parse(files['session-outline.jsonl']!.split('\n')[0]!)).toMatchObject({ type: 'session', id: '261230-fake-session' })
    for (const item of manifest.files) expect(item.bytes).toBeLessThanOrEqual(limits.fileBytes)
    expect(manifest.files.reduce((sum: number, item: { bytes: number }) => sum + item.bytes, 0)).toBeLessThanOrEqual(limits.totalBytes)
  })
})

describe('diagnostic redaction', () => {
  const redact = createDiagnosticRedactor('C:\\Users\\Fake Writer')

  it.each([
    ['C:\\Users\\Fake Writer\\novel\\new.md', '[USER_PATH]\\novel\\new.md'],
    ['"C:\\\\Users\\\\Fake Writer\\\\novel"', '"[USER_PATH]\\\\novel"'],
    ['c:/users/fake writer/novel', '[USER_PATH]/novel'],
    ['/mnt/c/Users/other/novel', '[USER_PATH]/novel'],
    ['/home/other/novel', '[USER_PATH]/novel'],
    ['https://example.com/home/about', 'https://example.com/home/about'],
  ])('replaces user directories in %s', (input, expected) => {
    expect(redact(input)).toBe(expected)
  })

  it('masks a complete private key and keeps the text around it', () => {
    const key = `${pem('BEGIN')}\nProc-Type: 4,ENCRYPTED\n\n${SECRETS.keyMaterial}\nshort=\n${pem('END')}`
    expect(redact(`before ${key} after`)).toBe('before [REDACTED] after')
  })

  it.each([
    ['PEM headers', '\n', 'RSA PRIVATE KEY', 'Proc-Type: 4,ENCRYPTED|DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF||'],
    ['CRLF line breaks', '\r\n', 'RSA PRIVATE KEY', 'Proc-Type: 4,ENCRYPTED|DEK-Info: DES-EDE3-CBC,0123456789ABCDEF||'],
    ['escaped line breaks', '\\n', 'EC PRIVATE KEY', 'Proc-Type: 4,ENCRYPTED|DEK-Info: AES-256-CBC,0123456789ABCDEF0123456789ABCDEF||'],
    ['lines joined by spaces', ' ', 'RSA PRIVATE KEY', 'Proc-Type: 4,ENCRYPTED|DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF||'],
    ['PGP armor headers', '\n', 'PGP PRIVATE KEY BLOCK', 'Version: GnuPG v2|Comment: Fingerprint: 0123456789ABCDEF0123456789ABCDEF01234567|Comment: laptop key||'],
    ['PGP armor headers with CRLF', '\r\n', 'PGP PRIVATE KEY BLOCK', 'Version: GnuPG v2|Comment: laptop key||'],
    ['PGP armor joined by spaces', ' ', 'PGP PRIVATE KEY BLOCK', 'Version: GnuPG v2|Comment: laptop key||'],
  ])('masks an unclosed key body behind its headers: %s', (_name, eol, label, headers) => {
    const lines = (text: string) => text.replaceAll('|', eol)
    const key = lines(`${fake('-----', 'BEGIN ')}${label}-----|${headers}${SECRETS.keyMaterial}|${SECRETS.keyMaterial}`)
    expect(redact(`before ${key}${lines('|level: info, retry 2|done')}`)).toBe(`before [REDACTED]${lines('|level: info, retry 2|done')}`)
  })

  it('keeps the log when an unclosed key has headers but no body', () => {
    const log = '\nProc-Type: 4,ENCRYPTED\nerror: unexpected end of file\nInvalidKeyFormatException at line 2'
    expect(redact(`${pem('BEGIN')}${log}`)).toBe(`[REDACTED]${log}`)
  })

  it('finds credentials behind escaped line breaks in text that is not valid JSON', () => {
    expect(redact(`HTTP 200 {"log":"first\\n${SECRETS.platformKey} done"}`)).toBe('HTTP 200 {"log":"first\\n[REDACTED] done"}')
  })

  it('masks credential fields of any value type and drops embedded binary data', () => {
    expect(redact({ access_token: 123456789, password: ['a'], cookies: [{ a: 1 }], token: null, inputTokens: 5 })).toEqual({
      access_token: '[REDACTED]', password: '[REDACTED]', cookies: '[REDACTED]', token: null, inputTokens: 5,
    })
    expect(redact({ data: 'A'.repeat(2048), url: `data:image/png;base64,${'A'.repeat(80)}` })).toEqual({
      data: '[base64 omitted: 2048 chars]', url: '[data omitted]',
    })
  })

  it('stays fast on long runs of backslashes, slashes and unclosed key markers', () => {
    const started = performance.now()
    for (const part of ['\\', '\\n', '/Users/', pem('BEGIN')]) redact(part.repeat(200_000 / part.length))
    for (const part of ['\nProc-Type: 4,ENCRYPTED', '\nComment: ', 'Comment: ', ' ', '\\', `${pem('BEGIN')}Comment: `]) redact(`${pem('BEGIN')}Comment: ${part.repeat(200_000 / part.length)}`)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('leaves ordinary writing and formatted JSON untouched', () => {
    for (const text of ['他说：“密钥就藏在灯塔里。”\n第二天，token 用完了。', '{\n  "chapter": 1,\n  "title": "灯塔"\n}']) expect(redact(text)).toBe(text)
  })
})
