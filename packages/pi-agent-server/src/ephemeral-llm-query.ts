// input: One LLM query plus initialized Pi auth, model registry, and runtime configuration
// output: Exact text, integrity status, usage and effective budgets from a disposable Pi session
// pos: Ephemeral completion lifecycle used by call_llm and product mini-completions

import {
  createAgentSession,
  SessionManager as PiSessionManager,
  DefaultResourceLoader,
  SettingsManager,
  getAgentDir,
} from '@earendil-works/pi-coding-agent';
import type {
  AgentSession,
  AgentSessionEvent,
  CreateAgentSessionOptions,
  ModelRuntime,
} from '@earendil-works/pi-coding-agent';
import { Compile } from 'typebox/compile';
import { getDefaultSummarizationModel } from '../../shared/src/config/models.ts';
import { THINKING_TO_PI } from '../../shared/src/agent/backend/pi/constants.ts';
import type { PiInitMessage } from '../../shared/src/agent/backend/pi/protocol.ts';
import {
  llmQueryTimeoutMs,
  type LLMQueryRequest,
  type LLMQueryResult,
} from '../../shared/src/agent/llm-tool.ts';
import { withTimeout } from '../../shared/src/utils/with-timeout.ts';
import { observeSessionDiagnostics, type ReportDiagnostic } from './diagnostics.ts';
import { createProviderHooks } from './provider-hooks.ts';
import { createSystemPromptOverride } from './system-prompt-override.ts';
import { resolveChatGptPlanModel, resolvePiModel, isDeniedMiniModelId } from './model-resolution.ts';
import { pickProviderAppropriateMiniModel } from './pick-mini-model.ts';

interface EphemeralLlmQueryContext {
  config: PiInitMessage;
  getConfig?(): PiInitMessage;
  isCancelled?(): boolean;
  activeSessions?: Set<AgentSession>;
  cwd: string;
  modelRuntime: ModelRuntime;
  preferCustomEndpoint: boolean;
  debug: (message: string) => void;
  report?: ReportDiagnostic;
}

const EPHEMERAL_SESSION_CLEANUP_TIMEOUT_MS = 5_000;
const MAX_QUERY_OUTPUT_TOKENS = 32768;

/**
 * Headroom added to an explicit `maxTokens` while thinking is on. Providers count reasoning against
 * the output cap, so an answer-sized value could be spent entirely on thinking (#682). Keyed by the
 * requested level; the 8192/16384 defaults are already whole budgets and get no reserve.
 */
const THINKING_RESERVE_TOKENS: Record<NonNullable<LLMQueryRequest['thinkingLevel']>, number> = {
  off: 0, low: 4096, medium: 8192, high: 16384, xhigh: 16384, max: 16384,
};

