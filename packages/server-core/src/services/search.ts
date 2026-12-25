// input: Plain-text queries and workspace/session filesystem roots
// output: Bounded session and document content hits via ripgrep
// pos: Shared full-text search engine for workspace-owned RPC handlers

import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { relative } from 'path'
import { StringDecoder } from 'string_decoder'
import { resolveBackendHostTooling } from '@craft-agent/shared/agent/backend'
import { createScopedLogger, CONSOLE_LOGGER, type PlatformServices, type Logger } from '../runtime/platform'

export class SearchUnavailableError extends Error {
  constructor(reason: string) {
    super(`SearchUnavailableError: ${reason}`)
    this.name = 'SearchUnavailableError'
  }
}

let platform: PlatformServices | null = null
let handlerLog: Logger = createScopedLogger(CONSOLE_LOGGER, 'handler')
let searchLog: Logger = createScopedLogger(CONSOLE_LOGGER, 'search')

export function setSearchPlatform(nextPlatform: PlatformServices): void {
  platform = nextPlatform
  handlerLog = createScopedLogger(nextPlatform.logger, 'handler')
  searchLog = createScopedLogger(nextPlatform.logger, 'search')
}

export interface SearchMatch {
  sessionId: string
  lineNumber: number
  snippet: string
  matchText: string
}

export interface SessionSearchResult {
  sessionId: string
  matchCount: number
  matches: SearchMatch[]
}

export interface SearchOptions {
  timeout?: number
  maxMatchesPerSession?: number
  maxSessions?: number
  ignoreCase?: boolean
  signal?: AbortSignal
  searchId?: string
}

export interface DocumentSearchMatch {
  lineNumber: number
  snippet: string
}

export interface WorkspaceDocumentSearchResult {
  path: string
  relativePath: string
  matchCount: number
  matches: DocumentSearchMatch[]
}

export interface DocumentSearchOptions {
  timeout?: number
  maxMatchesPerFile?: number
  maxFiles?: number
  offset?: number
  onCoverage?: (total: number, skipped: string[]) => void
  ignoreCase?: boolean
  signal?: AbortSignal
  searchId?: string
}

interface RipgrepMatchData {
  path?: { text?: string }
  lines?: { text?: string }
  line_number?: number
  submatches?: Array<{ match?: { text?: string } }>
}

function normalizeSearchQuery(query: string): string {
  const normalized = query.trim()
  if (normalized.length > 256) throw new Error('Search query must be 256 characters or fewer')
  return normalized
}

function getRipgrepPath(): string | undefined {
  if (!platform) throw new Error('setSearchPlatform() must be called before search')
  return resolveBackendHostTooling({
    hostRuntime: {
      appRootPath: platform.appRootPath,
      resourcesPath: platform.resourcesPath,
      isPackaged: platform.isPackaged,
    },
  }).ripgrepPath
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function messageText(line: string): string {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return ''
  }
  if ((message?.type !== 'user' && message?.type !== 'assistant') || message.isIntermediate) return ''
  const content = message.content
  const text: string = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text).join('\n')
    : ''
  // Inline images, with or without a data URI prefix, are not visible prose.
  return text.replace(/data:[\w.+/-]+(?:;[\w.+-]+=[^;,\s]*)*;base64,[A-Za-z0-9+/]+=*|[A-Za-z0-9+/]{256,}={0,2}/g, ' ')
}

function extractTextWindow(text: string, position: number, length: number, maxLength = 150): string {
  const start = Math.max(0, position - Math.min(14, Math.floor(Math.max(0, maxLength - length) / 2)))
  const end = Math.min(text.length, start + Math.max(length, maxLength))
  return `${start > 0 ? '...' : ''}${text.slice(start, end).replace(/[\r\n]/g, ' ').trim()}${end < text.length ? '...' : ''}`
}

// rg has no structured report for --max-filesize, only this --debug line. Reading it
// avoids walking the tree a second time. The format is not a stable interface: the
// "reports oversized paths" test runs the bundled rg and fails if an upgrade changes it.
const oversizedLine = /^(?:rg: )?DEBUG\|ignore::walk\|.*?: ignoring (.+): \d+ bytes$/

