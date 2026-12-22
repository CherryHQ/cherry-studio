import { UnsupportedFunctionalityError } from '@ai-sdk/provider'
import type { MessageCreateParams } from '@anthropic-ai/sdk/resources/messages'
import { isPlainObject } from 'es-toolkit'

import { loggerService } from '@logger'
import { resolveMediaCapabilities } from '@main/ai/messages/messageCapabilities'
import {
  resolveAiSdkProviderId,
  resolveEffectiveEndpoint,
  resolveEndpointProviderOptionsKey
} from '@main/ai/provider/endpoint'
import { needsPlainToolReasoning, ToolContinuationRouteError } from '@main/ai/replay/routePolicy'
import type { CallOverrides, InProcessUsageContext } from '@main/ai/types'
import { resolveAnthropicCacheSettings } from '@shared/ai/anthropicCache'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'

import { type InputFormat, MessageConverterFactory, type StreamAdapterOptions } from './adapters'
import { readClaudeCodeReplay, saveClaudeCodeReplay } from './claudeCodeReplay'
import { type MessageConfig, readGatewayRequest, resolveGatewayRequest } from './gatewayRequest'
import { googleReasoningCache, openRouterReasoningCache } from './reasoningCache'
import { GATEWAY_STREAM_IDLE_TIMEOUT_MS } from './streamLifecycle'
import { appendInternalAgentContinuation } from './utils/agentContinuation'
import { stripAnthropicBillingHeader } from './utils/anthropicBillingHeader'
import { normalizeAnthropicToolHistory } from './utils/anthropicToolHistory'
import {
  compactOutboundMedia,
  outboundMediaBudgetFor,
  pruneOutboundMedia,
  upstreamBodyLimit
} from './utils/imageHistoryBudget'
import { positionInlineSystemMessages } from './utils/inlineSystemMessages'
import { type ResolvedGatewayModelAddress, resolveGatewayModelAddress } from './utils/models'
import { applyAgentPromptCacheKey } from './utils/promptCacheKey'

const logger = loggerService.withContext('GatewayMessage')

