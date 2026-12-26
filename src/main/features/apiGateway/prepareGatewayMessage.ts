import { UnsupportedFunctionalityError } from '@ai-sdk/provider'
import type { MessageCreateParams } from '@anthropic-ai/sdk/resources/messages'

import { application } from '@application'
import { loggerService } from '@logger'
import { hasGeminiSignature } from '@main/ai/messages/geminiTextSignature'
import { resolveMediaCapabilities } from '@main/ai/messages/messageCapabilities'
import {
  resolveAiSdkProviderId,
  resolveEffectiveEndpoint,
  resolveEndpointProviderOptionsKey
} from '@main/ai/provider/endpoint'
import { needsPlainToolReasoning, ToolContinuationRouteError } from '@main/ai/replay/routePolicy'
import type { CallOverrides, InProcessUsageContext } from '@main/ai/types'
import { resolveAnthropicCacheSettings } from '@shared/ai/anthropicCache'
import { isCodexProviderId } from '@shared/data/presets/codex'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { MessageConverterFactory, type StreamAdapterOptions } from './adapters'
import { readClaudeCodeReplay, saveClaudeCodeReplay } from './claudeCodeReplay'
import { type GatewayIncoming, type MessageConfig, readGatewayRequest, resolveGatewayRequest } from './gatewayRequest'
import { googleReasoningCache, openaiThoughtSignatureCacheKey, openRouterReasoningCache } from './reasoningCache'
import { GATEWAY_STREAM_IDLE_TIMEOUT_MS } from './streamLifecycle'
import { appendInternalAgentContinuation } from './utils/agentContinuation'
import { stripAnthropicBillingHeader } from './utils/anthropicBillingHeader'
import { normalizeAnthropicToolHistory } from './utils/anthropicToolHistory'
import {
  compactOutboundMedia,
  declaredUpstreamBodyLimit,
  exceedsHardOutboundPayloadCap,
  outboundMediaBudgetFor,
  pruneOutboundMedia,
  upstreamBodyLimit
} from './utils/imageHistoryBudget'
import { positionInlineSystemMessages } from './utils/inlineSystemMessages'
import { type ResolvedGatewayModelAddress, resolveGatewayModelAddress } from './utils/models'
import { applyAgentPromptCacheKey } from './utils/promptCacheKey'

const logger = loggerService.withContext('GatewayMessage')

