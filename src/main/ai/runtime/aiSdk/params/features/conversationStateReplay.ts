import { definePlugin } from '@cherrystudio/ai-core'
import { hasSignedGeminiWhitespace, omitSignedGeminiWhitespace } from '@main/ai/messages/geminiTextSignature'
import { isGeminiCompatibleChat, resolveReplayContract } from '@main/ai/replay/contracts'
import { createReplayMiddleware } from '@main/ai/replay/middleware'
import { getReplayEndpoint } from '@main/ai/replay/routePolicy'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import { isGemini4Model } from '@shared/utils/model'
import { isGeminiProvider, isVertexProvider } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import type { RequestFeature } from '../feature'
import type { RequestScope } from '../scope'
import { createGeminiCompatibleToolSignatures } from './geminiHistorySignatureReplay'

function isOfficialGoogleCompatibleHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl.trim()).hostname.toLowerCase()
    return (
      host === 'generativelanguage.googleapis.com' ||
      host === 'aiplatform.googleapis.com' ||
      host.endsWith('-aiplatform.googleapis.com')
    )
  } catch {
    return false
  }
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.trim().length > 0)
}

function shouldBackfillGeminiCompatibleSentinel(scope: RequestScope, endpoint: EndpointType | undefined): boolean {
  if (!isGemini4Model(scope.model)) return true
  if (scope.sdkConfig.providerId === 'google-vertex-maas') return true
  const settings: object | undefined = scope.sdkConfig.providerSettings
  const endpointUrls =
    settings &&
    'endpointBaseURLs' in settings &&
    settings.endpointBaseURLs &&
    typeof settings.endpointBaseURLs === 'object'
      ? (settings.endpointBaseURLs as Record<string, unknown>)
      : undefined
  const configuredUrl = firstNonEmptyString(
    endpoint ? endpointUrls?.[endpoint] : undefined,
    settings && 'baseURL' in settings ? settings.baseURL : undefined,
    settings && 'url' in settings ? settings.url : undefined
  )
  if (configuredUrl) return isOfficialGoogleCompatibleHost(configuredUrl)
  return Boolean(scope.provider && (isGeminiProvider(scope.provider) || isVertexProvider(scope.provider)))
}

export const conversationStateReplayFeature: RequestFeature = {
  name: 'conversation-state-replay',
  applies: (scope) => {
    const endpoint = getReplayEndpoint(scope.endpointType, scope.sdkConfig)
    return (
      resolveReplayContract(scope) !== undefined ||
      (scope.sdkConfig.providerId !== SystemProviderIds.openrouter && isGeminiCompatibleChat(scope, endpoint)) ||
      (endpoint !== ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT && hasSignedGeminiWhitespace(scope.request.messages))
    )
  },
  contributeModelAdapters: (scope) => {
    const { replayRouteId, sdkConfig } = scope
    const contract = resolveReplayContract(scope)
    const endpoint = contract?.endpoint ?? getReplayEndpoint(scope.endpointType, sdkConfig)
    const nativeGemini = endpoint === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    const compatibleGemini =
      (scope.request.replayProviderState === true || sdkConfig.providerId !== SystemProviderIds.openrouter) &&
      isGeminiCompatibleChat(scope, endpoint)
    return [
      definePlugin({
        name: 'conversation-state-replay',
        enforce: 'pre',
        configureContext: (context) => {
          context.middlewares ??= []
          if (!nativeGemini) {
            context.middlewares.push({
              specificationVersion: 'v3',
              transformParams: async ({ params }) => ({
                ...params,
                prompt: omitSignedGeminiWhitespace(params.prompt)
              })
            })
          }
          if (contract) context.middlewares.push(createReplayMiddleware(replayRouteId, contract))
          if (compatibleGemini) {
            context.middlewares.push(
              createGeminiCompatibleToolSignatures({
                fallbackSentinel: shouldBackfillGeminiCompatibleSentinel(scope, endpoint)
              })
            )
          }
        }
      })
    ]
  }
}
