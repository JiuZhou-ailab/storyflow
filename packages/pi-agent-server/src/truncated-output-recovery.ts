// input: Pi length-stopped assistant messages and the projected session boundary
// output: A durable text-only context replacement when Pi omitted visible output
// pos: Pi extension compensation for truncated responses that cannot be retried

import type { AssistantMessage, TextContent } from '@earendil-works/pi-ai';
import type { ExtensionAPI, SessionEntry } from '@earendil-works/pi-coding-agent';

const RECOVERY_MARKER = 'storyflow-truncated-output-recovery';

type RecoveryMarker = {
  targetId: string;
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

const isAssistant = (message: unknown): message is AssistantMessage =>
  typeof message === 'object' && message !== null && (message as { role?: unknown }).role === 'assistant';

function visibleText(message: AssistantMessage): string {
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block): block is TextContent => block.type === 'text' && typeof block.text === 'string')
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

  pi.on('before_agent_start', (_event, context) => {
    pending = [];
    if (!context?.sessionManager) return;
    pending = readDurableRecoveries(context.sessionManager.getBranch());
  });

  pi.on('message_end', event => {
    if (isAssistant(event.message) && event.message.stopReason === 'length') pending.push({ message: event.message });
  });

  pi.on('session_compact', () => {
    // Any successful compaction changes the projection. The length response was
    // either retained by a non-retry compaction or already handled by recovery.
    // In both cases it must not be restored at the settle boundary.
    pending = [];
  });

  pi.on('session_before_compact', (event, context) => {
    const branch = context.sessionManager.getBranch();
    const durable = readDurableRecoveries(branch);
    const markerTargets = new Set(
      branch.flatMap(entry =>
        entry.type === 'custom' && entry.customType === RECOVERY_MARKER && isRecoveryMarker(entry.data)
          ? [entry.data.targetId]
          : [],
      ),
    );
    const candidates = [...pending, ...durable];
    const included = new Set<string>();
    for (const candidate of candidates) {
      const recovery = resolveOmittedRecovery(branch, candidate);
      if (!recovery || included.has(recovery.targetId)) continue;
      // A marker is authoritative after reload. If it became stale through a
      // later edit, do not let the in-memory message resurrect it.
      if (!candidate.targetId && markerTargets.has(recovery.targetId)) continue;
      included.add(recovery.targetId);
      const alreadySummarized = [
        ...event.preparation.messagesToSummarize,
        ...event.preparation.turnPrefixMessages,
      ].some(message => isAssistant(message) && message.timestamp === recovery.message.timestamp);
      if (alreadySummarized) continue;
      event.preparation.messagesToSummarize.push({
        ...recovery.message,
        content: [{ type: 'text' as const, text: recovery.text }],
      });
    }
  });

  pi.on('session_compact_failed', (event, context) => {
    if (!event.aborted || !context?.sessionManager) return;
    const branch = context.sessionManager.getBranch();
    for (const message of pending) {
      const recovery = resolveOmittedRecovery(branch, message);
      if (!recovery) continue;
      pi.appendEntry(RECOVERY_MARKER, { targetId: recovery.targetId } satisfies RecoveryMarker);
    }
  });

  pi.on('context', (event, context) => {
    if (pending.length === 0) return;
    const projection = context.sessionManager.buildSessionProjection();
    let inserted = 0;
    for (const recovery of pending) {
      if (!recovery.targetId || !recovery.text) continue;
      const targetIndex = projection.entries.findIndex(entry => entry.sourceEntry.id === recovery.targetId);
      const target = targetIndex < 0 ? undefined : projection.entries[targetIndex]?.sourceEntry;
      if (!target || target.type !== 'message' || !isAssistant(target.message)) continue;
      const insertionIndex = projection.entries
        .slice(0, targetIndex)
        .flatMap(entry => entry.messages)
        .filter(message => message.role !== 'system').length;
      if (event.messages.some(message => message.role === 'assistant' && message.timestamp === target.message.timestamp)) continue;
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
        (message.targetId === candidate.sourceEntry.id || candidate.sourceEntry.message.timestamp === message.message?.timestamp),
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
    return entries.length > 0 ? { entries } : undefined;
  });
}

function isRecoveryMarker(value: unknown): value is RecoveryMarker {
  return typeof value === 'object' && value !== null &&
    typeof (value as { targetId?: unknown }).targetId === 'string';
}

function readDurableRecoveries(branch: SessionEntry[]): PendingRecovery[] {
  const recoveries: PendingRecovery[] = [];
  const entriesById = new Map(branch.map(entry => [entry.id, entry]));
  for (let index = 0; index < branch.length; index++) {
    const markerEntry = branch[index];
    if (!markerEntry || markerEntry.type !== 'custom' || markerEntry.customType !== RECOVERY_MARKER) continue;
    const marker = markerEntry.data;
    if (!isRecoveryMarker(marker)) continue;
    const targetIndex = branch.findIndex(entry => entry.id === marker.targetId);
    const target = entriesById.get(marker.targetId);
    if (targetIndex < 0 || !target || target.type !== 'message' || !isAssistant(target.message)) continue;
    const entriesAfterMarker = branch.slice(index + 1);
    // A later compaction or edit means the user or Pi changed the projection
    // after the stop. Do not resurrect content from before that change.
    if (branch.slice(targetIndex + 1, index).some(entry => entry.type === 'compaction')) continue;
    if (entriesAfterMarker.some(entry => entry.type === 'compaction' || (entry.type === 'context_edit' && entry.targetId === marker.targetId))) continue;
    const text = visibleText(target.message);
    if (text) recoveries.push({ message: target.message, targetId: target.id, text });
  }
  return recoveries;
}

function resolveOmittedRecovery(branch: SessionEntry[], candidate: PendingRecovery): ResolvedRecovery | undefined {
  const targetIndex = branch.findIndex(entry =>
    entry.type === 'message' &&
    isAssistant(entry.message) &&
    (entry.id === candidate.targetId || entry.message.timestamp === candidate.message?.timestamp),
  );
  const target = targetIndex < 0 ? undefined : branch[targetIndex];
  if (targetIndex < 0 || !target || target.type !== 'message' || !isAssistant(target.message)) return undefined;
  const edit = [...branch.slice(targetIndex + 1)].reverse().find(entry => entry.type === 'context_edit' && entry.targetId === target.id);
  if (!edit || edit.type !== 'context_edit' || edit.replacement !== null) return undefined;
  const text = candidate.text ?? visibleText(target.message);
  return text ? { message: target.message, targetId: target.id, text } : undefined;
}
