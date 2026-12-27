import { stripBedrockDottedVendorPrefix } from '@cherrystudio/provider-registry'
import { resolveAiSdkProviderId, resolveRuntimeProviderId } from '@main/ai/provider/endpoint'
import { isBedrockClaudeModel, resolveNativeFileSupport } from '@main/ai/runtime/aiSdk'
import type { EndpointType, Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { getLowerBaseModelName, getRawModelId } from '@shared/utils/model'

const BEDROCK_NOVA_DOCUMENT_PATTERN = /^nova-(?:2-)?(?:lite|pro|premier|omni)(?:[-.:]|$)/i

function isBedrockNovaDocumentModel(model: Model): boolean {
  const name = stripBedrockDottedVendorPrefix(getLowerBaseModelName(getRawModelId(model)))
  return BEDROCK_NOVA_DOCUMENT_PATTERN.test(name)
}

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
  return runtimeProviderId === 'bedrock' && (isBedrockClaudeModel(model) || isBedrockNovaDocumentModel(model))
}
