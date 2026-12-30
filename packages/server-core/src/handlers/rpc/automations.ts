// input: Project or standalone runtime IDs, automation actions, and matcher mutations
// output: Scoped atomic configuration mutations, manual execution, and history RPCs
// pos: Host automation boundary preserving Project grants and conversation bindings

import { readFileSync } from 'node:fs'
import { readFile } from 'fs/promises'
import { join } from 'path'
import { RPC_CHANNELS, type AutomationTarget, type WebhookReplayTarget } from '@craft-agent/shared/protocol'
import { isFreeConversationWorkspaceId, resolveRuntimeWorkspaceById } from '@craft-agent/shared/workspaces'
import { appendAutomationHistoryEntry } from '@craft-agent/shared/automations/history-store'
import { AUTOMATION_HISTORY_MAX_RUNS_PER_MATCHER, DEFAULT_WEBHOOK_METHOD } from '@craft-agent/shared/automations/constants'
import { replaceAutomationsConfigSync } from '@craft-agent/shared/automations/config-store'
import type { RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

// History file name — matches AUTOMATIONS_HISTORY_FILE from @craft-agent/shared/automations/constants
const HISTORY_FILE = 'automations-history.jsonl'
interface HistoryEntry { id: string; ts: number; ok: boolean; sessionId?: string; prompt?: string; error?: string; webhook?: { method: string; url: string; statusCode: number; durationMs: number; attempts?: number; error?: string; responseBody?: string } }

function requireAutomationExecutionGrant(workspace: NonNullable<ReturnType<typeof resolveRuntimeWorkspaceById>>): void {
  if (!isFreeConversationWorkspaceId(workspace.id) && workspace.automationsEnabled !== true) {
    throw new Error('Project automations are disabled by Host settings')
  }
}

// Per-workspace config mutex: serializes read-modify-write cycles on automations.json
// to prevent concurrent IPC calls from clobbering each other's changes.
const configMutexes = new Map<string, Promise<void>>()
function withConfigMutex<T>(workspaceRoot: string, fn: () => Promise<T>): Promise<T> {
  const prev = configMutexes.get(workspaceRoot) ?? Promise.resolve()
  const next = prev.then(fn, fn) // run fn regardless of previous result
  configMutexes.set(workspaceRoot, next.then(() => {}, () => {}))
  return next
}

// Shared helper: resolve workspace, read automations.json, validate matcher, mutate, write back
interface AutomationsConfigJson { automations?: Record<string, Record<string, unknown>[]>; [key: string]: unknown }
function targetIndex(config: AutomationsConfigJson, target: AutomationTarget): number {
  const events = config.automations ?? {}
  const matchers = events[target.event] ?? []
  if (target.id) {
    // The list and history identify tasks by ID across all events.
    const matches = Object.values(events).flat().filter(m => m.id === target.id)
    if (matches.length > 1) throw new Error('AUTOMATION_DUPLICATE_ID')
  }
  const matches = matchers.filter(m => (target.id ? m.id === target.id : !m.id)
    && JSON.stringify(m) === target.snapshot)
  if (matches.length > 1) throw new Error(target.id ? 'AUTOMATION_DUPLICATE_ID' : 'AUTOMATION_IDLESS_DUPLICATE')
  if (matches.length !== 1) throw new Error('AUTOMATION_TARGET_CHANGED')
  return matchers.indexOf(matches[0]!)
}

async function withAutomationMatcher(
  deps: HandlerDeps,
  workspaceId: string,
  eventName: string,
  reference: number | AutomationTarget,
  mutate: (matchers: Record<string, unknown>[], index: number, config: AutomationsConfigJson, genId: () => string) => void,
) {
  await deps.sessionManager.withProjectLifecycle(workspaceId, async workspace => {
    await withConfigMutex(workspace.rootPath, async () => {
      const { resolveAutomationOwnedPath, resolveAutomationsConfigPath, generateShortId } = await import('@craft-agent/shared/automations/resolve-config-path')
      const configPath = resolveAutomationOwnedPath(
        workspace.rootPath,
        resolveAutomationsConfigPath(workspace.rootPath),
      )

      // Keep read through replace synchronous so reload cannot backfill IDs between them.
      const raw = readFileSync(configPath, 'utf-8')
      const config = JSON.parse(raw)

      const eventMap = config.automations ?? {}
      const matchers = eventMap[eventName]
      const matcherIndex = typeof reference === 'number' ? reference : targetIndex(config, reference)
      if (!Array.isArray(matchers) || matcherIndex < 0 || matcherIndex >= matchers.length) {
        throw new Error(`Invalid automation reference: ${eventName}[${matcherIndex}]`)
      }

      mutate(matchers, matcherIndex, config, generateShortId)

      // Deletion must leave sibling snapshots intact for subsequent batch targets.
      if (typeof reference === 'number') {
        for (const eventMatchers of Object.values(eventMap)) {
          if (!Array.isArray(eventMatchers)) continue
          for (const m of eventMatchers as Record<string, unknown>[]) {
            if (!m.id) m.id = generateShortId()
          }
        }
      }

      replaceAutomationsConfigSync(workspace.rootPath, config)
      // Bun 1.3.14 (bundled with the headless server) misses atomic renames on macOS,
      // so the Host would keep running the old rules without this.
      deps.sessionManager.notifyConfigFileChange(workspace.rootPath, 'automations.json')
    })
  })
}

async function readHistory(rootPath: string, automationId: string): Promise<HistoryEntry[]> {
  const { resolveAutomationOwnedPath } = await import('@craft-agent/shared/automations/resolve-config-path')
  const content = await readFile(
    resolveAutomationOwnedPath(rootPath, join(rootPath, HISTORY_FILE)),
    'utf-8',
  )
  return content.trim().split('\n').filter(Boolean)
    .map(line => { try { return JSON.parse(line) } catch { return null } })
    .filter((e): e is HistoryEntry => e?.id === automationId)
}

function appendProjectAutomationHistory(
  deps: HandlerDeps,
  workspaceId: string,
  entry: Parameters<typeof appendAutomationHistoryEntry>[1],
): Promise<void> {
  return deps.sessionManager.withProjectLifecycle(
    workspaceId,
    workspace => appendAutomationHistoryEntry(workspace.rootPath, entry),
  )
}

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.automations.GET,
  RPC_CHANNELS.automations.TEST,
  RPC_CHANNELS.automations.SET_ENABLED,
  RPC_CHANNELS.automations.DUPLICATE,
  RPC_CHANNELS.automations.DELETE,
  RPC_CHANNELS.automations.GET_HISTORY,
  RPC_CHANNELS.automations.GET_LAST_EXECUTED,
  RPC_CHANNELS.automations.REPLAY,
] as const

