import type { KimiFormulaCredentials } from '../providers/moonshotProvider'
import type { RuntimeModel } from '../types/model'
import {
  isAnthropicModel,
  isFixedReasoningModel,
  isFunctionCallingModel,
  isGeminiModel,
  isGenerateImageModel,
  isGrokModel,
  isOpenAIModel,
  isSupportedReasoningEffortModel,
  isSupportedThinkingTokenModel
} from '../types/modelPredicates'
import type { RuntimeProvider } from '../types/provider'
import { isAIGatewayProvider, type WebToolRoutes } from '../types/providerPredicates'
import { SystemProviderIds } from '../types/systemProviderId'
import {
  type AppWebSearchPluginConfig,
  buildProviderBuiltinWebSearchConfig,
  type CherryWebSearchConfig
} from './websearch'

export interface ResolvedCapabilities {
  enableReasoning: boolean
  enableGenerateImage: boolean
  isSupportedToolUse: boolean
  streamOutput: boolean
  webSearchPluginConfig?: AppWebSearchPluginConfig
}

type CapabilitiesModel = Pick<
  RuntimeModel,
  | 'id'
  | 'apiModelId'
  | 'providerId'
  | 'capabilities'
  | 'reasoning'
  | 'endpointTypes'
  | 'inputModalities'
  | 'outputModalities'
>
type CapabilitiesProvider = Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'serverTools'>

export interface ResolvePortableCapabilitiesInput {
  readonly model: CapabilitiesModel
  readonly provider: CapabilitiesProvider
  readonly streamOutput: boolean
  readonly webToolRoutes?: WebToolRoutes
  readonly serving?: KimiFormulaCredentials
  readonly aiSdkProviderId: string
  readonly hasExtension: (providerId: string) => boolean
  readonly getWebSearchConfig: () => CherryWebSearchConfig
}

function mapVertexAIGatewayModelToProviderId(model: Pick<RuntimeModel, 'id' | 'apiModelId'>): string | undefined {
  if (isAnthropicModel(model)) return 'anthropic'
  if (isGeminiModel(model)) return 'google'
  if (isGrokModel(model)) return 'xai'
  if (isOpenAIModel(model)) return 'openai'
  return undefined
}

export function resolvePortableCapabilities({
  model,
  provider,
  streamOutput,
  webToolRoutes,
  serving,
  aiSdkProviderId,
  hasExtension,
  getWebSearchConfig
}: ResolvePortableCapabilitiesInput): ResolvedCapabilities {
  const enableReasoning =
    isSupportedThinkingTokenModel(model) || isSupportedReasoningEffortModel(model) || isFixedReasoningModel(model)

  const enableGenerateImage = isGenerateImageModel(model) && false

  const isSupportedToolUse = isFunctionCallingModel(model)

  let webSearchPluginConfig: AppWebSearchPluginConfig | undefined
  if (webToolRoutes?.webSearch === 'server') {
    const webSearchConfig = getWebSearchConfig()
    if (hasExtension(aiSdkProviderId)) {
      webSearchPluginConfig = buildProviderBuiltinWebSearchConfig(
        aiSdkProviderId,
        webSearchConfig,
        model,
        provider,
        serving
      )
    } else if (isAIGatewayProvider(provider) || provider.id === SystemProviderIds.gateway) {
      const gatewayProviderId = mapVertexAIGatewayModelToProviderId(model)
      if (gatewayProviderId) {
        webSearchPluginConfig = buildProviderBuiltinWebSearchConfig(
          gatewayProviderId,
          webSearchConfig,
          model,
          provider,
          serving
        )
      }
    }
  }

  return {
    enableReasoning,
    enableGenerateImage,
    isSupportedToolUse,
    streamOutput,
    webSearchPluginConfig
  }
}
