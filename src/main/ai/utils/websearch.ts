import type { WebSearchToolConfigMap } from '@cherrystudio/model-runtime/runtime'
import {
  buildProviderBuiltinWebSearchConfig as buildPortableProviderBuiltinWebSearchConfig,
  type CherryWebSearchConfig,
  getWebSearchParams
} from '@cherrystudio/model-runtime/runtime'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { KimiFormulaCredentials } from '../provider/custom/moonshotProvider'
import type { AppProviderId } from '../types'

export type AppWebSearchPluginConfig = WebSearchToolConfigMap & { moonshot?: KimiFormulaCredentials }

export { type CherryWebSearchConfig, getWebSearchParams }

export function buildProviderBuiltinWebSearchConfig(
  providerId: AppProviderId,
  webSearchConfig: CherryWebSearchConfig,
  model?: Model,
  provider?: Provider,
  serving?: KimiFormulaCredentials
): AppWebSearchPluginConfig | undefined {
  return buildPortableProviderBuiltinWebSearchConfig(providerId, webSearchConfig, model, provider, serving) as
    | AppWebSearchPluginConfig
    | undefined
}