export async function prepareGatewayMessage(config: MessageConfig) {
  const incoming = readGatewayRequest(config)
  const { params, inputFormat, outputFormat, isInternalAnthropicAgentRequest, agentSessionId, asClientError } = incoming
  let effectiveParams = params
  const normalization = isInternalAnthropicAgentRequest
    ? normalizeAnthropicToolHistory((params as MessageCreateParams).messages)
    : undefined

  if (normalization?.status === 'conflict') {
    logger.warn('Rejected conflicting tool history in internal Agent request', {
      modelAddress: incoming.modelString,
      agentSessionId,
      toolUseId: normalization.toolUseId,
      reason: normalization.reason,
      firstLocation: normalization.firstLocation,
      duplicateLocation: normalization.duplicateLocation
    })
    throw asClientError(new Error('Invalid Anthropic tool history: tool_use ids must be unique'))
  }

  if (normalization?.status === 'repaired') {
    effectiveParams = { ...(params as MessageCreateParams), messages: normalization.messages }
  }

  const claudeCodeSession =
    isInternalAnthropicAgentRequest && outputFormat === 'anthropic' && !config.agentContext ? agentSessionId : undefined
  let resolvedTarget: ResolvedGatewayModelAddress | undefined
  let targetRequiresPlainReasoning = true
  if (claudeCodeSession) {
    resolvedTarget = await resolveGatewayModelAddress(incoming.modelString, incoming.isInternalRequest).catch(
      () => undefined
    )
    if (resolvedTarget) {
      const targetEndpoint = resolveEffectiveEndpoint(
        config.provider ?? resolvedTarget.provider,
        resolvedTarget.model,
        incoming.isInternalAnthropicAgentRequest ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES : undefined
      )
      targetRequiresPlainReasoning = needsPlainToolReasoning(targetEndpoint.endpointType, resolvedTarget.model)
    }
  }
  const replay = claudeCodeSession
    ? readClaudeCodeReplay(claudeCodeSession, (effectiveParams as MessageCreateParams).messages, {
        targetRequiresPlainReasoning
      })
    : undefined
  const request = await resolveGatewayRequest(config, incoming, replay?.continuation, resolvedTarget).catch(
    (error: unknown) => {
      if (replay?.continuation) throw asClientError(new ToolContinuationRouteError())
      throw error
    }
  )
  const { provider, model, endpoint, reasoning, modelId, modelAddress, logContext } = request
  const internal = request.isInternalRequest
  if (inputFormat === 'anthropic' && endpoint.endpointType !== ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
    effectiveParams = stripAnthropicBillingHeader(effectiveParams as MessageCreateParams)
  }
  if (normalization?.status === 'repaired') {
    logger.warn('Repaired duplicate tool history in internal Agent request', {
      ...logContext,
      duplicateToolUseCount: normalization.duplicateToolUseCount,
      duplicateToolResultCount: normalization.duplicateToolResultCount
    })
  }
  logger.info('Converting gateway protocol request', {
    ...logContext,
    mode: 'sdk',
    inputFormat,
    target: endpoint.endpointType,
    outputFormat
  })

  // 2. Build converter and extract messages / tools / sampling / provider options.
  const cacheControlTtl =
    isInternalAnthropicAgentRequest &&
    endpoint.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
    resolveEndpointProviderOptionsKey(provider, endpoint) === 'anthropic' &&
    resolveAnthropicCacheSettings(provider).enabled
      ? provider.settings?.cacheControl?.ttl
      : undefined
  const converter = MessageConverterFactory.create(inputFormat, {
    ...(replay ? { getReplayMetadata: replay.getMetadata } : { googleReasoningCache, openRouterReasoningCache }),
    ...(cacheControlTtl ? { cacheControlTtl } : {})
  })

  const adapter = resolveAiSdkProviderId(provider, endpoint.endpointType)
  // These adapters derive instructions from messages and ignore the provider option.
  const instructionsInMessages = adapter === 'open-responses' || adapter === 'xai-responses'
  const responsesInstructions =
    inputFormat === 'openai-responses' &&
    !instructionsInMessages &&
    endpoint.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES &&
    'instructions' in effectiveParams &&
    typeof effectiveParams.instructions === 'string'
      ? effectiveParams.instructions
      : undefined
  const convertedMessages = converter.toUIMessages(
    responsesInstructions !== undefined ? { ...effectiveParams, instructions: undefined } : effectiveParams
  )
  const omitSignatures = config.agentContext?.omitGeminiSignaturesFor
  if (inputFormat === 'gemini' && omitSignatures?.size) {
    // Native Gemini can omit or normalize call IDs. The converter preserves call order.
    let ordinal = 0
    for (const message of convertedMessages) {
      for (const part of message.parts) {
        if (
          part.type === 'dynamic-tool' &&
          omitSignatures.has(ordinal++) &&
          !part.callProviderMetadata?.google?.thoughtSignature
        ) {
          part.callProviderMetadata = {
            ...part.callProviderMetadata,
            cherry: { ...part.callProviderMetadata?.cherry, omitGeminiThoughtSignature: true }
          }
        }
      }
    }
  }
  const positionedMessages = positionInlineSystemMessages(
    convertedMessages,
    endpoint.endpointType,
    config.requestHeaders,
    claudeCodeSession !== undefined,
    adapter
  )
  // Stateless body-limit safety net for internal CLI/agent gateway traffic; native pi-durable
  // compaction & offloading runs upstream in `durableMediaExtension`. Runs before the synthetic
  // continuation so the real latest user message keeps its images.
  const bodyLimit = upstreamBodyLimit(provider)
  const compacted = internal ? await compactOutboundMedia(positionedMessages, { bodyLimit }) : undefined
  if (compacted?.reencodedCount) {
    logger.info('Compacted oversized outbound images', {
      ...logContext,
      reencodedCount: compacted.reencodedCount,
      savedBytes: compacted.savedBytes
    })
  }
  const imageBudget = compacted
    ? pruneOutboundMedia(compacted.messages, outboundMediaBudgetFor(bodyLimit, model))
    : undefined
  if (imageBudget?.omittedCount) {
    logger.info('Omitted historical outbound media over request budget', {
      ...logContext,
      omittedCount: imageBudget.omittedCount,
      omittedBytes: imageBudget.omittedBytes
    })
  }
  const budgetedMessages = imageBudget?.messages ?? positionedMessages
  const messages = isInternalAnthropicAgentRequest
    ? appendInternalAgentContinuation(budgetedMessages)
    : budgetedMessages
  const tools = converter.toAiSdkTools?.(effectiveParams, endpoint.endpointType)
  const streamOptions = converter.extractStreamOptions(effectiveParams)
  if (endpoint.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES && streamOptions.stopSequences?.length) {
    throw new UnsupportedFunctionalityError({ functionality: 'Stop sequences on a Responses upstream' })
  }
  if (
    streamOptions.output?.name === 'json' &&
    resolveAiSdkProviderId(provider, endpoint.endpointType) === 'open-responses'
  ) {
    throw new UnsupportedFunctionalityError({
      functionality: 'JSON object mode on a generic Responses upstream; supply a JSON schema'
    })
  }
  if (
    inputFormat === 'openai' &&
    !resolveMediaCapabilities(model).audio &&
    convertedMessages.some(({ parts }) =>
      parts.some((part) => part.type === 'file' && part.mediaType.startsWith('audio/'))
    )
  ) {
    throw new UnsupportedFunctionalityError({ functionality: 'Audio input for the selected model' })
  }
  if (streamOptions.maxOutputTokens !== undefined && model.maxOutputTokens !== undefined) {
    streamOptions.maxOutputTokens = Math.min(streamOptions.maxOutputTokens, model.maxOutputTokens)
  }

  // Provider options (reasoning/thinking) use the same enabled provider resolved above.
  const extractedProviderOptions =
    converter.extractProviderOptions(
      provider,
      model,
      effectiveParams,
      streamOptions.maxOutputTokens,
      reasoning.success
    ) ?? {}
  if (responsesInstructions !== undefined) {
    const key = resolveEndpointProviderOptionsKey(provider, endpoint)
    extractedProviderOptions[key] = { ...extractedProviderOptions[key], instructions: responsesInstructions }
  }
  const strictJsonSchema = resolveGatewayStrictJsonSchema(inputFormat, effectiveParams, endpoint.endpointType)
  if (strictJsonSchema !== undefined) {
    const key = resolveEndpointProviderOptionsKey(provider, endpoint)
    extractedProviderOptions[key] = { ...extractedProviderOptions[key], strictJsonSchema }
  }
  const providerOptions = agentSessionId
    ? applyAgentPromptCacheKey(provider, model, extractedProviderOptions, agentSessionId)
    : extractedProviderOptions

  // 3. Assemble first-class per-request overrides (sampling / tools / provider options).
  const callOverrides: CallOverrides = {
    ...streamOptions,
    ...(tools ? { tools } : {}),
    ...(Object.keys(providerOptions).length > 0 ? { providerOptions } : {})
  }

  const adapterOptions: StreamAdapterOptions = {
    model: `${provider.id}:${modelId}`,
    includeUsage:
      inputFormat === 'openai' &&
      'stream_options' in params &&
      !!params.stream_options &&
      typeof params.stream_options === 'object' &&
      'include_usage' in params.stream_options &&
      params.stream_options.include_usage === true,
    ...(claudeCodeSession && {
      captureReplay: (blocks) => saveClaudeCodeReplay(claudeCodeSession, modelAddress, endpoint.endpointType, blocks)
    }),
    ...(converter.toClientToolName ? { toClientToolName: converter.toClientToolName.bind(converter) } : {}),
    ...(converter.resolveClientToolCall
      ? { resolveClientToolCall: converter.resolveClientToolCall.bind(converter) }
      : {})
  }
  return {
    ...request,
    messages,
    convertedMessages,
    callOverrides,
    adapterOptions,
    internal,
    continuationAppended: messages !== budgetedMessages,
    modelString: request.modelString
  }
}

