// input: Pi length-stopped assistant messages and the projected session boundary
// output: A durable text-only context replacement when Pi omitted visible output
// pos: Pi extension compensation for truncated responses that cannot be retried

import type { AssistantMessage, TextContent } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';

const RECOVERY_MARKER = 'storyflow-truncated-output-recovery';
const PENDING_RECOVERY_MARKER = 'storyflow-truncated-output-recovery-pending';

type RecoveryMarker = {
  targetId: string;
  status?: 'pending' | 'resolved';
};

type PendingRecovery = {
  message?: AssistantMessage;
  targetId?: string;
  text?: string;
};

type ResolvedRecovery = {
  message: AssistantMessage;
  targetId: string;
  text: string;
};

type ProjectedEntry = {
  sourceEntry: SessionEntry;
  messages: Array<{ role: string }>;
};

const isAssistant = (message: unknown): message is AssistantMessage =>
  typeof message === 'object' && message !== null && (message as { role?: unknown }).role === 'assistant';

function visibleText(message: { content: unknown }): string {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block): block is TextContent => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('');
}

/**
 * Pi removes a recoverable length response with an append-only context_edit before
 * agent_before_settle. Restore only the text the user saw when that edit really
 * happened. The replacement deliberately excludes thinking and tool calls, so a
 * continuation cannot receive an unpaired tool call or provider-private content.
 */
