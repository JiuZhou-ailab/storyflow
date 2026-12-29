// input: Untrusted diagnostic records from the Pi subprocess, the Product Host and the Electron logger
// output: Closed event/field whitelist, record types derived from it, and the process-wide sink
// pos: Content-free diagnostics contract; hosts own storage, emitters own timing

import { AbortReason } from '../types.ts';

/**
 * Diagnostics leave the user's machine inside feedback bundles, so this table is the
 * privacy boundary: a field that is not listed, or whose value has the wrong shape, is
 * dropped. Never add free text here (messages, commands, paths, file names, URLs, tool
 * arguments or results, stderr). Log an enum, a number or an opaque ID instead.
 */
type Check<T> = (value: unknown) => T | undefined;

const REDACTED = '[redacted]';

const count: Check<number> = value =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
const integer: Check<number> = value => Number.isSafeInteger(value) ? value as number : undefined;
const flag: Check<boolean> = value => typeof value === 'boolean' ? value : undefined;
const oneOf = <const T extends string>(...allowed: T[]): Check<T> => value =>
  allowed.includes(value as T) ? value as T : undefined;
const matching = (pattern: RegExp): Check<string> => value =>
  typeof value === 'string' && pattern.test(value) ? value : undefined;
/** Names chosen by users or models: keep the event readable when the value is not a plain identifier. */
const nameMatching = (pattern: RegExp): Check<string> => value =>
  typeof value !== 'string' || !value ? undefined : pattern.test(value) ? value : REDACTED;

const id = matching(/^[\w:-]{1,128}$/);
const errorCode = matching(/^[A-Za-z]\w{0,63}$/);
const toolName = nameMatching(/^[\w-]{1,128}$/);
// Vendor prefixes need `/` and Vertex versions need `@`; absolute paths, drive letters, URLs,
// ARNs (account IDs) and email addresses do not pass.
const modelName = nameMatching(/^(?![A-Za-z]:|arn:|.*\/\/|.*@.*\.[A-Za-z])[A-Za-z0-9][\w.:@/+-]{0,127}$/);
/** `function:line:column` inside our own bundle. The file name is intentionally left out. */
const codeSite = matching(/^[\w$.<>#]{1,80}:\d+:\d+$/);
const codeSites: Check<string[]> = value => {
  const sites = Array.isArray(value) ? value.slice(0, 3).flatMap(site => codeSite(site) ?? []) : [];
  return sites.length ? sites : undefined;
};

const modelCall = { model_call_id: id, attempt: count };
const toolCall = { tool_call_id: id, tool: toolName };

const COMMON_FIELDS = {
  /** Epoch milliseconds at the emitter; pipe backlog must not shift the timeline. */
  ts: count,
  session_id: id,
  /** Number of user messages in the session, including the current one; absent between turns. */
  turn: count,
  /** `internal` covers titles, summaries, suggestions and other host-initiated queries. */
  origin: oneOf('main', 'subagent', 'call_llm', 'internal'),
};

const EVENT_FIELDS = {
  model_request: { ...modelCall, retry_index: count, requested_model: modelName, effective_model: modelName, api: matching(/^[a-z][a-z-]{0,63}$/) },
  /** Response headers arrived. */
  model_response: { ...modelCall, http_status: count, elapsed_ms: count },
  model_first_content: { ...modelCall, elapsed_ms: count },
  model_stream_end: {
    ...modelCall,
    effective_model: modelName,
    elapsed_ms: count,
    stop_reason: oneOf('pending', 'stop', 'length', 'toolUse', 'error', 'aborted', 'deferred'),
    outcome: oneOf('completed', 'incomplete', 'error', 'aborted'),
    error_code: errorCode,
    input_tokens: count,
    output_tokens: count,
    /** Subset of output_tokens; absent when the provider does not report it. */
    reasoning_tokens: count,
    cache_read_tokens: count,
    cache_write_tokens: count,
  },
  tool_start: toolCall,
  /** duration_ms covers execution only and is absent when the tool never ran. */
  tool_end: { ...toolCall, duration_ms: count, status: oneOf('completed', 'error'), timed_out: flag, timeout_ms: count },
  retry_start: { target: oneOf('model', 'summary'), attempt: count, max_attempts: count, delay_ms: count, error_code: errorCode },
  retry_end: { target: oneOf('model', 'summary'), attempt: count, success: flag },
  compaction_start: { reason: oneOf('manual', 'threshold', 'overflow') },
  compaction_end: {
    reason: oneOf('manual', 'threshold', 'overflow'),
    outcome: oneOf('completed', 'error', 'aborted'),
    will_retry: flag,
    error_code: errorCode,
  },
  stop: { source: oneOf(...Object.values(AbortReason)) },
  subprocess_start: { pid: count },
  subprocess_exit: {
    pid: count,
    exit_code: integer,
    signal: matching(/^SIG[A-Z0-9]{2,12}$/),
    uptime_ms: count,
    expected: flag,
    error_code: errorCode,
  },
  /** One warn/error log call. Messages mix in paths, commands and content, so only the call site is kept. */
  log: {
    level: oneOf('warn', 'error'),
    scope: matching(/^[\w-]{1,32}$/),
    process: oneOf('main', 'renderer'),
    call_sites: codeSites,
    error_name: errorCode,
    error_code: errorCode,
    error_sites: codeSites,
  },
  /** Records lost because the previous writes failed. */
  log_gap: { dropped: count },
} satisfies Record<string, Record<string, Check<unknown>>>;

type EventFields = typeof EVENT_FIELDS;
type FieldValues<Fields> = {
  [Key in keyof Fields]?: Fields[Key] extends Check<infer Value> ? Value | undefined : never;
};

export type AgentDiagnosticEvent = keyof EventFields;
export type AgentDiagnosticOrigin = NonNullable<FieldValues<typeof COMMON_FIELDS>['origin']>;
/** Emitters are checked against the same table that filters records at runtime. */
export type AgentDiagnostic = {
  [Event in AgentDiagnosticEvent]: { event: Event } & FieldValues<EventFields[Event]> & FieldValues<typeof COMMON_FIELDS>;
}[AgentDiagnosticEvent];

/** Rebuild a record from whitelisted fields only. Unknown events return undefined. */
export function sanitizeAgentDiagnostic(record: unknown): Record<string, unknown> | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const source = record as Record<string, unknown>;
  if (typeof source.event !== 'string' || !Object.hasOwn(EVENT_FIELDS, source.event)) return undefined;
  const fields: Record<string, Check<unknown>> = { ...COMMON_FIELDS, ...EVENT_FIELDS[source.event as AgentDiagnosticEvent] };
  const safe: Record<string, unknown> = { event: source.event };
  for (const [key, check] of Object.entries(fields)) {
    const value = Object.hasOwn(source, key) ? check(source[key]) : undefined;
    if (value !== undefined) safe[key] = value;
  }
  return safe;
}

export type AgentDiagnosticSink = (record: AgentDiagnostic) => void;

let sink: AgentDiagnosticSink | undefined;

/** Installed once by a host that persists diagnostics. Without a sink, records are discarded. */
export function setAgentDiagnosticSink(next: AgentDiagnosticSink | undefined): void {
  sink = next;
}

export function emitAgentDiagnostic(record: AgentDiagnostic): void {
  sink?.({ ts: Date.now(), ...record });
}
