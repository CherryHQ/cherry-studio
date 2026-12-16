import { previewModelReasoning } from '@main/ai/utils/reasoningPreview'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { setProviderLogo } from '@main/services/entityLogo'
import type { providerRequestSchemas } from '@shared/ipc/schemas/provider'
import type { IpcHandlersFor } from '@shared/ipc/types'

/**
 * Provider imperative command handlers. Thin adapter: `provider.set_logo`
 * delegates the create→bind→compensate orchestration to `setProviderLogo`.
 */
export const providerHandlers: IpcHandlersFor<typeof providerRequestSchemas> = {
  'provider.preview_reasoning': async ({ providerId, modelId, endpoint, selection, patch, maxTokens }) => {
    try {
      return {
        ok: true,
        ...previewModelReasoning(
          providerService.getByProviderId(providerId),
          modelService.getByKey(providerId, modelId),
          endpoint,
          selection,
          patch,
          maxTokens
        )
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  },
  'provider.set_logo': ({ providerId, image }) => setProviderLogo(providerId, image)
}
