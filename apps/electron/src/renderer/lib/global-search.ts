// input: Session metadata, writing files, and a user search query
// output: Ranked global search result groups for the app shell
// pos: Pure search adapter behind the top-bar global search dialog

import { fuzzyScore } from '@craft-agent/shared/search'
import type { WorkspaceSearchHit } from '@craft-agent/shared/protocol'
import type { Workspace } from '../../shared/types'
import type { SessionMeta } from '@/atoms/sessions'
import { getSessionPreviewText, getSessionTitle } from '@/utils/session'
import type { NovelWorkspaceFile } from './writing-workspace'

const MIN_QUERY_LENGTH = 2
const MAX_RESULTS_PER_GROUP = 8
const globalSearchFileCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export interface GlobalSearchSessionResult {
  session: SessionMeta
  title: string
  preview: string | null
  score: number
  matchCount?: number
}

export interface GlobalSearchFileResult {
  file: NovelWorkspaceFile
  title: string
  score: number
  preview?: string
  matchCount?: number
  lineNumber?: number
}

export interface GlobalSearchWorkspaceResult {
  workspace: Workspace
  score: number
}

export interface GlobalSearchResults {
  workspaceCount: number
  fileCount: number
  sessionCount: number
  workspaces: GlobalSearchWorkspaceResult[]
  sessions: GlobalSearchSessionResult[]
  files: GlobalSearchFileResult[]
}

export interface BuildGlobalSearchResultsOptions {
  query: string
  expandWorkspaces?: boolean
  expandSessions?: boolean
  expandFiles?: boolean
  workspaces?: Workspace[]
  sessions: SessionMeta[]
  novelFiles: NovelWorkspaceFile[]
  sessionContentResults?: Map<string, { matchCount: number; snippet: string }>
  workspaceSearchHits?: WorkspaceSearchHit[]
  formatNovelFileTitle: (file: NovelWorkspaceFile) => string
}

function normalize(value: string): string {
  return value.trim().toLowerCase()
}

function scoreText(text: string | null | undefined, normalizedQuery: string): number {
  if (!text) return 0

  const normalizedText = normalize(text)
  if (!normalizedText) return 0
  if (normalizedText.includes(normalizedQuery)) return normalizedQuery.length + 100
  return fuzzyScore(text, normalizedQuery)
}

function scoreTitle(title: string, normalizedQuery: string): number {
  // A full title match outranks even a large number of body matches.
  return normalize(title) === normalizedQuery ? Number.MAX_SAFE_INTEGER : scoreText(title, normalizedQuery)
}

function compareByScoreThenRecent(
  a: Pick<GlobalSearchSessionResult, 'score' | 'session'>,
  b: Pick<GlobalSearchSessionResult, 'score' | 'session'>,
): number {
  if (a.score !== b.score) return b.score - a.score
  return (b.session.lastMessageAt || 0) - (a.session.lastMessageAt || 0)
}

function compareFileResults(a: GlobalSearchFileResult, b: GlobalSearchFileResult): number {
  if (a.score !== b.score) return b.score - a.score
  return globalSearchFileCollator.compare(a.file.relativePath, b.file.relativePath)
}

function compareWorkspaceResults(a: GlobalSearchWorkspaceResult, b: GlobalSearchWorkspaceResult): number {
  if (a.score !== b.score) return b.score - a.score
  return (b.workspace.lastAccessedAt ?? 0) - (a.workspace.lastAccessedAt ?? 0)
}

function insertBoundedResult<T>(results: T[], result: T, compare: (a: T, b: T) => number): void {
  const insertIndex = results.findIndex(existing => compare(result, existing) < 0)

  if (insertIndex === -1) {
    if (results.length < MAX_RESULTS_PER_GROUP) {
      results.push(result)
    }
    return
  }

  results.splice(insertIndex, 0, result)
  if (results.length > MAX_RESULTS_PER_GROUP) {
    results.pop()
  }
}

export function buildGlobalSearchResults({
  query,
  workspaces = [],
  expandWorkspaces = false,
  expandSessions = false,
  expandFiles = false,
  sessions,
  novelFiles,
  sessionContentResults,
  workspaceSearchHits = [],
  formatNovelFileTitle,
}: BuildGlobalSearchResultsOptions): GlobalSearchResults {
  const normalizedQuery = normalize(query)
  if (normalizedQuery.length < MIN_QUERY_LENGTH) {
    return { fileCount: 0, workspaceCount: 0, sessionCount: 0, workspaces: [], sessions: [], files: [] }
  }

  let workspaceCount = 0
  const workspaceResults: GlobalSearchWorkspaceResult[] = []
  for (const workspace of workspaces) {
    if (workspace.archivedAt) continue
    const score = scoreTitle(workspace.name, normalizedQuery)
    if (score > 0) {
      workspaceCount++
      const result = { workspace, score }
      if (expandWorkspaces) workspaceResults.push(result)
      else insertBoundedResult(workspaceResults, result, compareWorkspaceResults)
    }
  }

  const contentResults = new Map(sessionContentResults)
  const documentContentResults = new Map<string, Extract<WorkspaceSearchHit, { kind: 'document' }>>()
  for (const hit of workspaceSearchHits) {
    if (hit.kind === 'session') {
      contentResults.set(hit.sessionId, { matchCount: hit.matchCount, snippet: hit.snippet })
    } else {
      documentContentResults.set(hit.path, hit)
    }
  }

  let sessionCount = 0
  const sessionResults: GlobalSearchSessionResult[] = []
  for (const session of sessions) {
    if (session.hidden) continue

    const title = getSessionTitle(session)
    const contentResult = contentResults.get(session.id)
    const preview = contentResult?.snippet || getSessionPreviewText(session)
    const score = Math.max(
      scoreTitle(title, normalizedQuery),
      scoreText(preview, normalizedQuery),
      contentResult ? contentResult.matchCount + 90 : 0,
    )

    if (score > 0) {
      sessionCount++
      const result = { session, title, preview, score, matchCount: contentResult?.matchCount }
      if (expandSessions) sessionResults.push(result)
      else insertBoundedResult(sessionResults, result, compareByScoreThenRecent)
    }
  }

  let fileCount = 0
  const fileResults: GlobalSearchFileResult[] = []
  const searchableFiles = new Map(novelFiles.map(file => [file.path, file]))
  for (const hit of documentContentResults.values()) {
    if (!searchableFiles.has(hit.path)) {
      searchableFiles.set(hit.path, { path: hit.path, relativePath: hit.relativePath })
    }
  }
  for (const file of searchableFiles.values()) {
    const title = formatNovelFileTitle(file)
    const contentResult = documentContentResults.get(file.path)
    const score = Math.max(
      scoreText(title, normalizedQuery),
      scoreText(file.relativePath, normalizedQuery),
      contentResult ? contentResult.matchCount + 90 : 0,
    )

    if (score > 0) {
      fileCount++
      const result = {
        file,
        title,
        score,
        preview: contentResult?.snippet,
        matchCount: contentResult?.matchCount,
        lineNumber: contentResult?.lineNumber,
      }
      if (expandFiles) fileResults.push(result)
      else insertBoundedResult(fileResults, result, compareFileResults)
    }
  }

  return {
    workspaceCount,
    sessionCount,
    workspaces: expandWorkspaces ? workspaceResults.sort(compareWorkspaceResults) : workspaceResults,
    sessions: expandSessions ? sessionResults.sort(compareByScoreThenRecent) : sessionResults,
    fileCount,
    files: expandFiles ? fileResults.sort(compareFileResults) : fileResults,
  }
}
