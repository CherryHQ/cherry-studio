import { extensionRegistry } from '@cherrystudio/model-runtime/runtime'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { AppProviderId } from '../types'
import { resolveAiSdkProviderId, resolveEffectiveEndpoint } from './endpoint'
import { extensions } from './extensions'

for (const extension of extensions) {
  if (extensionRegistry.get(extension.config.name) !== extension) {
    if (extensionRegistry.has(extension.config.name)) {
      extensionRegistry.unregister(extension.config.name)
    }
    extensionRegistry.register(extension)
  }
}

export function getAiSdkProviderId(provider: Provider, model: Model): AppProviderId {
  const endpointType = resolveEffectiveEndpoint(provider, model).endpointType ?? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  return resolveAiSdkProviderId(provider, endpointType)
}
