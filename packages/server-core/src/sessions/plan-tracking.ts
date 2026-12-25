// input: ManagedSession and its persisted pending plan
// output: Accept-and-compact state transitions and cold-session reads
// pos: SessionManager commits these transitions alongside the transcript

import { getPendingPlanExecution as getStoredPendingPlanExecution } from '@craft-agent/shared/sessions'
import type { ManagedSession } from './managed-session'

export type PendingPlanExecutionState = NonNullable<ManagedSession['pendingPlanExecution']> & {
  executionDispatched: boolean
}

export function setPendingPlanExecution(managed: ManagedSession, planPath: string, draftInputSnapshot?: string): void {
  managed.pendingPlanExecution = { planPath, draftInputSnapshot, awaitingCompaction: true, executionDispatched: false }
}

export function markCompactionComplete(managed: ManagedSession): void {
  const pending = managed.pendingPlanExecution
  if (pending?.awaitingCompaction) managed.pendingPlanExecution = { ...pending, awaitingCompaction: false }
}

export function markPendingPlanExecutionDispatched(managed: ManagedSession): void {
  const pending = managed.pendingPlanExecution
  // Mount recovery and the live completion event can both read the ready plan.
  // Only the first caller may proceed to submit the approval.
  if (!pending || pending.awaitingCompaction || pending.executionDispatched) {
    throw new Error('Pending plan is no longer available for dispatch')
  }
  managed.pendingPlanExecution = { ...pending, executionDispatched: true }
}

export function clearPendingPlanExecution(managed: ManagedSession): void {
  managed.pendingPlanExecution = undefined
}

export function getPendingPlanExecution(managed: ManagedSession): PendingPlanExecutionState | null {
  if (!managed.messagesLoaded) return getStoredPendingPlanExecution(managed.workspace.rootPath, managed.id)
  const pending = managed.pendingPlanExecution
  return pending ? { ...pending, executionDispatched: pending.executionDispatched === true } : null
}