export function installTruncatedOutputRecovery(pi: ExtensionAPI): void {
  let pending: PendingRecovery[] = [];
  let inputLeafId: string | null = null;

  // Pi checks the last assistant between input and before_agent_start. Only
  // omissions added in this interval belong to the new prompt. Older null edits
  // can be deliberate deletions or attempts Pi already retried successfully.
  pi.on('input', (_event, context) => {
    if (context.isIdle()) inputLeafId = context.sessionManager.getLeafId();
  });

  function markPromptOmission(
    manager: ExtensionContext['sessionManager'],
    markerType = RECOVERY_MARKER,
    status?: RecoveryMarker['status'],
  ): boolean {
    const leaf = inputLeafId;
    inputLeafId = null;
    if (!leaf || manager.getLeafId() === leaf) return false;
    const branch = manager.getBranch();
    const start = branch.findIndex(entry => entry.id === leaf);
    if (start < 0) return false;
    for (const edit of branch.slice(start + 1)) {
      if (edit.type !== 'context_edit' || edit.replacement !== null) continue;
      const target = manager.getEntry(edit.targetId);
      if (target?.type !== 'message' || !isAssistant(target.message) || target.message.stopReason !== 'length') continue;
      pi.appendEntry(markerType, {
        targetId: target.id,
        ...(status ? { status } : {}),
      } satisfies RecoveryMarker);
      return true;
    }
    return false;
  }

  function markPendingRecoveries(manager: ExtensionContext['sessionManager']): void {
    const branch = manager.getBranch();
    const { activeTargets, pendingTargets } = readRecoveryMarkers(branch);
    for (const candidate of pending) {
      const recovery = rememberResolvedRecovery(branch, candidate);
      if (!recovery || activeTargets.has(recovery.targetId) || pendingTargets.has(recovery.targetId)) continue;
      pi.appendEntry(PENDING_RECOVERY_MARKER, {
        targetId: recovery.targetId,
        status: 'pending',
      } satisfies RecoveryMarker);
      pendingTargets.add(recovery.targetId);
    }
  }

  pi.on('before_agent_start', (_event, context) => {
    pending = [];
    if (!context?.sessionManager) return;
    // Short sessions can skip compaction altogether after the omission.
    markPromptOmission(context.sessionManager);
    pending = readRecoveryMarkers(context.sessionManager.getBranch()).recoveries;
  });

  pi.on('message_end', event => {
    if (isAssistant(event.message) && event.message.stopReason === 'length') pending.push({ message: event.message });
  });

  pi.on('session_compact', (event, context) => {
    if (!context?.sessionManager) {
      pending = [];
      return;
    }
    if (pending.length === 0) return;
    const branch = context.sessionManager.getBranch();
    const retryId = retryTargetId(branch, event.willRetry);
    const { staleTargets, pendingTargets } = readRecoveryMarkers(branch);
    // Ordinary failures leave no marker. A queued turn can still need the
    // omitted reply if the successful compaction kept its source entry.
    const retained = new Set(context.sessionManager.buildSessionProjection().entries
      .filter(entry => entry.messages.length === 0)
      .map(entry => entry.sourceEntry.id));
    const resolvedTargets = new Set<string>();
    for (const { targetId } of pending) {
      if (targetId && pendingTargets.has(targetId) && (targetId === retryId || !retained.has(targetId))) {
        resolvedTargets.add(targetId);
      }
    }
    for (const targetId of resolvedTargets) {
      pi.appendEntry(PENDING_RECOVERY_MARKER, { targetId, status: 'resolved' } satisfies RecoveryMarker);
    }
    pending = pending.filter(({ targetId }) =>
      targetId !== undefined && targetId !== retryId && retained.has(targetId) && !staleTargets.has(targetId),
    );
  });

  pi.on('session_before_compact', (event, context) => {
    // A new prompt replaces Pi's planned retry. Include the omitted reply in
    // this summary or recover it at before_agent_start if retained.
    const promptOmission = event.willRetry && markPromptOmission(context.sessionManager, PENDING_RECOVERY_MARKER, 'pending');
    if (event.willRetry) markPendingRecoveries(context.sessionManager);
    const branch = context.sessionManager.getBranch();
    const projection = context.sessionManager.buildSessionProjection();
    const firstKeptIndex = projection.entries.findIndex(entry => entry.sourceEntry.id === event.preparation.firstKeptEntryId);
    if (firstKeptIndex < 0) return;
    const retryId = retryTargetId(branch, event.willRetry && !promptOmission);
    const { recoveries, staleTargets } = readRecoveryMarkers(branch);
    const included = new Set<string>();
    const insertedByMessages = new Map<typeof event.preparation.messagesToSummarize, number>();
    for (const candidate of [...pending, ...recoveries]) {
      const recovery = rememberResolvedRecovery(branch, candidate);
      if (!recovery || recovery.targetId === retryId || included.has(recovery.targetId)) continue;
      // A marker is authoritative after reload. If it became stale through a
      // later edit, do not let the in-memory message resurrect it.
      if (staleTargets.has(recovery.targetId)) continue;
      included.add(recovery.targetId);
      const targetIndex = projection.entries.findIndex(entry => entry.sourceEntry.id === recovery.targetId);
      // Only summarize targets in the compacted prefix of this projection.
      if (targetIndex < 0 || targetIndex >= firstKeptIndex) continue;

      const replacement = {
        ...recovery.message,
        content: [{ type: 'text' as const, text: recovery.text }],
      };
      const turnStartIndex = event.preparation.isSplitTurn
        ? findTurnStartIndex(projection.entries, firstKeptIndex)
        : -1;
      const inTurnPrefix = turnStartIndex >= 0 && targetIndex >= turnStartIndex;
      const messages = inTurnPrefix
        ? event.preparation.turnPrefixMessages
        : event.preparation.messagesToSummarize;
      const rangeStart = inTurnPrefix ? turnStartIndex : findCompactionBoundaryIndex(projection.entries);
      const rangeEnd = inTurnPrefix ? firstKeptIndex : (turnStartIndex >= 0 ? turnStartIndex : firstKeptIndex);
      const insertionIndex = countCompactionMessages(projection.entries, rangeStart, Math.min(targetIndex, rangeEnd));
      const inserted = insertedByMessages.get(messages) ?? 0;
      messages.splice(Math.min(insertionIndex + inserted, messages.length), 0, replacement);
      insertedByMessages.set(messages, inserted + 1);
    }
  });

  function persistPending(branch: SessionEntry[]) {
    const markerTargets = readRecoveryMarkers(branch).activeTargets;
    for (const message of pending) {
      const recovery = rememberResolvedRecovery(branch, message);
      if (!recovery) continue;
      if (markerTargets.has(recovery.targetId)) continue;
      pi.appendEntry(RECOVERY_MARKER, { targetId: recovery.targetId } satisfies RecoveryMarker);
      markerTargets.add(recovery.targetId);
    }
  }

  pi.on('session_compact_failed', (event, context) => {
    if (event.aborted && pending.length && context?.sessionManager) persistPending(context.sessionManager.getBranch());
  });

  // Stopping a queued request skips agent_before_settle even outside compaction.
  pi.on('agent_settled', (event, context) => {
    if (event.aborted && pending.length && context?.sessionManager) persistPending(context.sessionManager.getBranch());
    pending = [];
  });

  pi.on('context', (event, context) => {
    if (pending.length === 0) return;
    const branch = context.sessionManager.getBranch();
    for (const recovery of pending) rememberResolvedRecovery(branch, recovery);
    const projection = context.sessionManager.buildSessionProjection();
    let inserted = 0;
    for (const recovery of pending) {
      if (!recovery.targetId || !recovery.text) continue;
      const targetIndex = projection.entries.findIndex(entry => entry.sourceEntry.id === recovery.targetId);
      const targetProjection = targetIndex < 0 ? undefined : projection.entries[targetIndex];
      if (!targetProjection || targetProjection.messages.length > 0) continue;
      const target = targetIndex < 0 ? undefined : projection.entries[targetIndex]?.sourceEntry;
      if (!target || target.type !== 'message' || !isAssistant(target.message)) continue;
      const insertionIndex = projection.entries
        .slice(0, targetIndex)
        .flatMap(entry => entry.messages)
        .filter(message => message.role !== 'system').length;
      if (event.messages.some(message =>
        isAssistant(message) &&
        message.timestamp === target.message.timestamp &&
        visibleText(message) === recovery.text,
      )) continue;
      event.messages.splice(Math.min(insertionIndex + inserted, event.messages.length), 0, {
        ...target.message,
        content: [{ type: 'text' as const, text: recovery.text }],
      });
      inserted++;
    }
  });

  pi.on('agent_before_settle', event => {
    const messages = pending;
    pending = [];
    const entries: Array<{ type: 'context_edit'; targetId: string; replacement: { content: [{ type: 'text'; text: string }] } }> = [];
    for (const message of messages) {
      const entry = event.context.contextEntries.find(candidate =>
        candidate.sourceEntry.type === 'message' &&
        isAssistant(candidate.sourceEntry.message) &&
        matchesTargetEntry(candidate.sourceEntry, message),
      );
      // A retained response was never removed by _omitRecoveryAttempt. This also
      // handles output that exactly reached the configured limit.
      if (!entry || entry.messages.length > 0) continue;

      const text = message.text ?? (message.message ? visibleText(message.message) : '');
      if (!text) continue;

      entries.push({
        type: 'context_edit' as const,
        targetId: entry.sourceEntry.id,
        replacement: { content: [{ type: 'text' as const, text }] },
      });
    }
    // Pi replaces the entire draft list, including any encrypted-reasoning resend.
    return entries.length > 0 ? { entries: [...event.entries, ...entries] } : undefined;
  });
}

