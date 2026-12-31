// input: Session transcript text, local log files and environment facts
// output: Size-limited, redacted bundle files plus a manifest that states what was kept, cut or missing
// pos: Pure diagnostic bundle assembly; IPC, dialogs and disk access live in handlers/diagnostic-bundle-ipc

import { strToU8, zipSync } from 'fflate'
import type { DiagnosticBundleEntry } from '../shared/types'
import { createDiagnosticRedactor } from './diagnostic-redaction'

export interface DiagnosticBundleLimits {
  fileBytes: number
  totalBytes: number
}

const LIMITS: DiagnosticBundleLimits = { fileBytes: 8 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 }
const MAX_LISTED_CALLS = 200
const YIELD_AFTER_MS = 16

export interface DiagnosticBundleSource {
  /** Absent when exporting from settings, where no session is involved. */
  sessionId?: string
  /** Raw session.jsonl text; undefined when it could not be read. */
  transcript?: string
  /** diagnostics.jsonl and its rotations (#691), oldest first. */
  diagnostics: string[]
  /** startup.jsonl and its rotation, oldest first. */
  startup: string[]
  environment: Record<string, unknown>
  homeDir: string
}

export interface DiagnosticBundleOptions {
  diagnosticId: string
  createdAt: Date
  includeContent: boolean
  limits?: DiagnosticBundleLimits
}

export interface DiagnosticBundle {
  entries: DiagnosticBundleEntry[]
  files: Record<string, string>
}

const matching = (pattern: RegExp) => (value: unknown) =>
  typeof value === 'string' ? pattern.test(value) ? value : '[redacted]' : undefined
const id = matching(/^[\w:.|-]{1,200}$/)
const identifier = matching(/^[\w-]{1,128}$/)
/** Same shape as the #691 log: vendor prefixes pass, while paths, URLs, ARNs and addresses do not. */
export const modelName = matching(/^(?![A-Za-z]:|arn:|.*\/\/|.*@.*\.[A-Za-z])[A-Za-z0-9][\w.:@/+-]{0,127}$/)
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const flag = (value: unknown) => typeof value === 'boolean' ? value : undefined
const length = (value: unknown) => typeof value === 'string' ? value.length : undefined

type JsonRecord = Record<string, unknown>

function parseRecord(line: string): JsonRecord {
  const value: unknown = JSON.parse(line)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Not a JSON object')
  return value as JsonRecord
}

/** Whitelist: a field that is not listed here never reaches a bundle without the conversation text. */
function outlineHeader(header: JsonRecord): JsonRecord {
  return {
    type: 'session',
    id: id(header.id),
    schemaVersion: count(header.schemaVersion),
    createdAt: count(header.createdAt),
    lastMessageAt: count(header.lastMessageAt),
    model: modelName(header.model),
    thinkingLevel: identifier(header.thinkingLevel),
    permissionMode: identifier(header.permissionMode),
  }
}

function outlineMessage(message: JsonRecord, seq: number): JsonRecord {
  return {
    seq,
    id: id(message.id),
    type: identifier(message.type),
    timestamp: count(message.timestamp),
    turnId: id(message.turnId),
    model: modelName(message.model),
    toolName: identifier(message.toolName),
    toolUseId: id(message.toolUseId),
    parentToolUseId: id(message.parentToolUseId),
    toolStatus: identifier(message.toolStatus),
    toolDuration: count(message.toolDuration),
    isError: flag(message.isError),
    errorCode: identifier(message.errorCode),
    contentChars: length(message.content),
    toolResultChars: length(message.toolResult),
  }
}

function lines(...texts: string[]): string[] {
  return texts.flatMap(text => text.split('\n')).filter(line => line.trim())
}

/** Work backwards so an oversized log costs no more than what is kept. */
async function keepNewest(
  source: string[],
  limit: number,
  /** Returns undefined to leave a line out on purpose; throws when the line is unusable. */
  convert: (line: string, index: number) => unknown,
): Promise<{ text: string; bytes: number; droppedLines: number; invalidLines: number }> {
  const kept: string[] = []
  let bytes = 0
  let invalidLines = 0
  let index = source.length - 1
  let resumedAt = performance.now()
  for (; index >= 0; index--) {
    // The main process also streams running sessions; do not hold it for a whole transcript.
    if (performance.now() - resumedAt > YIELD_AFTER_MS) {
      await new Promise<void>(resolve => setImmediate(resolve))
      resumedAt = performance.now()
    }
    let line: string
    try {
      const value = convert(source[index]!, index)
      if (value === undefined) continue
      line = `${JSON.stringify(value)}\n`
    } catch {
      // A line that cannot be parsed cannot be redacted reliably either.
      invalidLines++
      continue
    }
    const size = Buffer.byteLength(line)
    if (bytes + size > limit) break
    kept.push(line)
    bytes += size
  }
  return { text: kept.reverse().join(''), bytes, droppedLines: index + 1, invalidLines }
}