export function registerAutomationsHandlers(server: RpcServer, deps: HandlerDeps): void {
  const log = deps.platform.logger

  // Get automations config for a workspace (read-only, resolves path server-side)
  server.handle(RPC_CHANNELS.automations.GET, async (_ctx, workspaceId: string) => {
    log.info(`AUTOMATIONS_GET: Loading automations for workspace: ${workspaceId}`)
    if (!resolveRuntimeWorkspaceById(workspaceId)) {
      log.error(`AUTOMATIONS_GET: Workspace not found: ${workspaceId}`)
      return null
    }
    try {
      return await deps.sessionManager.withProjectLifecycle(workspaceId, async workspace => {
        const { resolveAutomationOwnedPath, resolveAutomationsConfigPath } = await import('@craft-agent/shared/automations/resolve-config-path')
        const configPath = resolveAutomationOwnedPath(
          workspace.rootPath,
          resolveAutomationsConfigPath(workspace.rootPath),
        )
        log.info(`AUTOMATIONS_GET: Reading config from: ${configPath}`)
        const content = await readFile(configPath, 'utf-8')
        const parsed = JSON.parse(content)
        const eventCount = parsed?.automations ? Object.keys(parsed.automations).length : 0
        log.info(`AUTOMATIONS_GET: Loaded ${eventCount} event type(s) from ${configPath}`)
        return parsed
      })
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        log.info(`AUTOMATIONS_GET: No automations.json found for workspace ${workspaceId}`)
        return null // No automations configured yet
      }
      log.error(`AUTOMATIONS_GET: Error loading automations:`, error)
      throw error
    }
  })

  server.handle(RPC_CHANNELS.automations.TEST, async (_ctx, payload: import('@craft-agent/shared/protocol').TestAutomationPayload) => {
    const workspace = resolveRuntimeWorkspaceById(payload.workspaceId)
    if (!workspace) throw new Error('Workspace not found')
    requireAutomationExecutionGrant(workspace)

    const results: import('@craft-agent/shared/protocol').TestAutomationActionResult[] = []
    const { parsePromptReferences } = await import('@craft-agent/shared/automations')
    const { executeWebhookRequest, createWebhookHistoryEntry, createPromptHistoryEntry } = await import('@craft-agent/shared/automations/webhook-utils')

    for (const action of payload.actions) {
      const start = Date.now()

      if (action.type === 'webhook') {
        await deps.sessionManager.withProjectOperation(payload.workspaceId, async currentWorkspace => {
          requireAutomationExecutionGrant(currentWorkspace)
          // Cast needed: protocol DTO uses loose `method?: string`, WebhookAction uses strict union.
          const result = await executeWebhookRequest(action as import('@craft-agent/shared/automations').WebhookAction)
          const method = action.method ?? 'POST'

          results.push({
            ...result,
            duration: Date.now() - start,
          })

          if (payload.automationId) {
            const entry = createWebhookHistoryEntry({
              matcherId: payload.automationId,
              ok: result.success,
              method,
              url: action.url as string,
              statusCode: result.statusCode,
              durationMs: result.durationMs ?? 0,
              error: result.error,
              responseBody: result.responseBody,
            })
            try {
              await appendAutomationHistoryEntry(currentWorkspace.rootPath, entry)
            } catch (e) {
              log.warn('[Automations] Failed to write history:', e)
            }
          }
        })
        continue
      }

      // Prompt action
      // Parse @mentions from the prompt to resolve source/skill references
      const references = parsePromptReferences(action.prompt)

      try {
        const { sessionId } = await deps.sessionManager.executePromptAutomation({
          workspaceId: payload.workspaceId,
          workspaceRootPath: workspace.rootPath,
          prompt: action.prompt,
          sessionId: payload.sessionId,
          labels: payload.labels,
          permissionMode: payload.permissionMode,
          mentions: references.mentions,
          llmConnection: action.llmConnection,
          model: action.model,
          thinkingLevel: action.thinkingLevel,
          automationName: payload.automationName,
          telegramTopic: payload.telegramTopic,
        })
        results.push({
          type: 'prompt',
          success: true,
          sessionId,
          duration: Date.now() - start,
        })

        // Write history entry for test runs
        if (payload.automationId) {
          const entry = createPromptHistoryEntry({ matcherId: payload.automationId, ok: true, sessionId, prompt: action.prompt })
          try {
            await appendProjectAutomationHistory(deps, payload.workspaceId, entry)
          } catch (e) {
            log.warn('[Automations] Failed to write history:', e)
          }
        }
      } catch (err: unknown) {
        results.push({
          type: 'prompt',
          success: false,
          stderr: (err as Error).message,
          duration: Date.now() - start,
        })

        // Write failed history entry
        if (payload.automationId) {
          const entry = createPromptHistoryEntry({ matcherId: payload.automationId, ok: false, error: (err as Error).message, prompt: action.prompt })
          try {
            await appendProjectAutomationHistory(deps, payload.workspaceId, entry)
          } catch (e) {
            log.warn('[Automations] Failed to write history:', e)
          }
        }
      }
    }

    return { actions: results } satisfies import('@craft-agent/shared/protocol').TestAutomationResult
  })

  // Automation enabled state management (toggle enabled/disabled in automations.json)
  server.handle(RPC_CHANNELS.automations.SET_ENABLED, async (_ctx, workspaceId: string, eventName: string, matcherIndex: number, enabled: boolean) => {
    await withAutomationMatcher(deps, workspaceId, eventName, matcherIndex, (matchers, idx) => {
      if (enabled) {
        delete matchers[idx].enabled
      } else {
        matchers[idx].enabled = false
      }
    })
  })

  // Duplicate an automation matcher
  server.handle(RPC_CHANNELS.automations.DUPLICATE, async (_ctx, workspaceId: string, eventName: string, matcherIndex: number) => {
    await withAutomationMatcher(deps, workspaceId, eventName, matcherIndex, (matchers, idx, _config, genId) => {
      const clone = JSON.parse(JSON.stringify(matchers[idx]))
      clone.id = genId()
      clone.name = clone.name ? `${clone.name} Copy` : 'Untitled Copy'
      matchers.splice(idx + 1, 0, clone)
    })
  })

  // Delete an automation matcher
  server.handle(RPC_CHANNELS.automations.DELETE, async (_ctx, workspaceId: string, target: AutomationTarget) => {
    if (typeof target?.event !== 'string') throw new Error('Missing automation target')
    await withAutomationMatcher(deps, workspaceId, target.event, target, (matchers, idx, config) => {
      matchers.splice(idx, 1)
      if (matchers.length === 0) {
        const eventMap = config.automations
        if (eventMap) delete eventMap[target.event]
      }
    })
  })

  // Read execution history for a specific automation
  server.handle(RPC_CHANNELS.automations.GET_HISTORY, async (_ctx, workspaceId: string, automationId: string, limit = AUTOMATION_HISTORY_MAX_RUNS_PER_MATCHER) => {
    const clampedLimit = Math.max(1, Math.min(limit, AUTOMATION_HISTORY_MAX_RUNS_PER_MATCHER))
    try {
      return await deps.sessionManager.withProjectLifecycle(workspaceId, async workspace => {
        return (await readHistory(workspace.rootPath, automationId))
          .slice(-clampedLimit)
          .reverse()
      })
    } catch {
      return [] // File doesn't exist yet
    }
  })

  // History stores redacted URLs. Never guess when multiple actions share one.
  server.handle(RPC_CHANNELS.automations.REPLAY, async (_ctx, workspaceId: string, target: AutomationTarget, row: WebhookReplayTarget) => {
    return deps.sessionManager.withProjectOperation(workspaceId, async workspace => {
      requireAutomationExecutionGrant(workspace)
      const { resolveAutomationOwnedPath, resolveAutomationsConfigPath } = await import('@craft-agent/shared/automations/resolve-config-path')
      const { executeWebhookRequest, createWebhookHistoryEntry, redactUrl } = await import('@craft-agent/shared/automations/webhook-utils')
      if (!target?.id) throw new Error('Missing automation ID')
      const history = await readHistory(workspace.rootPath, target.id)
      const matches = history.filter(e => e.ts === row.ts && e.webhook
        && e.webhook.method === row.method && e.webhook.url === row.url)

      const raw = await readFile(
        resolveAutomationOwnedPath(workspace.rootPath, resolveAutomationsConfigPath(workspace.rootPath)),
        'utf-8',
      )
      const config: AutomationsConfigJson = JSON.parse(raw)
      const matchers = config.automations?.[target.event] ?? []
      const matcher = matchers[targetIndex(config, target)]!
      const actions = matcher.actions as import('@craft-agent/shared/automations').AutomationAction[]
      const candidates = actions.filter(a => a.type === 'webhook'
        && (a.method ?? DEFAULT_WEBHOOK_METHOD) === row.method && redactUrl(a.url) === row.url)
      const action = candidates[0]
      if (candidates.length > 1) throw new Error('AUTOMATION_WEBHOOK_AMBIGUOUS')
      if (matches.length !== 1 || matches[0]!.ok !== false) throw new Error('Failed webhook record unavailable')
      if (action?.type !== 'webhook') {
        const hasVariableAddress = actions.some(a => a.type === 'webhook' && /\$\{?[A-Z_][A-Z0-9_]*\}?/.test(a.url))
        throw new Error(hasVariableAddress ? 'AUTOMATION_WEBHOOK_ADDRESS_UNMATCHED' : 'AUTOMATION_TARGET_CHANGED')
      }

      const result = await executeWebhookRequest(action)
      const entry = createWebhookHistoryEntry({
        matcherId: target.id,
        ok: result.success,
        method: action.method,
        url: result.url,
        statusCode: result.statusCode,
        durationMs: result.durationMs ?? 0,
        error: result.error,
      })
      try {
        await appendAutomationHistoryEntry(workspace.rootPath, entry)
      } catch (e) {
        log.warn('[Automations] Failed to write replay history:', e)
      }
      return { results: [{ ...result, duration: result.durationMs ?? 0 }] }
    })
  })

  // Return last execution timestamp for all automations
  server.handle(RPC_CHANNELS.automations.GET_LAST_EXECUTED, async (_ctx, workspaceId: string) => {
    try {
      return await deps.sessionManager.withProjectLifecycle(workspaceId, async workspace => {
        const { resolveAutomationOwnedPath } = await import('@craft-agent/shared/automations/resolve-config-path')
        const content = await readFile(
          resolveAutomationOwnedPath(workspace.rootPath, join(workspace.rootPath, HISTORY_FILE)),
          'utf-8',
        )
        const result: Record<string, number> = {}
        for (const line of content.trim().split('\n')) {
          try {
            const entry = JSON.parse(line)
            if (entry.id && entry.ts) result[entry.id] = entry.ts
          } catch { /* skip malformed lines */ }
        }
        return result
      })
    } catch {
      return {}
    }
  })
}
