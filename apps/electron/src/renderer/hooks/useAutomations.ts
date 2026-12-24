// input: Project or standalone task runtime ID and Electron automation APIs
// output: Runtime-owned metadata, action results, deletion confirmation, and mutation handlers
// pos: Renderer hook boundary between AppShell automation UI and backend automation config

/**
 * useAutomations
 *
 * Encapsulates all automations state management:
 * - Loading automations from automations.json
 * - Subscribing to live updates
 * - Test, toggle, duplicate, delete handlers
 * - Delete confirmation state
 * - Each consumer owns an explicit runtime; concurrent loads are coalesced
 */

import { useState, useCallback, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { Workspace } from '../../shared/types'
import { automationTargetErrorKey } from '@/components/automations/utils'
import { parseAutomationsConfig, type AutomationListItem, type TestResult, type ExecutionEntry } from '@/components/automations/types'

type AutomationsLoadApi = Pick<typeof window.electronAPI, 'getAutomations' | 'getAutomationLastExecuted'>

const automationsLoadCache = new Map<string, Promise<AutomationListItem[]>>()

export function __resetAutomationsLoadCacheForTests(): void {
  automationsLoadCache.clear()
}

async function loadAutomationsFromServer(
  workspaceId: string,
  api: AutomationsLoadApi,
): Promise<AutomationListItem[]> {
  const json = await api.getAutomations(workspaceId)
  if (!json) return [] // No automations configured yet
  return parseAutomationsConfig(json)
}

export function loadAutomationsForWorkspace(
  workspaceId: string,
  api: AutomationsLoadApi = window.electronAPI,
): Promise<AutomationListItem[]> {
  const existing = automationsLoadCache.get(workspaceId)
  if (existing) return existing

  const promise = (async () => {
    const items = await loadAutomationsFromServer(workspaceId, api)
    try {
      const map = await api.getAutomationLastExecuted(workspaceId)
      return items.map((item) => ({
        ...item,
        lastExecutedAt: map[item.id] ?? item.lastExecutedAt,
      }))
    } catch {
      return items
    }
  })()

  automationsLoadCache.set(workspaceId, promise)
  const clearIfCurrent = () => {
    if (automationsLoadCache.get(workspaceId) === promise) {
      automationsLoadCache.delete(workspaceId)
    }
  }
  promise.then(clearIfCurrent, clearIfCurrent)

  return promise
}

export interface UseAutomationsResult extends UseAutomationActionsResult {
  automations: AutomationListItem[]
  automationWorkspace: Workspace | null
  loadState: 'loading' | 'ready' | 'error'
  retryLoad: () => void
}

export interface UseAutomationActionsResult {
  automationTestResults: Record<string, TestResult>
  automationPendingDelete: string | null
  pendingDeleteAutomation: AutomationListItem | undefined
  setAutomationPendingDelete: (id: string | null) => void
  handleTestAutomation: (automationId: string) => void
  handleToggleAutomation: (automationId: string) => void
  handleDuplicateAutomation: (automationId: string) => void
  handleDeleteAutomation: (automationId: string) => void
  confirmDeleteAutomation: () => void
  getAutomationHistory: (automationId: string) => Promise<ExecutionEntry[]>
  handleReplayAutomation: (entry: ExecutionEntry) => Promise<void>
}

export function useAutomationActions(
  activeWorkspaceId: string | null | undefined,
  automations: AutomationListItem[],
  refresh?: () => void,
): UseAutomationActionsResult {
  const { t } = useTranslation()
  const [testResultsByRuntime, setTestResultsByRuntime] = useState<Record<string, Record<string, TestResult>>>({})
  const [pendingDelete, setPendingDelete] = useState<{ workspaceId: string; automation: AutomationListItem } | null>(null)
  const automationTestResults = activeWorkspaceId ? testResultsByRuntime[activeWorkspaceId] ?? {} : {}
  const automationPendingDelete = pendingDelete && pendingDelete.workspaceId === activeWorkspaceId ? pendingDelete.automation.id : null
  const setAutomationPendingDelete = useCallback((automationId: string | null) => {
    const automation = automations.find(item => item.id === automationId)
    setPendingDelete(automation && activeWorkspaceId ? { workspaceId: activeWorkspaceId, automation } : null)
  }, [activeWorkspaceId, automations])
  const setTestResult = useCallback((automationId: string, result: TestResult) => {
    if (!activeWorkspaceId) return
    setTestResultsByRuntime(previous => ({
      ...previous,
      [activeWorkspaceId]: { ...previous[activeWorkspaceId], [automationId]: result },
    }))
  }, [activeWorkspaceId])

  // Shared lookup — avoids repeating automations.find() in every callback
  const findAutomation = useCallback((id: string) => automations.find(h => h.id === id), [automations])

  // Test automation — aggregate all action results
  const handleTestAutomation = useCallback((automationId: string) => {
    const automation = findAutomation(automationId)
    if (!automation || !activeWorkspaceId) return

    setTestResult(automationId, { state: 'running' })

    window.electronAPI.testAutomation({
      workspaceId: activeWorkspaceId,
      automationId: automation.id,
      sessionId: automation.sessionId,
      automationName: automation.name,
      actions: automation.actions,
      permissionMode: automation.permissionMode,
      labels: automation.labels,
      telegramTopic: automation.telegramTopic,
    }).then((result) => {
      const actions = result.actions
      if (!actions || actions.length === 0) {
        setTestResult(automationId, { state: 'error', stderr: 'No actions to execute' })
        return
      }
      const hasError = actions.some(a => !a.success)
      const state = hasError ? 'error' : 'success'
      const stderr = actions.map(a => ('stderr' in a ? a.stderr : 'error' in a ? a.error : undefined)).filter(Boolean).join('\n')
      const duration = actions.reduce((sum, a) => sum + (a.duration ?? 0), 0)
      setTestResult(automationId, {
        state,
        stderr: stderr || undefined,
        duration: duration || undefined,
      })
    }).catch((err: Error) => {
      setTestResult(automationId, { state: 'error', stderr: err.message })
    })
  }, [findAutomation, activeWorkspaceId, setTestResult])

  const handleToggleAutomation = useCallback((automationId: string) => {
    const automation = findAutomation(automationId)
    if (!automation || !activeWorkspaceId) return
    window.electronAPI.setAutomationEnabled(
      activeWorkspaceId,
      automation.event,
      automation.matcherIndex,
      !automation.enabled,
    ).catch(() => {
      toast.error(t('toast.failedToToggleAutomation'))
    })
  }, [findAutomation, activeWorkspaceId])

  const handleDuplicateAutomation = useCallback((automationId: string) => {
    const automation = findAutomation(automationId)
    if (!automation || !activeWorkspaceId) return
    window.electronAPI.duplicateAutomation(activeWorkspaceId, automation.event, automation.matcherIndex)
      .catch(() => toast.error(t('toast.failedToDuplicateAutomation')))
  }, [findAutomation, activeWorkspaceId])

  // Delete: show confirmation dialog
  const handleDeleteAutomation = setAutomationPendingDelete

  const pendingDeleteAutomation = automationPendingDelete ? pendingDelete?.automation : undefined

  const confirmDeleteAutomation = useCallback(() => {
    if (!pendingDeleteAutomation || !activeWorkspaceId) return
    const failed = (error?: unknown) => {
      toast.error(t('toast.failedToDeleteAutomation'), {
        className: 'automation-notice',
        description: t(automationTargetErrorKey(error) ?? 'automations.checkTarget'),
      })
      refresh?.()
    }
    if (pendingDeleteAutomation.target) {
      window.electronAPI.deleteAutomation(activeWorkspaceId, pendingDeleteAutomation.target).catch(failed)
    } else {
      failed()
    }
    setAutomationPendingDelete(null)
  }, [pendingDeleteAutomation, activeWorkspaceId, setAutomationPendingDelete, refresh, t])

  // Both history views refetch when this callback changes. Replays write history
  // without necessarily triggering an automations.json change event.
  const [historyRevision, setHistoryRevision] = useState(0)
  const getAutomationHistory = useCallback(async (automationId: string): Promise<ExecutionEntry[]> => {
    if (!activeWorkspaceId) return []
    try {
      const entries = await window.electronAPI.getAutomationHistory(activeWorkspaceId, automationId, 20)
      const automation = findAutomation(automationId)
      // Legacy history IDs are event/index fallbacks. Hide them when no persisted ID exists
      // so a later deletion cannot display the record under another task.
      if (!automation?.target?.id) return []
      return entries.map((e, index) => ({
        id: `${e.id}-${e.ts}-${index}`,
        target: automation?.target,
        automationId: e.id,
        event: automation?.event ?? 'LabelAdd',
        status: e.ok ? 'success' as const : 'error' as const,
        duration: e.webhook?.durationMs ?? 0,
        timestamp: e.ts,
        sessionId: e.sessionId,
        actionSummary: e.webhook
          ? `Webhook ${e.webhook.method} ${e.webhook.url}${e.webhook.attempts && e.webhook.attempts > 1 ? ` (${e.webhook.attempts} attempts)` : ''}`
          : e.prompt,
        error: e.webhook?.error ?? e.error,
        webhookDetails: e.webhook ? {
          method: e.webhook.method,
          url: e.webhook.url,
          statusCode: e.webhook.statusCode,
          durationMs: e.webhook.durationMs,
          attempts: e.webhook.attempts,
          error: e.webhook.error,
          responseBody: e.webhook.responseBody,
        } : undefined,
      }))
    } catch {
      return []
    }
  }, [activeWorkspaceId, findAutomation, historyRevision])

  // Replay failed webhook actions for a specific automation
  const handleReplayAutomation = useCallback(async (entry: ExecutionEntry) => {
    if (!activeWorkspaceId) return
    try {
      const { target, webhookDetails } = entry
      if (!target?.id || !webhookDetails || entry.status !== 'error') {
        toast.error(t('automations.checkTarget'))
        refresh?.()
        return
      }
      const { results } = await window.electronAPI.replayAutomation(activeWorkspaceId, target, {
        ts: entry.timestamp, method: webhookDetails.method, url: webhookDetails.url,
      })
      const failures = results.filter(result => !result.success)
      if (failures.length) {
        const reasons = failures.map(result => result.error || (result.statusCode ? `HTTP ${result.statusCode}` : t('automations.noResponse')))
        toast.error(t('toast.webhookReplayFailed', { failed: failures.length, total: results.length }), {
          description: [...new Set(reasons)].join(' · '),
        })
      } else {
        toast.success(t('toast.webhookReplayCompleted'))
      }
    } catch (err) {
      const reason = automationTargetErrorKey(err)
      if (reason) {
        toast.error(t('toast.replayFailed', { error: t(reason) }), { className: 'automation-notice' })
      } else {
        toast.error(t('toast.replayFailed', { error: err instanceof Error ? err.message : String(err) }), {
          description: t('automations.checkTarget'),
        })
      }
      refresh?.()
    } finally {
      setHistoryRevision(value => value + 1)
    }
  }, [activeWorkspaceId, refresh, t])

  return {
    automationTestResults,
    automationPendingDelete,
    pendingDeleteAutomation,
    setAutomationPendingDelete,
    handleTestAutomation,
    handleToggleAutomation,
    handleDuplicateAutomation,
    handleDeleteAutomation,
    confirmDeleteAutomation,
    getAutomationHistory,
    handleReplayAutomation,
  }
}

const EMPTY_AUTOMATIONS: AutomationListItem[] = []

export function useAutomations(
  activeWorkspaceId: string | null | undefined,
): UseAutomationsResult {
  const [loaded, setLoaded] = useState<{ workspace: Workspace; automations: AutomationListItem[] } | null>(null)
  const [failedWorkspace, setFailedWorkspace] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  const retryLoad = useCallback(() => {
    if (activeWorkspaceId) automationsLoadCache.delete(activeWorkspaceId)
    setFailedWorkspace(null)
    setRetry(value => value + 1)
  }, [activeWorkspaceId])
  const current = loaded?.workspace.id === activeWorkspaceId ? loaded : null
  const automations = current?.automations ?? EMPTY_AUTOMATIONS
  const automationWorkspace = current?.workspace ?? null
  useEffect(() => {
    if (!activeWorkspaceId) return
    let cancelled = false
    let revision = 0
    const load = async () => {
      const request = ++revision
      try {
        const [workspace, items] = await Promise.all([
          window.electronAPI.resolveRuntimeWorkspace(activeWorkspaceId),
          loadAutomationsForWorkspace(activeWorkspaceId),
        ])
        if (!cancelled && request === revision) {
          if (!workspace) {
            setFailedWorkspace(activeWorkspaceId)
            return
          }
          setLoaded({ workspace, automations: items })
          setFailedWorkspace(null)
        }
      } catch {
        if (!cancelled && request === revision) setFailedWorkspace(activeWorkspaceId)
      }
    }
    void load()
    const unsubscribe = window.electronAPI.onAutomationsChanged(() => { void load() })
    return () => { cancelled = true; unsubscribe() }
  }, [activeWorkspaceId, retry])

  const actions = useAutomationActions(activeWorkspaceId, automations, retryLoad)
  const loadState = activeWorkspaceId && failedWorkspace === activeWorkspaceId ? 'error' : current ? 'ready' : 'loading'
  return { automations, automationWorkspace, loadState, retryLoad, ...actions }
}
