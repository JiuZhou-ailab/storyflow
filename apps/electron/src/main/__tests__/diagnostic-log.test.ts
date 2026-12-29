// input: Agent diagnostics, real electron-log calls full of private text, and small rotation limits
// output: Proof of the on-disk format, privacy, rotation and recovery after failed writes
// pos: Main-process contract for the always-on diagnostics log

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import log from 'electron-log/node'
import type { MainLogger } from 'electron-log'
import { setAgentDiagnosticSink } from '@craft-agent/shared/agent'
import { createDiagnosticWriter, describeLogMessage, installDiagnosticLog } from '../diagnostic-log'

const root = mkdtempSync(join(tmpdir(), 'diagnostic-log-'))
let path = ''
let run = 0
beforeEach(() => { path = join(root, String(++run), 'logs', 'diagnostics.jsonl') })
afterEach(() => setAgentDiagnosticSink(undefined))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const read = (file = path) => readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))

describe('diagnostic writer', () => {
  it('stamps time and version, and writes nothing for unknown events', () => {
    const write = createDiagnosticWriter(path, '1.2.3')
    write({ event: 'text', text: 'private' } as never)
    expect(existsSync(path)).toBe(false)
    write({ event: 'tool_end', ts: Date.UTC(2026, 11, 29), tool: 'bash', duration_ms: 12.4, status: 'completed' })
    expect(read()).toEqual([{ ts: '2026-12-29T00:00:00.000Z', app_version: '1.2.3', event: 'tool_end', tool: 'bash', duration_ms: 12, status: 'completed' }])
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('keeps four files, all within the limit, and never splits or reorders lines', () => {
    const maxBytes = 1000
    const write = createDiagnosticWriter(path, '1.2.3', { maxBytes, backups: 3 })
    for (let attempt = 0; attempt < 200; attempt++) write({ event: 'model_request', attempt })
    const files = [`${path}.3`, `${path}.2`, `${path}.1`, path]
    expect(readdirSync(join(path, '..')).length).toBe(4)
    for (const file of files) expect(statSync(file).size).toBeLessThanOrEqual(maxBytes)
    const attempts = files.flatMap(file => read(file).map(record => record.attempt))
    expect(attempts.at(-1)).toBe(199)
    expect(attempts).toEqual(Array.from({ length: attempts.length }, (_, index) => 200 - attempts.length + index))
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('survives an unwritable directory and states how much was lost', () => {
    const write = createDiagnosticWriter(path, '1.2.3')
    mkdirSync(join(path, '..'), { recursive: true })
    chmodSync(join(path, '..'), 0o500)
    write({ event: 'tool_start', tool: 'bash' })
    write({ event: 'tool_start', tool: 'read' })
    chmodSync(join(path, '..'), 0o700)
    write({ event: 'tool_start', tool: 'edit' })
    write({ event: 'tool_start', tool: 'grep' })
    expect(read().map(({ event, dropped, tool }) => [event, dropped ?? tool])).toEqual([['log_gap', 2], ['tool_start', 'edit'], ['tool_start', 'grep']])
  })
})

describe('log transport', () => {
  const logger = log.create({ logId: 'diagnostic-log-test' }) as unknown as MainLogger
  logger.transports.console.level = false
  logger.transports.file.level = false

  it('keeps the call site and error identity of warn and error, and none of the text', () => {
    installDiagnosticLog(logger, path, '1.2.3')
    const scoped = logger.scope('session')
    const error = Object.assign(new TypeError('ENOENT: open /Users/alice/novel.md\n    at secretFrame (/Users/alice/secret.ts:1:2)'), { code: 'ENOENT' })
    function saveChapter() {
      scoped.info('info /Users/alice/novel.md')
      scoped.warn('Failed to run `rm -rf ~/novel` for alice@example.com', { sessionId: 'session-1', cwd: '/Users/alice' })
      logger.error('她推开门', error, { args: ['sk-live-123'] })
    }
    saveChapter()

    const [warning, failure, ...rest] = read()
    expect(rest).toEqual([])
    expect(warning).toMatchObject({ event: 'log', level: 'warn', scope: 'session', process: 'main', session_id: 'session-1' })
    expect(failure).toMatchObject({ level: 'error', error_name: 'TypeError', error_code: 'ENOENT' })
    expect(failure.error_sites.length).toBeGreaterThan(0)
    expect(readFileSync(path, 'utf8')).not.toMatch(/alice|novel|rm -rf|sk-live|她|secret|\.ts|\/|cwd|args/)
  })

  // Bun's engine drops the tail-calling electron-log frame, so pin the V8 layout Electron produces.
  it('names the functions that logged, without their files', () => {
    const stack = `Error
    at import_main.default.transports.diagnostics.Object.assign.level (/Applications/My App.app/main.cjs:734:1074)
    at _Logger.processMessage (/Applications/My App.app/main.cjs:1:10428)
    at _Logger.logData (/Applications/My App.app/main.cjs:1:9650)
    at newScope.<computed> [as warn] (/Applications/My App.app/main.cjs:1:6421)
    at async SessionManager.sendMessage (C:\\Program Files\\Storyflow\\main.cjs:90:12)
    at /Applications/My App.app/main.cjs:91:3
    at listOnTimeout (node:internal/timers:605:17)
    at Object.<anonymous> (/Applications/My App.app/main.cjs:92:4)`
    expect(describeLogMessage({ date: new Date(), level: 'warn', data: ['x'] } as never, stack))
      .toMatchObject({ call_sites: ['SessionManager.sendMessage:90:12', 'anonymous:91:3', 'Object.<anonymous>:92:4'] })
  })

  it('does not log its own write failures', () => {
    mkdirSync(join(root, String(run)), { recursive: true })
    writeFileSync(join(path, '..'), 'a file where the log directory belongs')
    installDiagnosticLog(logger, path, '1.2.3')
    expect(() => logger.warn('x')).not.toThrow()
    expect(readFileSync(join(path, '..'), 'utf8')).toBe('a file where the log directory belongs')
  })

  it('marks renderer messages, whose main-process stack is only the IPC bridge', () => {
    const record = describeLogMessage({ date: new Date(), level: 'warn', data: ['x'], variables: { processType: 'renderer' } } as never, new Error().stack)
    expect(record).toMatchObject({ process: 'renderer', call_sites: undefined })
  })
})
