import { ENDPOINT_TYPE, type EndpointType } from '@cherrystudio/provider-registry'

import type { RuntimeModel } from '../types/model'
import type { RuntimeProvider } from '../types/provider'
import { SystemProviderIds } from '../types/systemProviderId'

export type AihubmixChatFamily = 'anthropic' | 'gemini' | 'openai-responses' | 'openai-chat' | 'compat'
export type DmxapiChatFamily = 'openai-compat' | 'openai' | 'anthropic' | 'gemini'

export interface GatewayModelRoute {
  endpointType: EndpointType
  providerOptionsKey: string
}

const isOpenAILLM = (modelId: string): boolean => {
  const id = modelId.toLowerCase()
  return /\bgpt\b|^o[134]/.test(id) && !id.includes('gpt-4o-image')
}

const isOpenAIChatCompletionOnly = (modelId: string): boolean => {
  const id = modelId.toLowerCase()
  return (
    id.includes('gpt-4o-search-preview') ||
    id.includes('gpt-4o-mini-search-preview') ||
    id.includes('o1-mini') ||
    id.includes('o1-preview')
  )
}

export function resolveAihubmixChatFamily(modelId: string): AihubmixChatFamily {
  const id = modelId.toLowerCase()
  if (id.startsWith('claude')) return 'anthropic'
  if (
    (id.startsWith('gemini') || id.startsWith('imagen')) &&
    !id.endsWith('no-think') &&
    !id.endsWith('-search') &&
    !id.includes('embedding')
  ) {
    return 'gemini'
  }
  if (isOpenAILLM(id)) return isOpenAIChatCompletionOnly(id) ? 'openai-chat' : 'openai-responses'
  return 'compat'
}

const AIHUBMIX_ENDPOINT: Record<AihubmixChatFamily, EndpointType> = {
  anthropic: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  gemini: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
  'openai-responses': ENDPOINT_TYPE.OPENAI_RESPONSES,
  'openai-chat': ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  compat: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
}

const AIHUBMIX_OPTIONS_KEY: Record<AihubmixChatFamily, string> = {
  anthropic: 'anthropic',
  gemini: 'google',
  'openai-responses': 'openai',
  'openai-chat': 'openai',
  compat: 'aihubmix'
}

export function resolveAihubmixEndpointType(modelId: string): EndpointType {
  return AIHUBMIX_ENDPOINT[resolveAihubmixChatFamily(modelId)]
}

export function resolveAihubmixChatRoute(modelId: string): GatewayModelRoute {
  const family = resolveAihubmixChatFamily(modelId)
  return { endpointType: AIHUBMIX_ENDPOINT[family], providerOptionsKey: AIHUBMIX_OPTIONS_KEY[family] }
}

const DMXAPI_FAMILIES: Array<{
  family: Exclude<DmxapiChatFamily, 'openai-compat'>
  match: (modelId: string) => boolean
}> = [
  { family: 'anthropic', match: (id) => /claude/i.test(id) },
  { family: 'gemini', match: (id) => /^gemini-/i.test(id) && !/(image|imagen|tts|audio|embedding)/i.test(id) },
  { family: 'openai', match: (id) => /^(gpt-|o\d)/i.test(id) && !/(image|dall-e)/i.test(id) }
]

export function resolveDmxapiChatFamily(modelId: string): DmxapiChatFamily {
  return DMXAPI_FAMILIES.find((entry) => entry.match(modelId))?.family ?? 'openai-compat'
}

const DMXAPI_ENDPOINT: Record<DmxapiChatFamily, EndpointType> = {
  anthropic: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  gemini: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
  openai: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  'openai-compat': ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
}

const DMXAPI_OPTIONS_KEY: Record<DmxapiChatFamily, string> = {
  anthropic: 'anthropic',
  gemini: 'google',
  openai: 'openai',
  'openai-compat': 'dmxapi'
}

export function resolveDmxapiChatRoute(modelId: string): GatewayModelRoute {
  const family = resolveDmxapiChatFamily(modelId)
  return { endpointType: DMXAPI_ENDPOINT[family], providerOptionsKey: DMXAPI_OPTIONS_KEY[family] }
}

export function resolveDmxapiEndpointType(modelId: string): EndpointType {
  return resolveDmxapiChatRoute(modelId).endpointType
}

const GATEWAY_MODEL_ROUTERS: Partial<Record<string, (modelId: string) => GatewayModelRoute>> = {
  [SystemProviderIds.aihubmix]: resolveAihubmixChatRoute,
  [SystemProviderIds.dmxapi]: resolveDmxapiChatRoute
}

function resolveModelRouter(providerId: string | undefined): ((modelId: string) => GatewayModelRoute) | undefined {
  return providerId && Object.hasOwn(GATEWAY_MODEL_ROUTERS, providerId) ? GATEWAY_MODEL_ROUTERS[providerId] : undefined
}

/** Resolve a gateway's per-model wire route using only declared endpoint configs. */
export function resolveGatewayChatRoute(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId'>
): GatewayModelRoute | undefined {
  const router = resolveModelRouter(provider.id) ?? resolveModelRouter(provider.presetProviderId ?? undefined)
  const route = router?.(model.apiModelId ?? model.id)
  return route && provider.endpointConfigs?.[route.endpointType] ? route : undefined
}
