import { resolveGatewayChatRoute } from '@shared/data/presets/gatewayChatRouting'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { getRawModelId, isOpenAIModel } from '@shared/utils/model'

export const OPENAI_RESPONSES_MIN_OUTPUT_TOKENS = 16

type ModelIdentity = Pick<Model, 'id' | 'apiModelId' | 'ownedBy'>

export function isOpenAIBackedModel(model: ModelIdentity): boolean {
  return (
    model.ownedBy?.toLowerCase() === 'openai' ||
    /^openai\//i.test(getRawModelId(model as Model)) ||
    isOpenAIModel(model as Model)
  )
}

export function resolveMinOutputTokens(
  model: ModelIdentity,
  endpointType: EndpointType | undefined
): number | undefined {
  // Gateways can translate OpenAI-backed Messages requests into Responses.
  if (
    endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES ||
    (endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES && isOpenAIBackedModel(model))
  ) {
    return OPENAI_RESPONSES_MIN_OUTPUT_TOKENS
  }
  return undefined
}

export function clampMinOutputTokens(
  value: number,
  model: ModelIdentity,
  endpointType: EndpointType | undefined
): number {
  const min = resolveMinOutputTokens(model, endpointType)
  return min !== undefined && value < min ? min : value
}

export function resolveModelEffectiveEndpointForUi(model: Model, provider?: Provider): EndpointType | undefined {
  return (
    model.endpointTypes?.[0] ??
    (provider ? (resolveGatewayChatRoute(provider, model)?.endpointType ?? provider.defaultChatEndpoint) : undefined)
  )
}
