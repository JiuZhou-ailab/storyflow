// input: Pi length-stopped assistant messages and the projected session boundary
// output: A durable text-only context replacement when Pi omitted visible output
// pos: Pi extension compensation for truncated responses that cannot be retried

import type { AssistantMessage, TextContent } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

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
  let pending: AssistantMessage[] = [];

  pi.on('before_agent_start', () => {
    pending = [];
  });

  pi.on('message_end', event => {
    if (isAssistant(event.message) && event.message.stopReason === 'length') pending.push(event.message);
  });

  pi.on('session_compact', () => {
    // Any successful compaction changes the projection. The length response was
    // either retained by a non-retry compaction or already handled by recovery.
    // In both cases it must not be restored at the settle boundary.
    pending = [];
  });

  pi.on('agent_before_settle', event => {
    const messages = pending;
    pending = [];
    for (const message of messages) {
      const entry = event.context.contextEntries.find(candidate =>
        candidate.sourceEntry.type === 'message' &&
        isAssistant(candidate.sourceEntry.message) &&
        candidate.sourceEntry.message.timestamp === message.timestamp,
      );
      // A retained response was never removed by _omitRecoveryAttempt. This also
      // handles output that exactly reached the configured limit.
      if (!entry || entry.messages.length > 0) continue;

      const text = visibleText(message);
      if (!text) continue;

      return {
        entries: [{
          type: 'context_edit' as const,
          targetId: entry.sourceEntry.id,
          replacement: { content: [{ type: 'text' as const, text }] },
        }],
      };
    }
  });
}
