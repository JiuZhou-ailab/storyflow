// input: Pi ModelRuntime catalog, requested model ID, and authenticated provider
// output: One provider-compatible Pi model or an unavailable-model classification
// pos: Canonical model resolution policy shared by primary and ephemeral sessions

import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { PiInitMessage } from '../../shared/src/agent/backend/pi/protocol.ts';
import { stripPiPrefix } from './custom-endpoint-models.ts';

// Re-export from shared so the auth-aware mini-model denylist has a single
// source of truth (also used by `getMiniModel()` at selection time).
export { isDeniedMiniModelId } from '../../shared/src/config/llm-connections.ts';

// Re-export the PiModel type used by callers
type PiModel = ReturnType<ModelRuntime['getModel']>;

/** SIWC grants only OpenAI's public Responses route and the host-approved catalog. */
export function resolveChatGptPlanModel(
  models: ModelRuntime,
  modelId: string,
  plan: NonNullable<PiInitMessage['chatGptPlan']>,
): PiModel {
  const id = stripPiPrefix(modelId);
  if (!plan.modelIds.includes(id)) return undefined;
  const model = models.getModel('openai', id);
  return model?.id === id && model.provider === 'openai' && model.api === 'openai-responses' &&
    model.baseUrl === 'https://api.openai.com/v1' ? model : undefined;
}

/**
 * Resolve a Pi SDK model from the registry, with optional custom-endpoint precedence.
 *
 * Resolution order:
 * 1. If `preferCustomEndpoint` is true, try `'custom-endpoint'` provider first
 * 2. Exact provider+model lookup via `piAuthProvider`
 * 3. Full `getAll()` scan by id/name
 * 4. Common provider fallback list (includes 'custom-endpoint')
 */
export function resolvePiModel(
  models: ModelRuntime,
  modelId: string,
  piAuthProvider?: string,
  preferCustomEndpoint?: boolean,
): PiModel | undefined {
  // Strip Craft's pi/ prefix — Pi SDK uses bare model IDs (e.g. "claude-sonnet-4-6")
  const bareId = modelId.startsWith('pi/') ? modelId.slice(3) : modelId;

  // Custom-endpoint takes precedence when configured
  if (preferCustomEndpoint) {
    const custom = models.getModel('custom-endpoint', bareId);
    if (custom) return custom;
  }

  // If we know the auth provider, do an exact provider+model lookup first.
  // This avoids the getAll() ambiguity where the same model ID exists under
  // multiple providers (e.g., "gpt-5.2" under both "openai" and
  // "azure-openai-responses") and the wrong one matches first.
  if (piAuthProvider) {
    const exact = models.getModel(piAuthProvider, bareId);
    if (exact) {
      // MiniMax CN API rejects model IDs with the 'MiniMax-' prefix (e.g. 500 for
      // 'MiniMax-M2.5-highspeed') but accepts bare names ('M2.5-highspeed').
      if (piAuthProvider === 'minimax-cn' && exact.id.startsWith('MiniMax-')) {
        return { ...exact, id: exact.id.slice('MiniMax-'.length) };
      }
      return exact;
    }
  }

  // Fallback: search all available models.
  // When piAuthProvider is set, only return models from the same provider
  // (or 'custom-endpoint'). Without this guard, a model that exists under
  // a different provider (e.g. "gpt-5.4" under "azure-openai-responses"
  // when authed as "github-copilot") would be returned, and the Pi SDK
  // would fail with "No API key found for <wrong-provider>".
  const allModels = models.getModels();
  const match = allModels.find(m =>
    (m.id === bareId || m.name === bareId) &&
    (!piAuthProvider || (m as any).provider === piAuthProvider || (m as any).provider === 'custom-endpoint'),
  );
  if (match) return match;

  // Try common providers with the model ID
  const providers = ['custom-endpoint', 'anthropic', 'openai', 'google'];
  for (const provider of providers) {
    // Skip providers incompatible with the authenticated provider
    if (piAuthProvider && provider !== piAuthProvider && provider !== 'custom-endpoint') continue;
    const model = models.getModel(provider, bareId);
    if (model) return model;
  }

  return undefined;
}
