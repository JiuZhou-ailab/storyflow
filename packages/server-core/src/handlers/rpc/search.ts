// input: Runtime-scoped search requests and the active transport workspace context
// output: Typed session and document hits owned by that runtime workspace, cancellable by request ID
// pos: Search RPC boundary; prevents application search from crossing runtime domains

import {
  RPC_CHANNELS,
  type WorkspaceSearchRequest,
  type WorkspaceSearchResponse,
} from '@craft-agent/shared/protocol'
import { getWorkspaceByNameOrId } from '@craft-agent/shared/config'
import {
  getWorkspaceSessionsPath,
  resolveRuntimeWorkspaceById,
} from '@craft-agent/shared/workspaces'
import {
  SearchUnavailableError,
  searchSessions,
  searchWorkspaceDocuments,
} from '@craft-agent/server-core/services'
import type { RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { resolveContextWorkspaceId } from './file-workspace-scope'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.search.QUERY_WORKSPACE,
  RPC_CHANNELS.search.CANCEL_WORKSPACE,
  RPC_CHANNELS.sessions.SEARCH_CONTENT,
] as const

export function registerSearchHandlers(server: RpcServer, deps: HandlerDeps): void {
  const searches = new Map<string, AbortController>()
  const keyFor = (clientId: string, workspaceId: string, requestId: string) =>
    JSON.stringify([clientId, workspaceId, requestId])
  const validateRequestId = (id: unknown): id is string =>
    typeof id === 'string' && id.length > 0 && id.length <= 256
  // Both search channels share one registry, so one cancel channel serves them.
  const beginSearch = (ctx: RequestContext, workspaceId: string, requestId: string) => {
    const key = keyFor(ctx.clientId, workspaceId, requestId)
    if (searches.has(key)) throw new Error('Search request ID is already active')
    const controller = new AbortController()
    searches.set(key, controller)
    return {
      controller,
      signal: ctx.workspaceSignal
        ? AbortSignal.any([controller.signal, ctx.workspaceSignal])
        : controller.signal,
      release: () => { searches.delete(key) },
    }
  }

  server.handle(RPC_CHANNELS.search.CANCEL_WORKSPACE, (ctx, requestId: string) => {
    if (!validateRequestId(requestId)) throw new Error('Invalid search request ID')
    const workspaceId = resolveContextWorkspaceId(ctx, deps)
    if (workspaceId) searches.get(keyFor(ctx.clientId, workspaceId, requestId))?.abort()
  })
  server.handle(
    RPC_CHANNELS.search.QUERY_WORKSPACE,
    async (ctx, request: WorkspaceSearchRequest): Promise<WorkspaceSearchResponse> => {
      if (!request || typeof request.query !== 'string') throw new Error('Search query must be a string')
      if (request.requestId !== undefined && !validateRequestId(request.requestId)) throw new Error('Invalid search request ID')
      const offset = request.documentOffset ?? 0
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid document offset')
      const query = request.query.trim()
      if (query.length < 2) return { status: 'complete', hits: [] }

      const workspaceId = resolveContextWorkspaceId(ctx, deps)
      if (!workspaceId) throw new Error('Search requires an active workspace')

      const workspace = deps.resolveRuntimeWorkspaceById?.(workspaceId) ?? resolveRuntimeWorkspaceById(workspaceId)
      if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)

      const searchId = request.requestId ?? crypto.randomUUID()
      const { controller, signal, release } = beginSearch(ctx, workspaceId, searchId)
      let total = 0
      let skipped: string[] = []
      const work = [
        offset ? Promise.resolve([]) : searchSessions(query, getWorkspaceSessionsPath(workspace.rootPath), { searchId, signal }),
        searchWorkspaceDocuments(query, workspace.rootPath, {
          searchId, signal, offset,
          onCoverage(count, paths) {
            total = count
            skipped = paths
          },
        }),
        offset ? Promise.resolve([]) : Promise.resolve().then(() => deps.sessionManager.getSessions(workspace.id)),
      ] as const
      try {
        const [sessionResults, documentResults, sessions] = await Promise.all(work)
        signal.throwIfAborted()
        const hiddenSessionIds = new Set(sessions.filter(session => session.hidden).map(session => session.id))

        return {
          status: 'complete',
          ...(skipped.length && { skippedDocuments: skipped }),
          ...(total > offset + documentResults.length && { remainingDocuments: total - offset - documentResults.length }),
          hits: [
            ...sessionResults
              .filter(result => !hiddenSessionIds.has(result.sessionId))
              .map(result => ({
                kind: 'session' as const,
                sessionId: result.sessionId,
                matchCount: result.matchCount,
                snippet: result.matches[0]?.snippet ?? '',
              })),
            ...documentResults.map(result => ({
              kind: 'document' as const,
              path: result.path,
              relativePath: result.relativePath,
              lineNumber: result.matches[0]?.lineNumber ?? 1,
              matchCount: result.matchCount,
              snippet: result.matches[0]?.snippet ?? '',
            })),
          ],
        }
      } catch (error) {
        if (signal.aborted) return { status: 'cancelled', hits: [] }
        if (error instanceof SearchUnavailableError) {
          deps.platform.logger.warn('[search] Workspace search unavailable', {
            workspaceId,
            searchId,
            reason: error.message,
          })
          return { status: 'unavailable', hits: [], message: error.message }
        }
        throw error
      } finally {
        // Stop a sibling scan on failure as well; no scan outlives this request.
        controller.abort()
        await Promise.allSettled(work)
        release()
      }
    },
  )

  // Session list filter: conversations only, addressed by an explicit workspace.
  server.handle(
    RPC_CHANNELS.sessions.SEARCH_CONTENT,
    async (ctx, workspaceIdOrName: string, query: string, requestId?: string) => {
      const log = deps.platform.logger
      const workspace = getWorkspaceByNameOrId(workspaceIdOrName)
      if (!workspace) {
        log.warn('[search] Session search workspace not found', { workspaceId: workspaceIdOrName })
        return []
      }
      const searchId = validateRequestId(requestId) ? requestId : crypto.randomUUID()
      // Cancellation only knows the caller's own workspace, so register under that one.
      const { signal, release } = beginSearch(ctx, resolveContextWorkspaceId(ctx, deps) ?? workspace.id, searchId)
      try {
        const results = await searchSessions(query, getWorkspaceSessionsPath(workspace.rootPath), { searchId, signal })
        // Filter out hidden sessions (e.g., mini edit sessions)
        const sessions = await deps.sessionManager.getSessions(workspace.id)
        const hiddenSessionIds = new Set(sessions.filter(session => session.hidden).map(session => session.id))
        return results.filter(result => !hiddenSessionIds.has(result.sessionId))
      } catch (error) {
        // The caller that cancelled has already moved on to another query.
        if (signal.aborted) return []
        throw error
      } finally {
        release()
      }
    },
  )
}