// After reopening, Pi can retry an older assistant message if later replies
// are omitted from the projected context. Follow the removal in edit order.
function retryTargetId(branch: SessionEntry[], willRetry: boolean): string | undefined {
  if (!willRetry) return undefined;
  const entriesById = new Map(branch.map(entry => [entry.id, entry]));
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type !== 'context_edit' || entry.replacement !== null) continue;
    const target = entriesById.get(entry.targetId);
    if (target?.type === 'message' && isAssistant(target.message)) return entry.targetId;
  }
  return undefined;
}

function isRecoveryMarker(value: unknown): value is RecoveryMarker {
  if (typeof value !== 'object' || value === null || typeof (value as { targetId?: unknown }).targetId !== 'string') {
    return false;
  }
  const status = (value as { status?: unknown }).status;
  return status === undefined || status === 'pending' || status === 'resolved';
}

function readRecoveryMarkers(branch: SessionEntry[]) {
  const recoveries: ResolvedRecovery[] = [];
  const staleTargets = new Set<string>();
  const pendingTargets = new Set<string>();
  const activeTargets = new Set<string>();
  const indices = new Map(branch.map((entry, index) => [entry.id, index]));
  const latestMarkers = new Map<string, number>();
  for (let index = 0; index < branch.length; index++) {
    const entry = branch[index];
    if (entry?.type === 'custom' && (entry.customType === RECOVERY_MARKER || entry.customType === PENDING_RECOVERY_MARKER) && isRecoveryMarker(entry.data)) {
      latestMarkers.set(entry.data.targetId, index);
    }
  }
  for (let index = 0; index < branch.length; index++) {
    const markerEntry = branch[index];
    if (!markerEntry || markerEntry.type !== 'custom' ||
      (markerEntry.customType !== RECOVERY_MARKER && markerEntry.customType !== PENDING_RECOVERY_MARKER)) continue;
    const marker = markerEntry.data;
    if (!isRecoveryMarker(marker)) continue;
    if (latestMarkers.get(marker.targetId) !== index) continue;
    if (marker.status === 'resolved') {
      staleTargets.add(marker.targetId);
      continue;
    }
    if (markerEntry.customType === RECOVERY_MARKER) activeTargets.add(marker.targetId);
    if (markerEntry.customType === PENDING_RECOVERY_MARKER || marker.status === 'pending') pendingTargets.add(marker.targetId);
    staleTargets.add(marker.targetId);
    const targetIndex = indices.get(marker.targetId);
    if (targetIndex === undefined) continue;
    const target = branch[targetIndex];
    if (target?.type !== 'message' || !isAssistant(target.message)) continue;
    // A retained reply can receive its marker after a successful compaction.
    const beforeMarker = branch.slice(targetIndex + 1, index);
    if (beforeMarker.some(entry =>
      entry.type === 'compaction' && !isTargetKeptAfterCompaction(branch, targetIndex, entry),
    )) continue;
    if (branch.slice(index + 1).some(entry =>
      (entry.type === 'context_edit' && entry.targetId === marker.targetId) ||
      (entry.type === 'compaction' && !isTargetKeptAfterCompaction(branch, targetIndex, entry)),
    )) continue;
    // Recover the content visible immediately before Pi's null edit. A rewrite
    // supersedes the source message even when it has no visible text.
    const edits = beforeMarker.flatMap(entry =>
      entry.type === 'context_edit' && entry.targetId === target.id ? [entry.replacement] : [],
    );
    if (edits.at(-1) !== null) continue;
    const previous = edits.at(-2);
    if (previous === null) continue;
    const text = visibleText(previous ?? target.message);
    if (text) recoveries.push({ message: target.message, targetId: target.id, text });
  }
  // A reopened reply can receive its marker after more recent replies.
  recoveries.sort((a, b) => indices.get(a.targetId)! - indices.get(b.targetId)!);
  for (const recovery of recoveries) staleTargets.delete(recovery.targetId);
  return { recoveries, staleTargets, pendingTargets, activeTargets };
}

