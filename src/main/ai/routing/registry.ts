import { createUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import { formatGatewayModelId, stripGeminiGatewayModelSuffix } from '@shared/utils/apiGateway'
import { stripClaudeContextMarker } from '@shared/utils/model'

import type { ModelRouter } from './types'

/** Maps a gateway `providerId:apiModelId` address to the internal unique id it selects. */
export function gatewayAddressToUniqueModelId(address: string): UniqueModelId | undefined {
  const normalized = stripGeminiGatewayModelSuffix(stripClaudeContextMarker(address))
  const sep = normalized.indexOf(':')
  if (sep <= 0 || sep >= normalized.length - 1) return undefined
  const providerId = normalized.slice(0, sep)
  const modelId = normalized.slice(sep + 1)
  if (!providerId || !modelId || modelId.startsWith(':')) return undefined
  try {
    return createUniqueModelId(providerId, modelId)
  } catch {
    return undefined
  }
}

/** The gateway address that selects a routed model. */
export function uniqueModelIdToGatewayAddress(uniqueModelId: UniqueModelId): string {
  const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
  return formatGatewayModelId(providerId, modelId)
}

class ModelRouterRegistry {
  private readonly routers = new Map<UniqueModelId, ModelRouter>()

  register(router: ModelRouter): void {
    this.routers.set(router.modelId, router)
  }

  get(modelId: string): ModelRouter | undefined {
    return this.routers.get(modelId as UniqueModelId)
  }

  /** Finds the router addressed by a gateway `providerId:apiModelId` string. */
  getByGatewayAddress(address: string): ModelRouter | undefined {
    const modelId = gatewayAddressToUniqueModelId(address)
    return modelId ? this.get(modelId) : undefined
  }

  clearForTest(): void {
    this.routers.clear()
  }
}

export const modelRouterRegistry = new ModelRouterRegistry()
