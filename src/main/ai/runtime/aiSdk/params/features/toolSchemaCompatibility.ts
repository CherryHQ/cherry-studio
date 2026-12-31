import { application } from '@application'
import {
  createToolSchemaCompatibilityMiddleware,
  type ToolSchemaCompatibilityOptions
} from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'
import { t } from '@main/i18n'
import { ENDPOINT_TYPE, isUniqueModelId } from '@shared/data/types/model'
import { isGeminiModel } from '@shared/utils/model'
import { isPlainRecord } from '@shared/utils/type'

import type { RequestFeature } from '../feature'
import type { RequestScope } from '../scope'

const logger = loggerService.withContext('toolSchemaCompatibility')

function skippedToolLabel(scope: RequestScope, name: string): string {
  const cherry = scope.registry.getByName(name)?.tool.metadata?.cherry
  const tool = isPlainRecord(cherry) ? cherry.tool : undefined
  if (!isPlainRecord(tool) || tool.type !== 'mcp' || typeof tool.name !== 'string' || !tool.name.trim()) {
    return name
  }
  return typeof tool.serverName === 'string' && tool.serverName.trim() ? `${tool.serverName} / ${tool.name}` : tool.name
}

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
    stripTopLevelKeywords:
      scope.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS ||
      scope.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES ||
      scope.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    providerId: scope.sdkConfig.providerId,
    logger,
    onDroppedReferenceTools: async (droppedReferenceTools) => {
      try {
        await application.get('NotificationService').publish(
          {
            eventKey: `gemini-schema:${scope.requestContext.requestId}:${droppedReferenceTools.join(',')}`,
            category: 'system',
            kind: 'tool-schema-warning',
            title: t('ai.tool_schema.skipped_title'),
            message: t('ai.tool_schema.skipped_message', {
              tools: droppedReferenceTools.map((name) => skippedToolLabel(scope, name)).join(', ')
            }),
            createdAt: Date.now()
          },
          { source: 'assistant' }
        )
      } catch (error) {
        logger.warn('Failed to publish tool schema warning', { error })
      }
    }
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
