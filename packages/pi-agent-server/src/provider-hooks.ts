// input: Pi-native provider lifecycle events and Storyflow provider settings.
// output: Provider headers, correlation, diagnostics, model call records, managed selection, encrypted-reasoning recovery and disabled cache warming.
// pos: Narrow provider extension below session orchestration and above Pi transports.

import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, ProviderHeaders } from '@earendil-works/pi-ai';
import { randomUUID } from 'node:crypto';
import type { ModelCallRecord } from '../../core/src/types/index.ts';
import { clearLastApiError, setStoredError } from '../../shared/src/provider-diagnostics.ts';

import { classifyError, installToolDiagnostics, modelUsageFields, type ReportDiagnostic } from './diagnostics.ts';
import { createManagedFallback, type ManagedFallbackOptions } from './managed-fallback.ts';
import { installEncryptedReasoningRecovery } from './encrypted-reasoning-recovery.ts';
import { installTruncatedOutputRecovery } from './truncated-output-recovery.ts';

const CONTEXT_1M_BETA = 'context-1m-2025-08-07';

function setAnthropicBeta(headers: ProviderHeaders, beta: string, enabled: boolean): void {
  const key = Object.keys(headers).find(name => name.toLowerCase() === 'anthropic-beta') ?? 'anthropic-beta';
  const values = (headers[key] ?? '').split(',').map(value => value.trim()).filter(Boolean);
  const next = enabled
    ? Array.from(new Set([...values, beta]))
    : values.filter(value => value !== beta);
  headers[key] = next.length > 0 ? next.join(',') : null;
}

interface ActiveModelCall {
  id: string;
  attempt: number;
  requestedModel?: string;
  /** Start of the first attempt; retries keep it. */
  startedAt: number;
  /** Start of this attempt; the diagnostics log times attempts one by one. */
  attemptStartedAt: number;
  /** Measured from `startedAt`; reset by a retry. */
  firstContentMs?: number;
}

function toModelCallRecord(call: ActiveModelCall, model?: string, ended?: AssistantMessage): ModelCallRecord {
  const usage = ended?.usage;
  return {
    modelCallId: call.id,
    attempt: call.attempt,
    model: ended?.model ?? model,
    stopReason: ended?.stopReason,
    usage: usage && usage.totalTokens > 0 ? {
      inputTokens: usage.input,
      outputTokens: usage.output,
      reasoningTokens: usage.reasoning,
      cacheReadTokens: usage.cacheRead,
      cacheCreationTokens: usage.cacheWrite,
    } : undefined,
    firstContentMs: call.firstContentMs,
    durationMs: ended && Math.max(0, Date.now() - call.startedAt),
  };
}