export async function prepareGatewayMessage(
  config: MessageConfig,
  incoming: GatewayIncoming = readGatewayRequest(config)
) {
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
      const targetProvider = config.provider ?? resolvedTarget.provider
      const targetEndpoint = resolveEffectiveEndpoint(
        targetProvider,
        resolvedTarget.model,
        incoming.isInternalAnthropicAgentRequest ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES : undefined
      )
      targetRequiresPlainReasoning = needsPlainToolReasoning(
        targetEndpoint.endpointType,
        resolvedTarget.model,
        targetProvider
      )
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
  const thoughtSignatureScope =
    config.agentContext && request.resolvedModel.replayRouteId
      ? {
          replayRouteId: request.resolvedModel.replayRouteId,
          agentSessionId: config.agentContext.agentSessionId,
          agentContextId: config.agentContext.agentContextId,
          cacheSessionId: config.agentContext.cacheSessionId
        }
      : undefined
  const omitSignatures = config.agentContext?.omitGeminiSignaturesFor
  let baseToolOrdinal = 0
  if (inputFormat === 'gemini' || inputFormat === 'openai') {
    // Native Gemini can omit or normalize call IDs. The converter preserves call order.
    for (const message of convertedMessages) {
      for (const part of message.parts) {
        if (part.type !== 'dynamic-tool') continue
        const ordinal = baseToolOrdinal++
        if (omitSignatures?.has(ordinal)) {
          if (!hasGeminiSignature(part.callProviderMetadata)) {
            part.callProviderMetadata = {
              ...part.callProviderMetadata,
              cherry: { ...part.callProviderMetadata?.cherry, omitGeminiThoughtSignature: true }
            }
          }
          // Never restore cached signatures for foreign tool calls.
          continue
        }
        if (
          inputFormat === 'openai' &&
          thoughtSignatureScope &&
          part.toolCallId &&
          !hasGeminiSignature(part.callProviderMetadata)
        ) {
          const cached = googleReasoningCache.get(
            openaiThoughtSignatureCacheKey({
              ...thoughtSignatureScope,
              ordinal,
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input: part.input
            })
          )
          if (typeof cached === 'string' && cached.trim()) {
            part.callProviderMetadata = { ...part.callProviderMetadata, google: { thoughtSignature: cached } }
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
  // Stateless body-limit safety net for external CLI gateway traffic; in-process `pi-durable`
  // (`agentContext`) compacts and offloads upstream in `durableMediaExtension`, only engaging here if a hard cap is still breached.
  const bodyLimit = upstreamBodyLimit(provider)
  const hardBodyLimit = declaredUpstreamBodyLimit(provider)
  const shouldRunGatewayMediaBudget =
    internal &&
    (!config.agentContext ||
      (hardBodyLimit !== undefined && exceedsHardOutboundPayloadCap(positionedMessages, hardBodyLimit)))
  const compacted = shouldRunGatewayMediaBudget
    ? await compactOutboundMedia(positionedMessages, { bodyLimit, hardBodyLimit })
    : undefined
  if (compacted?.reencodedCount) {
    logger.info('Compacted oversized outbound images', {
      ...logContext,
      reencodedCount: compacted.reencodedCount,
      savedBytes: compacted.savedBytes
    })
  }
  const imageBudget = compacted
    ? pruneOutboundMedia(compacted.messages, outboundMediaBudgetFor(bodyLimit, model), { bodyLimit: hardBodyLimit })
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
  const conversationId = isCodexProviderId(provider.id)
    ? (config.agentContext?.cacheSessionId ?? agentSessionId)
    : agentSessionId
  const providerOptions = conversationId
    ? applyAgentPromptCacheKey(provider, model, extractedProviderOptions, conversationId)
    : extractedProviderOptions
  if (config.agentContext && provider.id === LOCAL_LLM_PROVIDER_ID) {
    const refusal = application
      .get('AgentSessionRuntimeService')
      .getInteractionState(config.agentContext.agentSessionId, config.agentContext.agentContextId).localToolRefusal
    providerOptions[LOCAL_LLM_PROVIDER_ID] = {
      ...providerOptions[LOCAL_LLM_PROVIDER_ID],
      agentSessionId: config.agentContext.agentSessionId,
      ...(refusal && { localToolRefusal: refusal })
    }
  }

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
    ...(outputFormat === 'openai' &&
      thoughtSignatureScope &&
      !config.agentContext?.readOnlyFork && {
        onToolThoughtSignature: ({ index, toolCallId, toolName, input, thoughtSignature }) => {
          googleReasoningCache.set(
            openaiThoughtSignatureCacheKey({
              ...thoughtSignatureScope,
              ordinal: baseToolOrdinal + index,
              toolCallId,
              toolName,
              input
            }),
            thoughtSignature
          )
        }
      }),
    ...(converter.toClientToolName ? { toClientToolName: converter.toClientToolName.bind(converter) } : {}),
    ...(converter.resolveClientToolCall
      ? { resolveClientToolCall: converter.resolveClientToolCall.bind(converter) }
      : {})
  }
  return {
    ...request,
    conversationId,
    messages,
    convertedMessages,
    callOverrides,
    adapterOptions,
    internal,
    idleTimeoutMs: config.idleTimeoutMs,
    maxRetries: config.maxRetries,
    allowCallerFallbacks: config.allowCallerFallbacks,
    continuationAppended: messages !== budgetedMessages,
    modelString: request.modelString
  }
}

export function gatewayPromptOptions(
  request: Awaited<ReturnType<typeof prepareGatewayMessage>>,
  usageContext: InProcessUsageContext | undefined,
  idleTimeoutMs = request.idleTimeoutMs ?? GATEWAY_STREAM_IDLE_TIMEOUT_MS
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
    ...(request.allowCallerFallbacks && { allowCallerFallbacks: true }),
    ...(usageContext ? { usageContext } : {}),
    ...(request.agentSessionId ? { conversationId: request.conversationId, tokenUsageSource: 'agent' as const } : {}),
    idleTimeoutMs,
    maxRetries: request.maxRetries ?? (0 as const)
  }
}