/** Dispose an ephemeral session without letting a stalled provider block the caller. */
export async function disposeEphemeralLlmSession(
  session: AgentSession,
  debug: (message: string) => void,
  timeoutMs = EPHEMERAL_SESSION_CLEANUP_TIMEOUT_MS,
): Promise<void> {
  try {
    session.dispose();
  } catch (error) {
    debug(`[queryLlm] Session dispose failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await withTimeout(
      Promise.resolve().then(() => session.abort()),
      timeoutMs,
      'queryLlm cleanup timed out',
    );
  } catch (error) {
    debug(`[queryLlm] Session abort cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function queryLlmWithEphemeralPiSession(
  request: LLMQueryRequest,
  context: EphemeralLlmQueryContext,
): Promise<LLMQueryResult> {
  const { config, modelRuntime, preferCustomEndpoint, debug } = context;
  debug('[queryLlm] Starting');

  const requestedThinkingLevel = request.thinkingLevel ?? 'medium';
  const piThinkingLevel = THINKING_TO_PI[requestedThinkingLevel];
  const plan = config.chatGptPlan;
  // Sign in with ChatGPT rejects max_output_tokens, so Pi omits it.
  if (plan && request.maxTokens !== undefined) throw new Error('maxTokens is not supported with a ChatGPT subscription');
  const requestedBudget = plan ? undefined : (request.maxTokens ?? (request.longOutput ? 16384 : 8192));
  const timeoutMs = llmQueryTimeoutMs(request);
  if (requestedBudget !== undefined && (!Number.isInteger(requestedBudget) || requestedBudget < 1 || requestedBudget > MAX_QUERY_OUTPUT_TOKENS)) {
    throw new Error(`maxTokens must be between 1 and ${MAX_QUERY_OUTPUT_TOKENS}`);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error('timeoutMs must be between 1 and 300000');
  if (!Object.hasOwn(THINKING_TO_PI, request.thinkingLevel ?? 'medium')) throw new Error('Invalid thinkingLevel');
  const deadline = performance.now() + timeoutMs;
  const timeoutWarning = `queryLlm timed out after ${timeoutMs / 1000}s`;
  let model = request.model ?? config.miniModel ?? (plan ? config.model : getDefaultSummarizationModel());
  const piAuthProvider = config.piAuth?.provider;

  if (plan) {
    if (!request.model && !resolveChatGptPlanModel(modelRuntime, model, plan)) model = config.model;
  } else if (config.piAuth) {
    const authProvider = config.piAuth.provider;
    const bareModel = model.startsWith('pi/') ? model.slice(3) : model;
    const resolved = resolvePiModel(modelRuntime, bareModel, authProvider, preferCustomEndpoint);
    const resolvedProvider = (resolved as { provider?: string } | undefined)?.provider;
    const isCompatible = resolvedProvider === authProvider || resolvedProvider === 'custom-endpoint';
    if (!resolved || !isCompatible || isDeniedMiniModelId(model, piAuthProvider)) {
      if (request.model) throw new Error(`Requested model is not available: ${request.model}`);
      const providerDefault = authProvider === 'anthropic'
        ? undefined
        : pickProviderAppropriateMiniModel(authProvider, modelRuntime, preferCustomEndpoint);
      const fallback = providerDefault ?? getDefaultSummarizationModel();
      debug(`[queryLlm] Model ${bareModel} incompatible with ${authProvider} (resolved: ${resolvedProvider}), falling back to ${fallback}`);
      model = fallback;
    }
  }

  const runQueryWithModel = async (modelId: string): Promise<LLMQueryResult> => {
    if (performance.now() >= deadline) return { text: '', status: 'cancelled', stopReason: 'aborted', timeoutMs, warning: timeoutWarning };
    debug(`[queryLlm] Using model: ${modelId}`);
    const piModel = plan
      ? resolveChatGptPlanModel(modelRuntime, modelId, plan)
      : resolvePiModel(modelRuntime, modelId, config.piAuth?.provider, preferCustomEndpoint);
    if (!piModel) {
      throw new Error(
        `Could not resolve mini model "${modelId}" for provider "${config.piAuth?.provider ?? '(unknown)'}"`,
      );
    }

    const settingsManager = SettingsManager.inMemory();
    const ephemeralOptions: CreateAgentSessionOptions = {
      cwd: context.cwd,
      modelRuntime,
      tools: [],
      sessionManager: PiSessionManager.inMemory(),
      settingsManager,
      model: piModel,
      ...(piThinkingLevel ? { thinkingLevel: piThinkingLevel } : {}),
    };
    const promptOverride = createSystemPromptOverride();
    promptOverride.set(request.systemPrompt ?? 'Reply with ONLY the requested text. No explanation.');
    let activeSession: AgentSession | null = null;
    const resourceLoader = new DefaultResourceLoader({
      cwd: context.cwd,
      agentDir: config.agentDir || getAgentDir(),
      settingsManager,
      extensionFactories: [
        promptOverride.extension,
        createProviderHooks({ enable1MContext: config.enable1MContext === true, report: context.report, fallback: { getSession: () => activeSession, getConfig: context.getConfig ?? (() => config), fixedModel: !!request.model, diagnostic: data => debug(JSON.stringify(data)) } }),
      ],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: promptOverride.overrideResourcePrompt,
    });
    await resourceLoader.reload();
    ephemeralOptions.resourceLoader = resourceLoader;

    const { session } = await createAgentSession(ephemeralOptions);
    let effectiveMaxTokens: number | undefined;
    if (requestedBudget !== undefined) {
      // Native fallback can swap the model, so resolve the budget for the one actually called and keep
      // Pi's length recovery (session.maxOutputTokens) on the same number.
      const applyBudget = (model: { reasoning: boolean; maxTokens: number }): number => {
        const reserve = request.maxTokens !== undefined && model.reasoning ? THINKING_RESERVE_TOKENS[requestedThinkingLevel] : 0;
        const capacity = Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : 8192;
        return session.maxOutputTokens = Math.min(MAX_QUERY_OUTPUT_TOKENS, requestedBudget + reserve, capacity);
      };
      effectiveMaxTokens = applyBudget(piModel);
      const stream = session.agent.streamFunction;
      session.agent.streamFunction = (model, input, options) => {
        effectiveMaxTokens = applyBudget(model);
        debug(`[queryLlm] model=${model.id} budget=${effectiveMaxTokens} requestedThinking=${requestedThinkingLevel} deadlineMs=${timeoutMs}`);
        return stream(model, input, { ...options, maxTokens: effectiveMaxTokens,
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        });
      };
    }
    try {
      activeSession = session;
      context.activeSessions?.add(session);
      if (context.report) observeSessionDiagnostics(session, context.report);
      await session.bindExtensions({});
      if (context.isCancelled?.()) return { text: '', status: 'cancelled', model: piModel.id, stopReason: 'aborted' };
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) return { text: '', status: 'cancelled', model: piModel.id, stopReason: 'aborted', timeoutMs, warning: timeoutWarning };

      debug(`[queryLlm] Created ephemeral session: ${session.sessionId}`);
      let result = '';
      let effectiveModel = piModel.id;
      let lastError = '';
      let stopReason: string | undefined;
      let usage: { input?: number; output?: number } | undefined;
      const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
        if (event.type !== 'message_end') return;
        const message = event.message as {
          role?: string;
          model?: string;
          content?: string | Array<{ type: string; text?: string }>;
          stopReason?: string;
          usage?: { input?: number; output?: number };
          errorMessage?: string;
        };
        if (message.role !== 'assistant') return;
        effectiveModel = message.model ?? effectiveModel;
        stopReason = message.stopReason;
        usage = message.usage;
        lastError = message.stopReason === 'error' || message.stopReason === 'aborted' ? message.errorMessage ?? message.stopReason : '';
        if (message.stopReason === 'error' && message.errorMessage) {
          lastError = message.errorMessage;
          debug(`[queryLlm] API error in message_end: ${message.errorMessage}`);
        }
        if (typeof message.content === 'string') {
          result = message.content;
        } else if (Array.isArray(message.content)) {
          result = message.content
            .filter(content => content.type === 'text' && content.text)
            .map(content => content.text!)
            .join('');
        }
      });

      try {
        await withTimeout(
          (async () => { await session.prompt(request.prompt); await session.waitForIdle(); })(),
          remainingMs,
          timeoutWarning,
        );
        if (performance.now() >= deadline) throw new Error(timeoutWarning);
        debug(`[queryLlm] Result length: ${result.trim().length}`);
        if (!lastError && stopReason !== 'length' && request.outputSchema) {
          try {
            const original = JSON.parse(result);
            if (!Compile(request.outputSchema).Check(original)) throw new Error('JSON schema validation failed');
          } catch (error) {
            lastError = `Output does not match the declared JSON schema: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
        const status = context.isCancelled?.() || stopReason === 'aborted' ? 'cancelled' : lastError ? 'failed'
          : stopReason === 'length' || !result.trim() ? 'incomplete' : 'completed';
        return { text: result, model: effectiveModel, status, stopReason, requestedThinkingLevel, timeoutMs,
          ...(effectiveMaxTokens !== undefined ? { maxTokens: effectiveMaxTokens } : {}),
          inputTokens: usage?.input, outputTokens: usage?.output,
          ...(status !== 'completed' ? { warning: lastError || 'Model output is incomplete.' } : {}),
        };
      } catch (error) {
        const warning = error instanceof Error ? error.message : String(error);
        return { text: result, model: effectiveModel, status: context.isCancelled?.() || warning.startsWith('queryLlm timed out') ? 'cancelled' : 'failed', stopReason: context.isCancelled?.() || warning.startsWith('queryLlm timed out') ? 'aborted' : 'error', warning,
          ...(effectiveMaxTokens !== undefined ? { maxTokens: effectiveMaxTokens } : {}), requestedThinkingLevel, timeoutMs,
          inputTokens: usage?.input, outputTokens: usage?.output };
      } finally {
        unsubscribe();
      }
    } finally {
      // A provider can ignore the abort signal while its socket is stalled.
      // Dispose immediately, then give the SDK a short bounded window to
      // settle. The query deadline must also bound cleanup, otherwise a call
      // that timed out can remain visible as running indefinitely.
      await disposeEphemeralLlmSession(session, debug);
      context.activeSessions?.delete(session);
    }
  };

  return runQueryWithModel(model);
}