export function createProviderHooks(options: {
  enable1MContext: boolean;
  fallback?: ManagedFallbackOptions;
  /**
   * Reports a call when it starts, first outputs and ends, so a process exit
   * still leaves its ID. Later reports, including retries, replace earlier ones.
   */
  onModelCall?(call: ModelCallRecord): void;
  /** Content-free diagnostics of every attempt, including compaction and subagent requests. */
  report?: ReportDiagnostic;
}): InlineExtension {
  const installFallback = options.fallback ? createManagedFallback(options.fallback) : undefined;
  return {
    name: 'storyflow-provider-hooks',
    factory(pi) {
      pi.on('cache_warming_decision', () => ({ action: 'stop' }));
      let activeModelCall: ActiveModelCall | undefined;
      let compacting = false;
      const report = (model?: string, ended?: AssistantMessage) => {
        if (activeModelCall && !compacting) options.onModelCall?.(toModelCallRecord(activeModelCall, model, ended));
      };

      let requestedModel: string | undefined;
      const log = options.fallback?.diagnostic;
      const record: ReportDiagnostic = data => { log?.(data); options.report?.(data); };
      if (options.report) installToolDiagnostics(pi, options.report);
      pi.on('before_agent_start', (_event, ctx) => {
        requestedModel = ctx.model?.id;
        activeModelCall = undefined;
        compacting = false;
      });
      installFallback?.(pi);
      installEncryptedReasoningRecovery(pi, {
        diagnostic: data => log?.({ ...data, model_call_id: activeModelCall?.id, attempt: activeModelCall?.attempt }),
      });
      installTruncatedOutputRecovery(pi);

      pi.on('before_provider_headers', (event, context) => {
        activeModelCall = activeModelCall
          ? { ...activeModelCall, attempt: activeModelCall.attempt + 1, attemptStartedAt: Date.now(), firstContentMs: undefined }
          : { id: randomUUID(), attempt: 0, requestedModel: requestedModel ?? context.model?.id, startedAt: Date.now(), attemptStartedAt: Date.now() };
        event.headers['x-storyflow-model-call-id'] = activeModelCall.id;
        event.headers['x-storyflow-attempt'] = String(activeModelCall.attempt);
        event.headers['x-storyflow-correlation-version'] = '2';
        if (options.fallback?.getConfig()?.managedConnection) event.headers['x-storyflow-error-format'] = 'sdk-v1';
        const retryIndex = options.fallback?.getSession()?.retryAttempt;
        if (retryIndex !== undefined) event.headers['x-storyflow-retry-index'] = String(retryIndex);
        if (activeModelCall.requestedModel) event.headers['x-storyflow-requested-model'] = activeModelCall.requestedModel;
        record({ event: 'model_request', model_call_id: activeModelCall.id, attempt: activeModelCall.attempt, retry_index: retryIndex, requested_model: activeModelCall.requestedModel, effective_model: context.model?.id, api: context.model?.api });
        report(context.model?.id);

        if (context.model?.api !== 'anthropic-messages' || context.model.provider !== 'anthropic') return;
        setAnthropicBeta(event.headers, CONTEXT_1M_BETA, options.enable1MContext);
      });

      pi.on('message_update', event => {
        if (!activeModelCall || activeModelCall.firstContentMs !== undefined || !['text_delta', 'thinking_delta', 'toolcall_start'].includes(event.assistantMessageEvent.type)) return;
        activeModelCall.firstContentMs = Math.max(0, Date.now() - activeModelCall.startedAt);
        record({ event: 'model_first_content', model_call_id: activeModelCall.id, attempt: activeModelCall.attempt, elapsed_ms: Date.now() - activeModelCall.attemptStartedAt });
        report(event.message.role === 'assistant' ? event.message.model : undefined);
      });
      pi.on('message_end', (event) => {
        if (event.message.role === 'assistant' && activeModelCall) {
          const message = event.message;
          record({
            event: 'model_stream_end', model_call_id: activeModelCall.id, attempt: activeModelCall.attempt, effective_model: message.model,
            elapsed_ms: Date.now() - activeModelCall.attemptStartedAt, stop_reason: message.stopReason,
            outcome: message.stopReason === 'error' ? 'error' : message.stopReason === 'aborted' ? 'aborted' : message.stopReason === 'length' ? 'incomplete' : 'completed',
            error_code: message.stopReason === 'error' ? classifyError(message.errorMessage) : undefined,
            ...modelUsageFields(message.usage),
          });
          report(message.model, message);
        }
        if (event.message.role === 'assistant' && event.message.stopReason !== 'error') activeModelCall = undefined;
      });

      pi.on('agent_settled', () => { activeModelCall = undefined; });
      // Compaction sends provider requests without an assistant message_end. Keep
      // them unreported, and from sharing an ID, attempt count or start time with
      // the calls around them.
      const setCompacting = (value: boolean) => () => {
        compacting = value;
        activeModelCall = undefined;
      };
      pi.on('session_before_compact', setCompacting(true));
      pi.on('session_compact', setCompacting(false));
      pi.on('session_compact_failed', setCompacting(false));

      pi.on('after_provider_response', (event) => {
        if (activeModelCall) record({ event: 'model_response', model_call_id: activeModelCall.id, attempt: activeModelCall.attempt, http_status: event.status, elapsed_ms: Date.now() - activeModelCall.attemptStartedAt });
        if (event.status < 400) {
          clearLastApiError();
          return;
        }

        const statusText = new Response(null, { status: event.status }).statusText;
        setStoredError({
          status: event.status,
          statusText,
          message: `Provider returned HTTP ${event.status}${statusText ? ` ${statusText}` : ''}`,
          timestamp: Date.now(),
        });
      });
    },
  };
}
