import localData from '../data/local-models.json'
import { bundledModels } from './bundled-models'
import { bundledProviderModels } from './bundled-provider-models'
import { bundledProviders } from './bundled-providers'
import type { RegistryCatalog } from './registry'
import { LocalModelListSchema } from './schemas/local-model'

export { bundledModelAssets } from './localModelAssets'

export const bundledLocalModels = LocalModelListSchema.parse(localData)
export const bundledCatalog: RegistryCatalog = {
  localModels: bundledLocalModels,
  models: bundledModels,
  providers: bundledProviders,
  providerModels: bundledProviderModels
}
