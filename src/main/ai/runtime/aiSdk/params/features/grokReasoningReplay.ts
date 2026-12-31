import type { LanguageModelMiddleware } from 'ai'

import { createGrokReasoningReplayMiddleware as createPortableGrokReasoningReplayMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { GROK_CLI_PROVIDER_ID } from '@shared/data/presets/grokCli'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { getRawModelId } from '@shared/utils/model'

import type { RequestFeature } from '../feature'

export function createGrokReasoningReplayMiddleware(providerId: string, modelId: string): LanguageModelMiddleware {
  return createPortableGrokReasoningReplayMiddleware({
    providerId,
    modelId,
    isGrokCli: providerId === GROK_CLI_PROVIDER_ID
  })
}

export const grokReasoningReplayFeature: RequestFeature = {
  name: 'grok-reasoning-replay',
  applies: (scope) => scope.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES,
  contributeModelAdapters: (scope) => [
    definePlugin({
      name: 'grok-reasoning-replay',
      enforce: 'pre',
      configureContext: (context) => {
        context.middlewares ??= []
        context.middlewares.push(createGrokReasoningReplayMiddleware(scope.provider.id, getRawModelId(scope.model)))
      }
    })
  ]
}
