import type { UniqueModelId } from '@shared/data/types/model'

import type { ModelRouter } from './types'

class ModelRouterRegistry {
  private readonly routers = new Map<UniqueModelId, ModelRouter>()

  register(router: ModelRouter): void {
    this.routers.set(router.modelId, router)
  }

  get(modelId: string): ModelRouter | undefined {
    return this.routers.get(modelId as UniqueModelId)
  }

  /** Finds the router whose own address matcher accepts a gateway model address. */
  getByGatewayAddress(address: string): ModelRouter | undefined {
    for (const router of this.routers.values()) {
      if (router.matchesAddress?.(address)) return router
    }
    return undefined
  }

  clearForTest(): void {
    this.routers.clear()
  }
}

export const modelRouterRegistry = new ModelRouterRegistry()
