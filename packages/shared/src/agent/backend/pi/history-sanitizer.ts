// input: Pi transcript messages from any provider before a model call
// output: The same transcript with malformed empty-name tool calls removed as pairs
// pos: Provider-neutral history boundary shared by OpenAI, Anthropic, and Gemini

type MessageRecord = {
  role?: unknown;
  content?: unknown;
  toolCallId?: unknown;
};

function hasToolName(block: { name?: unknown }): boolean {
  return typeof block.name === 'string' && block.name.trim().length > 0;
}

/**
 * Remove malformed tool calls and their results before any provider adapter
 * serializes the transcript. A valid call with the same ID protects its result
 * from being removed. The callback receives only a structural reason and ID,
 * never tool arguments or result content.
 */
export function sanitizeMalformedToolHistory<T>(
  messages: readonly T[],
  onDrop: (kind: 'tool_call' | 'tool_result', id?: string) => void = () => {},
): T[] {
  const records = messages as readonly MessageRecord[];
  const malformedIds = new Set<string>();
  const validIds = new Set<string>();

  for (const message of records) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type !== 'toolCall') continue;
      const id = typeof block.id === 'string' && block.id.length > 0 ? block.id : undefined;
      if (hasToolName(block)) {
        if (id) validIds.add(id);
      } else if (id) {
        malformedIds.add(id);
      }
    }
  }

  const removableResultIds = new Set(
    [...malformedIds].filter(id => !validIds.has(id)),
  );
  let changed = false;

  const sanitized = records.flatMap(message => {
    const resultId = typeof message.toolCallId === 'string' ? message.toolCallId : undefined;
    if (message.role === 'toolResult' && resultId && removableResultIds.has(resultId)) {
      changed = true;
      onDrop('tool_result', resultId);
      return [];
    }

    if (message.role !== 'assistant' || !Array.isArray(message.content)) {
      return [message];
    }

    const content = message.content.filter(block => {
      if (block.type !== 'toolCall' || hasToolName(block)) return true;
      changed = true;
      onDrop('tool_call', typeof block.id === 'string' ? block.id : undefined);
      return false;
    });

    return content.length === message.content.length
      ? [message]
      : [{ ...message, content }];
  });

  return changed ? sanitized as T[] : messages as T[];
}
