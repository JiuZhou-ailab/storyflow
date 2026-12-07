import { MANAGED_MODEL_CATALOG, getManagedDynamicModel } from '@config/managed-model-catalog'
import { getModelDisplayName } from '@config/models'

export function getManagedModelDisplayName(modelId: string, configuredName?: string): string {
  if (configuredName?.trim()) return configuredName
  return MANAGED_MODEL_CATALOG.find(model => model.id === modelId)?.name
    ?? getManagedDynamicModel(modelId)?.name
    ?? getModelDisplayName(modelId)
}
