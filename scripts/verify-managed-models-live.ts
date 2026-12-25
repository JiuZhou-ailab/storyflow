// input: Broker-issued catalog and release model capabilities.
// output: Native per-model generation checks for the current catalog plus v1 and v2 compatibility checks.
// pos: Real-call deployment gate shared by the existing managed-auth workflow.
import { MANAGED_MODEL_CATALOG, MANAGED_MODEL_CATALOG_VERSION, isRetiredManagedModel } from '../packages/shared/src/config/managed-model-catalog'
import { verifyManagedModelCatalog } from './verify-managed-model-catalog'
import { PiModelRuntime } from '../packages/pi-agent-server/src/pi-model-runtime'
import type { PiInitMessage } from '../packages/shared/src/agent/backend/pi/protocol'
import type { CustomEndpointApi, ModelDefinition } from '../packages/shared/src/config'

type Fetch = typeof fetch
export async function verifyManagedModelsLive(
  { catalogToken, generationToken, verifyGeneration = true }: { catalogToken: string; generationToken: string; verifyGeneration?: boolean },
  fetchImpl: Fetch = fetch,
  gateway = 'https://storyflow-model.zjding.com',
): Promise<void> {
  const headers = { Authorization: `Bearer ${catalogToken}`, 'x-storyflow-model-catalog-version': MANAGED_MODEL_CATALOG_VERSION }
  const response = await fetchImpl(`${gateway}/v1/models`, { headers, signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`v${MANAGED_MODEL_CATALOG_VERSION} catalog HTTP ${response.status}`)
  const catalog = await response.json() as { data: Array<{ id: string; api: string }> }
  verifyManagedModelCatalog(catalog)
  const retiredModel = catalog.data.find(model => isRetiredManagedModel(model.id))
  if (retiredModel) throw new Error(`Retired model exposed: ${retiredModel.id}`)
  for (const version of [1, 2]) {
    const oldHeaders = new Headers({ Authorization: `Bearer ${catalogToken}` })
    if (version === 2) oldHeaders.set('x-storyflow-model-catalog-version', '2')
    const oldResponse = await fetchImpl(`${gateway}/v1/models`, {
      headers: oldHeaders, signal: AbortSignal.timeout(30_000),
    })
    if (!oldResponse.ok) throw new Error(`v${version} catalog HTTP ${oldResponse.status}`)
    const oldCatalog = await oldResponse.json() as { data: Array<{ id: string }> }
    const expectedModels = MANAGED_MODEL_CATALOG.filter(model => (model.minimumCatalogVersion ?? 1) <= version)
    verifyManagedModelCatalog(oldCatalog, expectedModels)
    const hiddenIds = new Set(MANAGED_MODEL_CATALOG.filter(model => (model.minimumCatalogVersion ?? 1) > version).map(model => model.id))
    const expectedIds = catalog.data.filter(model => !hiddenIds.has(model.id)).map(model => model.id).sort()
    if (JSON.stringify(oldCatalog.data.map(model => model.id).sort()) !== JSON.stringify(expectedIds)) {
      throw new Error(`v${version} desktop catalog changed unexpectedly`)
    }
  }
  for (const model of catalog.data) {
    const api = model.api as CustomEndpointApi
    const raw = catalog.data.find(entry => entry.id === model.id)! as unknown as Record<string, unknown>
    const definition: ModelDefinition = {
      id: model.id, name: String(raw.name), shortName: String(raw.short_name), description: String(raw.description),
      provider: raw.provider as ModelDefinition['provider'], contextWindow: Number(raw.context_window),
      supportsThinking: Boolean(raw.supports_thinking), supportsImages: Boolean(raw.supports_images),
      thinkingLevelMap: raw.thinking_level_map as ModelDefinition['thinkingLevelMap'],
      fallbackCapabilities: raw.fallback_capabilities as ModelDefinition['fallbackCapabilities'],
    }
    const config: PiInitMessage = {
      type: 'init', apiKey: generationToken, model: model.id, cwd: process.cwd(), thinkingLevel: 'low',
      workspaceRootPath: '', sessionId: 'model-canary', sessionPath: '', workingDirectory: process.cwd(), plansFolderPath: '',
      baseUrl: `${gateway}${api === 'google-generative-ai' ? '/v1beta' : api === 'anthropic-messages' ? '' : '/v1'}`,
      customEndpoint: { api }, customModels: [definition], managedConnection: { slug: 'storyflow-managed', autoFallback: false },
    }
    const runtime = new PiModelRuntime(() => config, () => {}, () => {})
    const models = await runtime.getModelsRuntime()
    const native = runtime.resolveModel(models, model.id, 'model-canary')
    if (!native) throw new Error(`Native model registration failed: ${model.id}`)
    if (!verifyGeneration) continue
    const signal = AbortSignal.timeout(90_000)
    for (const attempt of [1, 2]) {
      const result = await models.completeSimple(native, {
        messages: [{ role: 'user', content: 'Reply with OK.', timestamp: Date.now() }],
      }, { reasoning: 'low', maxTokens: 4096, maxRetries: 0, signal })
      if (result.stopReason !== 'error' && result.stopReason !== 'aborted'
        && result.content.some(block => block.type === 'text' && block.text.trim())) break

      // Log only known stop reasons and block counts. Provider bodies may reflect credentials.
      if (attempt === 1 && model.id === 'claude-opus-5-5' && result.stopReason === 'stop') {
        const rawReason = result.rawStopReason ?? ''
        const reason = ['end_turn', 'pause_turn', 'stop_sequence'].includes(rawReason) ? rawReason : 'unknown'
        const thinkingBlocks = result.content.filter(block => block.type === 'thinking').length
        console.warn(`Model canary ${model.id} (${model.api}) stopped without text (${reason}, thinking blocks: ${thinkingBlocks}). Retrying once.`)
        continue
      }
      throw new Error(`Model canary ${model.id} (${model.api}) did not generate text (${result.stopReason})${attempt === 2 ? ' after 2 attempts' : ''}`)
    }
    console.log(`Model canary OK: ${model.id} (${model.api})`)
  }
  console.log(`Verified native ${verifyGeneration ? 'generation' : 'registration'} for ${catalog.data.length} models and compatible v1 and v2 catalogs`)
}