async function runRipgrep(
  args: string[],
  timeout: number,
  onMatch: (data: RipgrepMatchData) => void,
  signal?: AbortSignal,
  onOversized?: (path: string) => void,
): Promise<void> {
  signal?.throwIfAborted()
  const rgPath = getRipgrepPath()
  if (!rgPath || !existsSync(rgPath)) {
    throw new SearchUnavailableError(`ripgrep binary not found: ${rgPath ?? 'undefined'}`)
  }

  handlerLog.debug('[search] Running ripgrep', { rgPath, argumentCount: args.length })

  await new Promise<void>((resolve, reject) => {
    const child = spawn(rgPath, onOversized ? ['--debug', ...args] : args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    let buffer = ''
    let stderrBuffer = ''
    const errors: string[] = []
    let scanned = false
    let settled = false
    let timedOut = false
    let killHandle: ReturnType<typeof setTimeout> | undefined
    const terminate = () => {
      child.kill()
      killHandle ??= setTimeout(() => child.kill('SIGKILL'), 250)
    }

    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutHandle)
      clearTimeout(killHandle)
      signal?.removeEventListener('abort', terminate)
      if (error) reject(error)
      else resolve()
    }

    const consumeLines = (flush = false) => {
      const lines = buffer.split('\n')
      buffer = flush ? '' : (lines.pop() ?? '')
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const event = JSON.parse(line) as { type?: string; data?: RipgrepMatchData }
          if (event.type === 'match' && event.data) onMatch(event.data)
          else if (event.type === 'summary') scanned = true
        } catch (error) {
          handlerLog.debug('[search] Failed to parse ripgrep output:', error)
        }
      }
    }

    const consumeErrors = (flush = false) => {
      const lines = stderrBuffer.split('\n')
      stderrBuffer = flush ? '' : (lines.pop() ?? '')
      for (const line of lines) {
        const oversized = line.endsWith(' bytes') ? oversizedLine.exec(line)?.[1] : undefined
        if (oversized) onOversized?.(oversized)
        else if (line.trim() && !/^(?:rg: )?DEBUG\|/.test(line)) errors.push(line)
      }
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true
      terminate()
    }, timeout)

    signal?.addEventListener('abort', terminate, { once: true })
    if (signal?.aborted) terminate()

    child.stdout.on('data', (chunk: Buffer) => {
      // Output still in the pipe after termination is discarded, not parsed.
      if (timedOut || signal?.aborted) return
      buffer += stdoutDecoder.write(chunk)
      consumeLines()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuffer += stderrDecoder.write(chunk)
      consumeErrors()
    })
    child.on('error', error => {
      finish(new SearchUnavailableError(`ripgrep failed to start: ${error.message}`))
    })
    child.on('close', code => {
      if (signal?.aborted) {
        finish(signal.reason)
        return
      }
      if (timedOut) {
        finish(new SearchUnavailableError(`Search timed out after ${timeout}ms`))
        return
      }
      buffer += stdoutDecoder.end()
      consumeLines(true)
      stderrBuffer += stderrDecoder.end()
      consumeErrors(true)
      // rg exits with 2 when any file could not be opened, even after a full scan. A file
      // deleted after it was listed (autosave, sync clients) has nothing left to search.
      const onlyMissingFiles = scanned && errors.length > 0 && errors.every(line => /\(os error [23]\)$/.test(line))
      if (code === 0 || code === 1 || (code === 2 && onlyMissingFiles)) {
        finish()
      } else {
        finish(new SearchUnavailableError(
          `ripgrep exited with code ${code}${errors.length ? `: ${errors.slice(0, 5).join('\n')}` : ''}`,
        ))
      }
    })
  })
}

