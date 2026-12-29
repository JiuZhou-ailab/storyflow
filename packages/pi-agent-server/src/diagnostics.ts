// input: Pi extension and session events from main, subagent and ephemeral sessions
// output: Content-free diagnostic records for tools, retries and compaction, stamped with time and origin
// pos: Subprocess half of the diagnostics contract; the Host whitelists again before writing

import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentSession, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { AgentDiagnostic, AgentDiagnosticOrigin } from '../../shared/src/agent/backend/pi/diagnostics.ts';
import type { PiOutboundMessage } from '../../shared/src/agent/backend/pi/protocol.ts';
import { parseError } from '../../shared/src/agent/errors.ts';
import { llmQueryTimeoutMs } from '../../shared/src/agent/llm-tool.ts';
import { resolveBashTimeout } from './bash-tool.ts';
import { WEB_FETCH_TIMEOUT_MS, WEB_SCRAPE_TIMEOUT_MS, WEB_SEARCH_TIMEOUT_MS } from './tools/timeouts.ts';

export type ReportDiagnostic = (record: AgentDiagnostic) => void;

/** The Host runs source tools through the MCP SDK, whose default request timeout applies. */
const MCP_REQUEST_TIMEOUT_MS = 60_000;
/** Timers and the monotonic tool clock may disagree by a few milliseconds. */
const TIMEOUT_TOLERANCE_MS = 10;

export function createDiagnosticReporter(
  send: (message: PiOutboundMessage) => void,
  origin: AgentDiagnosticOrigin,
): ReportDiagnostic {
  return record => send({ type: 'diagnostic', record: { ...record, ts: Date.now(), origin } });
}

/** Provider error text can quote the request, so only its classification leaves this process. */
export function classifyError(message: string | undefined): string | undefined {
  return message ? parseError(new Error(message)).code : undefined;
}

export function modelUsageFields(usage: AssistantMessage['usage'] | undefined) {
  if (!usage || !(usage.totalTokens > 0)) return {};
  return {
    input_tokens: usage.input,
    output_tokens: usage.output,
    reasoning_tokens: usage.reasoning,
    cache_read_tokens: usage.cacheRead,
    cache_write_tokens: usage.cacheWrite,
  };
}

/** Known execution limit of a tool, or undefined when it has none. */
export function toolTimeoutMs(tool: string, input: Record<string, unknown>): number | undefined {
  switch (tool) {
    case 'bash': {
      const seconds = resolveBashTimeout(typeof input.timeout === 'number' ? input.timeout : undefined);
      // Pi rejects the call for any other value, so no limit ever applied.
      return seconds > 0 ? seconds * 1000 : undefined;
    }
    case 'web_fetch': return WEB_FETCH_TIMEOUT_MS;
    case 'web_scrape': return WEB_SCRAPE_TIMEOUT_MS;
    case 'web_search': return WEB_SEARCH_TIMEOUT_MS;
    case 'mcp__session__call_llm': return llmQueryTimeoutMs(input);
  }
  return tool.startsWith('mcp__') && !tool.startsWith('mcp__session__') ? MCP_REQUEST_TIMEOUT_MS : undefined;
}

export function installToolDiagnostics(pi: ExtensionAPI, report: ReportDiagnostic): void {
  const limits = new Map<string, number>();
  // OpenAI Responses joins the call ID and a long opaque item ID with `|`.
  const toolCall = (event: { toolCallId: string; toolName: string }) =>
    ({ tool_call_id: event.toolCallId.split('|')[0], tool: event.toolName });

  pi.on('tool_execution_start', event => report({ event: 'tool_start', ...toolCall(event) }));
  // Only this event carries the input as executed, after permission hooks changed it.
  pi.on('tool_result', event => {
    const limit = toolTimeoutMs(event.toolName, event.input);
    if (limit !== undefined) limits.set(event.toolCallId, limit);
  });
  pi.on('tool_execution_end', event => {
    const limit = limits.get(event.toolCallId);
    limits.delete(event.toolCallId);
    report({
      event: 'tool_end',
      ...toolCall(event),
      duration_ms: event.durationMs,
      status: event.isError ? 'error' : 'completed',
      timeout_ms: limit,
      // Error texts differ per tool and change over time; elapsed time does not.
      ...(limit !== undefined && event.durationMs !== undefined
        ? { timed_out: event.isError && event.durationMs >= limit - TIMEOUT_TOLERANCE_MS }
        : {}),
    });
  });
}

/** Retry and compaction events never reach Pi extensions, only session subscribers. */
export function observeSessionDiagnostics(session: AgentSession, report: ReportDiagnostic): () => void {
  return session.subscribe(event => {
    switch (event.type) {
      case 'auto_retry_start':
      case 'summarization_retry_scheduled':
        report({
          event: 'retry_start',
          target: event.type === 'auto_retry_start' ? 'model' : 'summary',
          attempt: event.attempt,
          max_attempts: event.maxAttempts,
          delay_ms: event.delayMs,
          error_code: classifyError(event.errorMessage),
        });
        break;
      case 'auto_retry_end':
        report({ event: 'retry_end', target: 'model', attempt: event.attempt, success: event.success });
        break;
      case 'summarization_retry_finished':
        // Pi does not say how it ended; the enclosing compaction_end does.
        report({ event: 'retry_end', target: 'summary' });
        break;
      case 'compaction_start':
        report({ event: 'compaction_start', reason: event.reason });
        break;
      case 'compaction_end':
        report({
          event: 'compaction_end',
          reason: event.reason,
          outcome: event.aborted ? 'aborted' : event.result ? 'completed' : 'error',
          will_retry: event.willRetry,
          error_code: event.aborted ? undefined : classifyError(event.errorMessage),
        });
        break;
    }
  });
}
