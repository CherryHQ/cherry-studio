import { LOCAL_EMBEDDING_PROVIDER_ID } from '@shared/data/presets/localEmbedding'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import type { Provider } from '@shared/data/types/provider'
import { isCherryAIProvider } from '@shared/utils/provider'

export function isProviderSettingsListVisibleProvider(provider: Provider, hasInstalledLocalModels = true): boolean {
  return (
    !isCherryAIProvider(provider) &&
    provider.id !== LOCAL_EMBEDDING_PROVIDER_ID &&
    (provider.id !== LOCAL_LLM_PROVIDER_ID || hasInstalledLocalModels)
  )
}

export function orderProvidersByStatus(providers: readonly Provider[]): Provider[] {
  return [...providers.filter((provider) => provider.isEnabled), ...providers.filter((provider) => !provider.isEnabled)]
}
