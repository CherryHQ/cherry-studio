import localData from '../data/local-models.json'
import runtimeData from '../data/local-runtimes.json'
import { bundledModels } from './bundled-models'
import { bundledProviderModels } from './bundled-provider-models'
import { bundledProviders } from './bundled-providers'
import type { RegistryCatalog } from './registry'
import { LocalModelListSchema } from './schemas/local-model'

export { bundledModelAssets } from './localModelAssets'

// Native code stays pinned to the application build, outside RegistryCatalog and the remote loader.
export const bundledLocalRuntimes = runtimeData.runtimes
export const bundledLocalModels = LocalModelListSchema.parse(localData)
export const bundledCatalog: RegistryCatalog = {
  localModels: bundledLocalModels,
  models: bundledModels,
  providers: bundledProviders,
  providerModels: bundledProviderModels
}
