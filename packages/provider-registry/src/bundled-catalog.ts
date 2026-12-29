import localData from '../data/local-models.json'
import runtimeData from '../data/local-runtimes.json'
import { bundledModels } from './bundled-models'
import { bundledProviderModels } from './bundled-provider-models'
import { bundledProviders } from './bundled-providers'
import type { RegistryCatalog } from './registry'
import { LocalRuntimeListSchema, LocalModelListSchema } from './schemas/local-model'

export { bundledModelAssets } from './localModelAssets'

// JS bindings use only app-pinned archives. The remote schema reads the separate engineRuntimes list.
export const bundledLocalRuntimes = runtimeData.runtimes
export const bundledLocalModels = LocalModelListSchema.parse(localData)
export const bundledCatalog: RegistryCatalog = {
  localModels: bundledLocalModels,
  localRuntimes: LocalRuntimeListSchema.parse(runtimeData),
  models: bundledModels,
  providers: bundledProviders,
  providerModels: bundledProviderModels
}
