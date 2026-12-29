// input: Runtime lifecycle facts that have no transcript representation
// output: ActivitySignal union carried by AgentEvent
// pos: Type-only contract between the Pi adapter and the Host turn-activity snapshot

/**
 * Live execution facts for the processing indicator. They never enter the
 * transcript, session.jsonl or model context.
 *
 * `tool_call_*` means the model is still writing a call. Only the tool name is
 * carried, because unfinished arguments are not a product fact (ADR 0018).
 */
export type ActivitySignal =
  | { kind: 'model_connected' }
  | { kind: 'thinking_started' }
  | { kind: 'tool_call_started'; toolName: string }
  | { kind: 'tool_call_delta' }
  | { kind: 'tool_output'; toolUseId: string }
  | { kind: 'retry_waiting'; attempt: number; maxAttempts: number; delayMs: number }
  | { kind: 'retry_ended' }
  | { kind: 'compaction_started' }
  | { kind: 'compaction_ended' };
