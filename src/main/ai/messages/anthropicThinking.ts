import { hasAnthropicThinkingCredential, omitCompactedAnthropicThinking } from '@cherrystudio/model-runtime/wire'
import { resolveAihubmixEndpointType } from '@shared/data/presets/gatewayChatRouting'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

export { hasAnthropicThinkingCredential, omitCompactedAnthropicThinking }

export function usesAnthropicMessagesSdk(
  providerId: string,
  route?: { endpointType: EndpointType | undefined; sdkConfig: { modelId: string } }
): boolean {
  if (providerId === SystemProviderIds.aihubmix && route) {
    return resolveAihubmixEndpointType(route.sdkConfig.modelId) === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
  }
  return (
    ['anthropic', 'azure-anthropic', 'google-vertex-anthropic'].includes(providerId) ||
    (providerId === SystemProviderIds.cherryin && route?.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  )
}
