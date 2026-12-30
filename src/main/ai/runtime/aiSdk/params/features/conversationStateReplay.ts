import { definePlugin } from '@cherrystudio/ai-core'
import { hasSignedGeminiWhitespace, omitSignedGeminiWhitespace } from '@main/ai/messages/geminiTextSignature'
import { isGeminiCompatibleChat, resolveReplayContract } from '@main/ai/replay/contracts'
import { createReplayMiddleware } from '@main/ai/replay/middleware'
import { getReplayEndpoint } from '@main/ai/replay/routePolicy'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import type { RequestFeature } from '../feature'
import { geminiCompatibleToolSignatures } from './geminiHistorySignatureReplay'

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
          if (compatibleGemini) context.middlewares.push(geminiCompatibleToolSignatures)
        }
      })
    ]
  }
}
