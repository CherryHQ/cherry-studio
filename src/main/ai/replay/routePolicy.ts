import {
  decideContinuationRoute,
  getPendingReplayRoute,
  isReplayUserMessage,
  sha256Hex,
  ToolContinuationRouteError
} from '@cherrystudio/model-runtime/wire'
import { resolveAihubmixChatRoute, resolveDmxapiChatRoute } from '@shared/data/presets/gatewayChatRouting'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import { isDeepSeekModel } from '@shared/utils/model'

import type { SdkConfig } from '../provider/sdkConfig'

export { decideContinuationRoute, getPendingReplayRoute, isReplayUserMessage, ToolContinuationRouteError }

export function getReplayEndpoint(
  endpoint: EndpointType | undefined,
  config: Pick<SdkConfig, 'providerId' | 'modelId'>
) {
  if (config.providerId === 'aihubmix') return resolveAihubmixChatRoute(config.modelId).endpointType
  if (config.providerId === 'dmxapi') return resolveDmxapiChatRoute(config.modelId).endpointType
  if (config.providerId === 'google-vertex-maas') return ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  return endpoint
}

export function needsPlainToolReasoning(endpoint: EndpointType | undefined, model: Model) {
  return (
    (endpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS || endpoint === ENDPOINT_TYPE.OPENAI_RESPONSES) &&
    isDeepSeekModel(model)
  )
}

export function getReplayRouteId(
  connectionId: string,
  endpoint: EndpointType | undefined,
  config: Pick<SdkConfig, 'providerId' | 'modelId' | 'providerSettings'>
): string {
  const endpointType = getReplayEndpoint(endpoint, config)
  const settings = config.providerSettings
  const geminiUrl =
    endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT && 'geminiBaseURL' in settings
      ? settings.geminiBaseURL
      : undefined
  const anthropicUrl =
    endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES && 'anthropicBaseURL' in settings
      ? settings.anthropicBaseURL
      : undefined
  const endpointUrl =
    endpointType && 'endpointBaseURLs' in settings ? settings.endpointBaseURLs?.[endpointType] : undefined
  const configuredUrl =
    geminiUrl ||
    anthropicUrl ||
    endpointUrl ||
    ('baseURL' in settings ? settings.baseURL : undefined) ||
    ('url' in settings ? settings.url : undefined)
  const url = typeof configuredUrl === 'string' ? URL.parse(configuredUrl) : null
  const route = [
    connectionId,
    endpointType,
    config.providerId,
    config.modelId,
    url?.origin,
    url?.pathname.replace(/\/+$/, ''),
    url?.searchParams.get('api-version') ?? ('apiVersion' in settings ? settings.apiVersion : undefined),
    'project' in settings ? settings.project : undefined,
    'location' in settings ? settings.location : undefined
  ]
  return sha256Hex(JSON.stringify(route))
}
