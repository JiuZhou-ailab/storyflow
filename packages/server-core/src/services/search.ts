// input: Plain-text queries and workspace/session filesystem roots
// output: Bounded session and document content hits via ripgrep
// pos: Shared full-text search engine for workspace-owned RPC handlers

import { execFile, spawn } from 'child_process'
import { existsSync } from 'fs'
import { stat } from 'fs/promises'
import { promisify } from 'util'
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
  return text.replace(/data:[\w.+/-]+;base64,[A-Za-z0-9+/]+=*/g, ' ')
}

function extractTextWindow(text: string, position: number, length: number, maxLength = 150): string {
  const start = Math.max(0, position - Math.min(14, Math.floor(Math.max(0, maxLength - length) / 2)))
  const end = Math.min(text.length, start + Math.max(length, maxLength))
  return `${start > 0 ? '...' : ''}${text.slice(start, end).replace(/[\r\n]/g, ' ').trim()}${end < text.length ? '...' : ''}`
}

async function runRipgrep(
  args: string[],
  timeout: number,
  onMatch: (data: RipgrepMatchData) => void,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  const rgPath = getRipgrepPath()
  if (!rgPath || !existsSync(rgPath)) {
    throw new SearchUnavailableError(`ripgrep binary not found: ${rgPath ?? 'undefined'}`)
  }

  handlerLog.debug('[search] Running ripgrep', { rgPath, argumentCount: args.length })

  await new Promise<void>((resolve, reject) => {
    const child = spawn(rgPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const stdoutDecoder = new StringDecoder('utf8')
    let buffer = ''
    let stderr = ''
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
        } catch (error) {
          handlerLog.debug('[search] Failed to parse ripgrep output:', error)
        }
      }
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true
      terminate()
    }, timeout)

    signal?.addEventListener('abort', terminate, { once: true })
    if (signal?.aborted) terminate()

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += stdoutDecoder.write(chunk)
      consumeLines()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.on('error', error => {
      finish(new SearchUnavailableError(`ripgrep failed to start: ${error.message}`))
    })
    child.on('close', code => {
      buffer += stdoutDecoder.end()
      consumeLines(true)
      if (signal?.aborted) {
        finish(signal.reason)
      } else if (timedOut) {
        finish(new SearchUnavailableError(`Search timed out after ${timeout}ms`))
      } else if (code === 0 || code === 1) {
        finish()
      } else {
        finish(new SearchUnavailableError(
          `ripgrep exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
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
  const args = [
    '--json',
    '--fixed-strings',
    '-g', '**/session.jsonl',
    ...(ignoreCase ? ['-i'] : []),
    '-e',
    // The JSONL writer uses JSON.stringify. Only use the encoded literal as a prefilter.
    JSON.stringify(trimmedQuery).slice(1, -1),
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

// rg silently drops oversized files. Enumerate with the same ignore rules,
// without opening file contents or following symlinks.
async function oversizedDocuments(root: string, timeout: number, signal?: AbortSignal): Promise<string[]> {
  const binary = getRipgrepPath()
  if (!binary) throw new SearchUnavailableError('ripgrep binary not found')
  try {
    const { stdout } = await promisify(execFile)(binary, ['--files', '-0', ...documentGlobs, '--', root], {
      signal, timeout, maxBuffer: 16 * 1024 * 1024,
    })
    const paths = stdout.split('\0').filter(Boolean)
    const skipped: string[] = []
    for (let i = 0; i < paths.length; i += 32) {
      signal?.throwIfAborted()
      await Promise.all(paths.slice(i, i + 32).map(async path => {
        if ((await stat(path)).size > documentSizeLimit) skipped.push(relative(root, path))
      }))
    }
    return skipped.sort()
  } catch (error) {
    signal?.throwIfAborted()
    // Empty trees have exit code 1.
    if ((error as { code?: number }).code === 1) return []
    throw new SearchUnavailableError(`Could not check document sizes: ${error}`)
  }
}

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
  }, options.signal)

  const resultArray = Array.from(results.values())
    .sort((a, b) => b.matchCount - a.matchCount || a.relativePath.localeCompare(b.relativePath))
    .slice(offset, offset + maxFiles)
  if (options.onCoverage) {
    const skipped = offset === 0 ? await oversizedDocuments(workspaceRoot, timeout, options.signal) : []
    options.onCoverage(results.size, skipped)
  }
  searchLog.info('ripgrep:complete', {
    searchId,
    scope: 'documents',
    durationMs: Date.now() - startedAt,
    returnedFiles: resultArray.length,
  })
  return resultArray
}
