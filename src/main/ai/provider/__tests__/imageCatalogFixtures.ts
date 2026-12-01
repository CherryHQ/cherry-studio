import type { ImageGenerationMode, ImageGenerationSupport } from '@shared/data/types/model'

import models from '../../../../../packages/provider-registry/data/models.json'
import providerModels from '../../../../../packages/provider-registry/data/provider-models.json'
import type { ImageTransportDescriptor } from '../custom/imageTransport'

/** PR-2 v4 bridge fixture — resolves descriptor from v4 `modes`; PR-3 swaps to Registry v5 `capability.protocol`. */
export function registryImageDescriptor(
  providerId: string,
  apiModelId: string,
  operation: ImageGenerationMode = 'generate',
  hasImages = false
): ImageTransportDescriptor {
  const row = providerModels.overrides.find(
    (entry) => entry.providerId === providerId && (entry.apiModelId ?? entry.modelId) === apiModelId
  )
  const base = models.models.find((model) => model.id === (row?.modelId ?? apiModelId))
  const support = (row?.imageGeneration ?? base?.imageGeneration) as ImageGenerationSupport | undefined
  const modes = support?.modes
  const modeDef = hasImages && modes?.edit ? modes.edit : (modes?.[operation] ?? modes?.generate ?? modes?.edit)
  const vt = modeDef?.vendorTransport
  if (!vt?.endpoint) {
    throw new Error(`Missing v4 registry descriptor: ${providerId}/${apiModelId}/${operation}`)
  }
  return { id: apiModelId, endpoint: vt.endpoint, isSync: vt.isSync }
}
