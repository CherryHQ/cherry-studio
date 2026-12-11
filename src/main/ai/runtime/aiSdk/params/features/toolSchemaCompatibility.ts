import { definePlugin } from '@cherrystudio/ai-core'
import {
  createToolSchemaCompatibilityMiddleware,
  type ToolSchemaCompatibilityOptions
} from '@cherrystudio/model-runtime/middlewares'
import { loggerService } from '@logger'
import { ENDPOINT_TYPE, isUniqueModelId } from '@shared/data/types/model'
import { isGeminiModel } from '@shared/utils/model'

import type { RequestFeature } from '../feature'
import type { RequestScope } from '../scope'

const logger = loggerService.withContext('toolSchemaCompatibility')

function resolveCompatibilityOptions(scope: RequestScope): ToolSchemaCompatibilityOptions {
  return {
    isGeminiEndpoint:
      scope.endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT &&
      scope.sdkConfig.providerId !== 'google-vertex-maas',
    // Partial scopes exist at runtime and may lack a resolvable model identity.
    isChatGeminiModel: Boolean(
      scope.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
      scope.model &&
      (scope.model.apiModelId || isUniqueModelId(scope.model.id)) &&
      isGeminiModel(scope.model)
    ),
    isCherryInChatEndpoint:
      scope.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS && scope.sdkConfig.providerId === 'cherryin-chat',
    isResponsesEndpoint: scope.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES,
    providerId: scope.sdkConfig.providerId,
    logger
  }
}

const createToolSchemaCompatibilityPlugin = (scope: RequestScope) =>
  definePlugin({
    name: 'tool-schema-compatibility',
    enforce: 'pre',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createToolSchemaCompatibilityMiddleware(resolveCompatibilityOptions(scope)))
    }
  })

/** Drop provider-rejected JSON Schema keywords and unsafe Gemini array tools; opt Responses tools out of default strict mode. */
export const toolSchemaCompatibilityFeature: RequestFeature = {
  name: 'tool-schema-compatibility',
  contributeModelAdapters: (scope) => [createToolSchemaCompatibilityPlugin(scope)]
}