export async function searchSessions(
  query: string,
  sessionsDir: string,
  options: SearchOptions = {},
): Promise<SessionSearchResult[]> {
  const trimmedQuery = normalizeSearchQuery(query)
  if (!trimmedQuery || !existsSync(sessionsDir)) return []

  const {
    timeout = 5000,
    maxMatchesPerSession = 3,
    maxSessions = 50,
    ignoreCase = true,
    searchId = Date.now().toString(36),
  } = options

  const startedAt = Date.now()
  const results = new Map<string, SessionSearchResult>()
  // Prefilter only: the JSONL writer uses JSON.stringify, so look for the encoded literal.
  // Without the message type, whole tool outputs and attachments travel through the pipe.
  const literal = escapeRegex(JSON.stringify(trimmedQuery).slice(1, -1))
  const messageType = '"type":"(user|assistant)"'
  const args = [
    '--json',
    '-g', '**/session.jsonl',
    ...(ignoreCase ? ['-i'] : []),
    '-e',
    `${messageType}.*${literal}|${literal}.*${messageType}`,
    sessionsDir,
  ]

  const queryPattern = new RegExp(escapeRegex(trimmedQuery), ignoreCase ? 'giu' : 'gu')
  searchLog.info('ripgrep:start', { searchId, queryLength: trimmedQuery.length, scope: 'sessions' })
  await runRipgrep(args, timeout, data => {
    const filePath = data.path?.text
    const lineNumber = data.line_number
    if (!filePath || !lineNumber || lineNumber === 1) return

    const pathParts = filePath.split(/[/\\]/)
    const jsonlIndex = pathParts.findIndex(part => part === 'session.jsonl')
    const sessionId = jsonlIndex > 0 ? pathParts[jsonlIndex - 1] : undefined
    if (!sessionId) return
    const text = messageText(data.lines?.text ?? '')
    queryPattern.lastIndex = 0
    const first = queryPattern.exec(text)
    if (!first) return

    const result = results.get(sessionId) ?? { sessionId, matchCount: 0, matches: [] }
    do {
      result.matchCount++
    } while (queryPattern.exec(text))
    if (result.matches.length < maxMatchesPerSession) {
      result.matches.push({
        sessionId,
        lineNumber,
        snippet: extractTextWindow(text, first.index, first[0].length),
        matchText: first[0],
      })
    }
    results.set(sessionId, result)
  }, options.signal)

  const resultArray = Array.from(results.values())
    .sort((a, b) => b.matchCount - a.matchCount)
    .slice(0, maxSessions)
  searchLog.info('ripgrep:complete', {
    searchId,
    scope: 'sessions',
    durationMs: Date.now() - startedAt,
    returnedSessions: resultArray.length,
  })
  return resultArray
}

const documentGlobs = [
  '-g', '!node_modules/**',
  '-g', '!.git/**',
  '-g', '!dist/**',
  '-g', '!build/**',
  '-g', '!coverage/**',
]
const documentSizeLimit = 2 * 1024 * 1024

export async function searchWorkspaceDocuments(
  query: string,
  workspaceRoot: string,
  options: DocumentSearchOptions = {},
): Promise<WorkspaceDocumentSearchResult[]> {
  const trimmedQuery = normalizeSearchQuery(query)
  if (!trimmedQuery || !existsSync(workspaceRoot)) return []

  const {
    timeout = 5000,
    maxMatchesPerFile = 3,
    maxFiles = 50,
    offset = 0,
    ignoreCase = true,
    searchId = Date.now().toString(36),
  } = options

  const startedAt = Date.now()
  const results = new Map<string, WorkspaceDocumentSearchResult>()
  const skipped: string[] = []
  // Later pages reuse the list from the first one.
  const onOversized = options.onCoverage && offset === 0
    ? (path: string) => { skipped.push(relative(workspaceRoot, path)) }
    : undefined
  const args = [
    '--json',
    '--fixed-strings',
    '--max-filesize', String(documentSizeLimit),
    ...documentGlobs,
    ...(ignoreCase ? ['-i'] : []),
    '--',
    trimmedQuery,
    workspaceRoot,
  ]

  searchLog.info('ripgrep:start', { searchId, queryLength: trimmedQuery.length, scope: 'documents' })
  await runRipgrep(args, timeout, data => {
    const path = data.path?.text
    const lineNumber = data.line_number
    if (!path || !lineNumber) return

    const matchText = data.submatches?.[0]?.match?.text ?? trimmedQuery
    const result = results.get(path) ?? {
      path,
      relativePath: relative(workspaceRoot, path),
      matchCount: 0,
      matches: [],
    }
    result.matchCount += data.submatches?.length ?? 1
    if (result.matches.length < maxMatchesPerFile) {
      const line = data.lines?.text ?? ''
      result.matches.push({
        lineNumber,
        snippet: extractTextWindow(line, line.indexOf(matchText), matchText.length, 180),
      })
    }
    results.set(path, result)
  }, options.signal, onOversized)

  const resultArray = Array.from(results.values())
    .sort((a, b) => b.matchCount - a.matchCount || a.relativePath.localeCompare(b.relativePath))
    .slice(offset, offset + maxFiles)
  options.onCoverage?.(results.size, skipped.sort())
  searchLog.info('ripgrep:complete', {
    searchId,
    scope: 'documents',
    durationMs: Date.now() - startedAt,
    returnedFiles: resultArray.length,
  })
  return resultArray
}