export function gatewayPromptOptions(
  request: Awaited<ReturnType<typeof prepareGatewayMessage>>,
  usageContext: InProcessUsageContext | undefined,
  idleTimeoutMs = GATEWAY_STREAM_IDLE_TIMEOUT_MS
) {
  return {
    ...request.turnOptions,
    uniqueModelId: request.uniqueModelId,
    resolvedModel: request.resolvedModel,
    messages: request.messages,
    callOverrides: request.callOverrides,
    contextOwner: 'caller' as const,
    ...(request.adapterOptions.captureReplay && { replayProviderState: true }),
    ...(request.internal && request.agentSessionId && { repairRejectedRequest: true }),
    ...(usageContext ? { usageContext } : {}),
    ...(request.agentSessionId ? { conversationId: request.agentSessionId, tokenUsageSource: 'agent' as const } : {}),
    idleTimeoutMs,
    maxRetries: 0 as const
  }
}

const unsupportedStrictSchemaKeywords = [
  'oneOf',
  'not',
  'if',
  'then',
  'else',
  'patternProperties',
  'unevaluatedProperties',
  'dependencies',
  'dependentRequired',
  'dependentSchemas'
]

export function isOpenAiStrictCompatibleSchema(schema: unknown): boolean {
  if (
    !isPlainObject(schema) ||
    schema.type !== 'object' ||
    '$ref' in schema ||
    'anyOf' in schema ||
    'allOf' in schema
  ) {
    return false
  }

  const visiting = new WeakSet<object>()
  function compatible(node: unknown): boolean {
    if (!isPlainObject(node) || visiting.has(node) || unsupportedStrictSchemaKeywords.some((key) => key in node))
      return false
    const { type, properties, required } = node
    if (type == null && !['$ref', 'anyOf', 'allOf', 'enum', 'const'].some((key) => key in node)) return false
    if (type === 'object' || (Array.isArray(type) && type.includes('object')) || isPlainObject(properties)) {
      if (node.additionalProperties !== false) return false
      const requiredKeys = new Set(Array.isArray(required) ? required : [])
      if (properties && !Object.keys(properties).every((key) => requiredKeys.has(key))) return false
    }

    visiting.add(node)
    for (const key of ['properties', '$defs', 'definitions']) {
      const map = node[key]
      if (map !== undefined && (!isPlainObject(map) || !Object.values(map).every(compatible))) return false
    }
    for (const key of ['items', 'prefixItems', 'anyOf', 'allOf']) {
      const child = node[key]
      if (child === undefined) continue
      if (key === 'items' && !Array.isArray(child)) {
        if (!compatible(child)) return false
      } else if (!Array.isArray(child) || !child.every(compatible)) return false
    }
    visiting.delete(node)
    return true
  }

  return compatible(schema)
}

export function resolveGatewayStrictJsonSchema(
  inputFormat: InputFormat,
  params: unknown,
  targetEndpointType: EndpointType | undefined
): boolean | undefined {
  if (
    targetEndpointType !== ENDPOINT_TYPE.OPENAI_RESPONSES &&
    targetEndpointType !== ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  ) {
    return undefined
  }
  if (!isPlainObject(params)) return undefined

  let schema: unknown
  if (inputFormat === 'gemini') {
    schema = params.generationConfig?.responseJsonSchema ?? params.generationConfig?.responseSchema
  } else if (inputFormat === 'anthropic') {
    const format = params.output_config?.format
    if (format?.type === 'json_schema') schema = format.schema
  } else {
    const format = inputFormat === 'openai' ? params.response_format : params.text?.format
    if (format?.type !== 'json_schema') return undefined
    const config = inputFormat === 'openai' ? format.json_schema : format
    if (typeof config?.strict === 'boolean') return config.strict
    schema = config?.schema
  }

  // Preserve the SDK default only when the caller's schema needs no changes for strict decoding.
  return schema === undefined || isOpenAiStrictCompatibleSchema(schema) ? undefined : false
}
