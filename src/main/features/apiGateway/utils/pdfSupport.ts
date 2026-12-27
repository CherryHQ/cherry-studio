import { resolveAiSdkProviderId, resolveRuntimeProviderId } from '@main/ai/provider/endpoint'
import { isBedrockClaudeModel, resolveNativeFileSupport } from '@main/ai/runtime/aiSdk'
import type { EndpointType, Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

export function supportsGatewayPdfDocuments(
  provider: Provider,
  model: Model,
  endpointType: EndpointType | undefined
): boolean {
  const aiSdkProviderId = resolveAiSdkProviderId(provider, endpointType)
  const runtimeProviderId = resolveRuntimeProviderId(provider, model, endpointType)
  if (
    resolveNativeFileSupport(provider, model, {
      endpointType,
      aiSdkProviderId,
      runtimeProviderId
    }).pdf
  ) {
    return true
  }
  // Gateway document parts omit filename so Bedrock generates safe `document-N` names.
  return runtimeProviderId === 'bedrock' && isBedrockClaudeModel(model)
}