function resolveOmittedRecovery(branch: SessionEntry[], candidate: PendingRecovery): ResolvedRecovery | undefined {
  const targetIndex = findTargetIndex(branch, candidate);
  const target = targetIndex < 0 ? undefined : branch[targetIndex];
  if (targetIndex < 0 || !target || target.type !== 'message' || !isAssistant(target.message)) return undefined;
  const edit = [...branch.slice(targetIndex + 1)].reverse().find(entry => entry.type === 'context_edit' && entry.targetId === target.id);
  if (!edit || edit.type !== 'context_edit' || edit.replacement !== null) return undefined;
  const text = candidate.text ?? visibleText(target.message);
  return text ? { message: target.message, targetId: target.id, text } : undefined;
}

function rememberResolvedRecovery(branch: SessionEntry[], candidate: PendingRecovery): ResolvedRecovery | undefined {
  const recovery = resolveOmittedRecovery(branch, candidate);
  if (recovery) {
    candidate.targetId = recovery.targetId;
    candidate.text = recovery.text;
  }
  return recovery;
}

function findTargetIndex(branch: SessionEntry[], candidate: PendingRecovery): number {
  if (candidate.targetId) return branch.findIndex(entry => entry.id === candidate.targetId);
  const identityIndex = candidate.message
    ? branch.findIndex(entry => entry.type === 'message' && entry.message === candidate.message)
    : -1;
  if (identityIndex >= 0) return identityIndex;
  return branch.findIndex(entry =>
    entry.type === 'message' && isAssistant(entry.message) &&
    entry.message.timestamp === candidate.message?.timestamp,
  );
}

function matchesTargetEntry(entry: SessionEntry, candidate: PendingRecovery): boolean {
  if (entry.type !== 'message' || !isAssistant(entry.message)) return false;
  if (candidate.targetId) return entry.id === candidate.targetId;
  if (candidate.message && entry.message === candidate.message) return true;
  return entry.message.timestamp === candidate.message?.timestamp;
}

function isTargetKeptAfterCompaction(branch: SessionEntry[], targetIndex: number, entry: SessionEntry): boolean {
  if (entry.type !== 'compaction') return true;
  const firstKeptIndex = branch.findIndex(candidate => candidate.id === entry.firstKeptEntryId);
  return firstKeptIndex >= 0 && targetIndex >= firstKeptIndex;
}

function findCompactionBoundaryIndex(entries: ProjectedEntry[]): number {
  const index = entries.findIndex(entry =>
    entry.sourceEntry.type === 'compaction' && entry.messages.length > 0,
  );
  return index < 0 ? 0 : index + 1;
}

function findTurnStartIndex(entries: ProjectedEntry[], firstKeptIndex: number): number {
  for (let index = firstKeptIndex - 1; index >= 0; index--) {
    if (entries[index]?.messages.some(message =>
      message.role === 'user' || message.role === 'bashExecution' || message.role === 'custom' ||
      message.role === 'branchSummary' || message.role === 'compactionSummary',
    )) return index;
  }
  return -1;
}

function countCompactionMessages(
  entries: ProjectedEntry[],
  start: number,
  end: number,
): number {
  return entries
    .slice(Math.max(0, start), Math.max(0, end))
    .reduce((count, entry) => count + entry.messages.filter(message => message.role !== 'system').length, 0);
}