export async function buildDiagnosticBundle(
  source: DiagnosticBundleSource,
  { diagnosticId, createdAt, includeContent, limits = LIMITS }: DiagnosticBundleOptions,
): Promise<DiagnosticBundle> {
  const redact = createDiagnosticRedactor(source.homeDir)
  const files: Record<string, string> = {}
  const entries: DiagnosticBundleEntry[] = []
  let remaining = limits.totalBytes

  async function add(
    name: DiagnosticBundleEntry['name'],
    candidates: string[] | undefined,
    convert: (line: string, index: number) => unknown,
    /** Written before the kept lines; dropped only when it exceeds the limit on its own. */
    head = '',
  ): Promise<void> {
    if (!candidates) {
      entries.push({ name, status: 'missing', bytes: 0 })
      return
    }
    const limit = Math.min(limits.fileBytes, remaining)
    const keptHead = Buffer.byteLength(head) <= limit ? head : ''
    const headBytes = Buffer.byteLength(keptHead)
    const kept = await keepNewest(candidates, limit - headBytes, convert)
    const bytes = headBytes + kept.bytes
    const droppedLines = kept.droppedLines + (keptHead === head ? 0 : 1)
    remaining -= bytes
    files[name] = keptHead + kept.text
    entries.push({
      name,
      status: droppedLines ? 'truncated' : 'included',
      bytes,
      ...(droppedLines ? { droppedLines } : {}),
      ...(kept.invalidLines ? { invalidLines: kept.invalidLines } : {}),
    })
  }

  const environment = `${JSON.stringify(redact(source.environment), null, 2)}\n`
  files['environment.json'] = environment
  entries.push({ name: 'environment.json', status: 'included', bytes: Buffer.byteLength(environment) })
  remaining -= Buffer.byteLength(environment)

  await add('startup.jsonl', source.startup.length ? lines(...source.startup) : undefined, line => redact(parseRecord(line)))

  const calls = new Set<string>()
  await add('diagnostics.jsonl', source.diagnostics.length ? lines(...source.diagnostics) : undefined, line => {
    const record = parseRecord(line)
    if (typeof record.event !== 'string') throw new Error('Not a diagnostic record')
    // Records without a session describe the whole app; other sessions stay out.
    if (source.sessionId && record.session_id !== undefined && record.session_id !== source.sessionId) return undefined
    const call = id(record.model_call_id)
    if (call && calls.size < MAX_LISTED_CALLS) calls.add(call)
    return redact(record)
  })

  const times: number[] = []
  if (source.sessionId) {
    const [headerLine, ...messages] = source.transcript === undefined ? [] : lines(source.transcript)
    let header: JsonRecord | undefined
    try { if (headerLine) header = parseRecord(headerLine) } catch { /* Reported as missing below. */ }
    const body = header && messages

    if (includeContent) {
      await add('session.jsonl', body, line => redact(parseRecord(line)), header && `${JSON.stringify(redact(header))}\n`)
    } else {
      entries.push({ name: 'session.jsonl', status: body ? 'excluded' : 'missing', bytes: 0 })
    }
    await add('session-outline.jsonl', body, (line, index) => {
      const message = outlineMessage(parseRecord(line), index + 1)
      if (typeof message.timestamp === 'number') times.push(message.timestamp)
      return message
    }, header && `${JSON.stringify(outlineHeader(header))}\n`)
  }

  const iso = (time: number | undefined) => {
    const date = new Date(time ?? NaN)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  const manifest = `${JSON.stringify({
    format_version: 1,
    diagnostic_id: diagnosticId,
    created_at: createdAt.toISOString(),
    // Collected newest first.
    session_time_range: times.length ? { from: iso(times.at(-1)), to: iso(times[0]) } : null,
    session_content_included: 'session.jsonl' in files,
    correlation: {
      session_id: id(source.sessionId) ?? null,
      // The gateway logs the same ID next to the upstream request ID.
      model_call_ids: [...calls].reverse(),
    },
    files: entries,
    notes: [
      ...(source.diagnostics.length ? [] : ['diagnostics.jsonl is missing: this installation has not written a structured diagnostics log, so model call IDs are unavailable.']),
      'Credentials and user directories are masked automatically. Masking does not recognize private business content.',
      'Truncated files keep the newest complete lines.',
      'Never included: attachments, workspace files, the session data directory, stored credentials, raw configuration, native Pi records (.pi-sessions) and raw stderr.',
    ],
  }, null, 2)}\n`
  files['manifest.json'] = manifest
  entries.unshift({ name: 'manifest.json', status: 'included', bytes: Buffer.byteLength(manifest) })
  return { entries, files }
}

export function zipDiagnosticBundle(bundle: DiagnosticBundle): Uint8Array {
  return zipSync(Object.fromEntries(Object.entries(bundle.files).map(([name, text]) => [name, strToU8(text)])))
}
