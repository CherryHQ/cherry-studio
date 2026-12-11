import { randomUUID } from 'node:crypto'

import type { AssistantMessage, Usage } from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'

import { application } from '@application'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { loggerService } from '@logger'
import { getPiTraceContext } from '@main/ai/observability'
import type { RecoverableModelTransportFailure } from '@main/ai/runtime/aiSdk'
import type { CallOverrides } from '@main/ai/types'
import { resolveGatewayModelAddress } from '@main/features/apiGateway/utils/models'
import { isPiCompatibleModel } from '@shared/ai/piModelCompatibility'
import { ENDPOINT_TYPE, type EndpointType, MODALITY, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { RetryPartData } from '@shared/data/types/uiParts'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { getRawModelId } from '@shared/utils/model'

import {
  resolveAiSdkProviderId,
  resolveEffectiveEndpoint,
  resolveEndpointProviderOptionsKey
} from '../../provider/endpoint'
import { resolveReplayRouteId } from '../../provider/sdkConfig'
import { needsPlainToolReasoning, ToolContinuationRouteError } from '../../replay/routePolicy'
import { resolveAgentContextWindow } from '../agentContextWindow'
import type { AgentRuntimeConnectInput } from '../types'
import { piContextToAiSdkRequest, pipeAiSdkFullStreamToPi } from './piAiSdkBridge'
import { loadPiAi, loadPiSdk } from './piSdk'
import { getPendingPiReplay } from './replayHistory'

const INTERNAL_MODEL_API_KEY = 'cherry-internal'

function resolvePiModelApi(endpointType: EndpointType | undefined, adapterFamily: string | undefined): string {
  // Cloud adapters retain the Cherry endpoint type on binding.model.api rather than generic Pi wire aliases.
  if (
    adapterFamily === 'azure' ||
    adapterFamily === 'azure-responses' ||
    adapterFamily === 'bedrock' ||
    adapterFamily === 'google-vertex' ||
    adapterFamily === 'google-vertex-anthropic'
  ) {
    return endpointType ?? 'openai-completions'
  }

  switch (endpointType) {
    case ENDPOINT_TYPE.ANTHROPIC_MESSAGES:
      return 'anthropic-messages'
    case ENDPOINT_TYPE.OPENAI_RESPONSES:
      return 'openai-responses'
    case ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS:
      return 'openai-completions'
    case ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT:
      return 'google-generative-ai'
    default:
      return endpointType ?? 'openai-completions'
  }
}

/** Direct Pi <-> AI SDK model binding backed by `AiService.streamSingleStep`. */
export async function createPiGatewayModelBinding(
  input: Pick<
    AgentRuntimeConnectInput,
    | 'sessionId'
    | 'reasoningEffort'
    | 'serviceTier'
    | 'fastMode'
    | 'temperature'
    | 'topP'
    | 'maxOutputTokens'
    | 'reasoningSummary'
  >,
  provider: Provider,
  model: Model,
  onUsage?: (usage: Usage, nativeSessionId: string | undefined, responseId?: string) => void,
  sharedModels?: ModelRuntime,
  onRetry?: (event: RetryPartData, nativeSessionId: string) => void,
  bindingOptions?: {
    nativeProviders?: readonly [string, ...string[]]
    transportFailures?: WeakMap<AssistantMessage, RecoverableModelTransportFailure>
    recordUsage?: boolean
  }
): Promise<{
  modelRuntime: ModelRuntime
  model: NonNullable<ReturnType<ModelRuntime['getModel']>>
  onRetry?: typeof onRetry
}> {
  if (!isPiCompatibleModel(provider, model)) {
    throw new Error(`Provider "${provider.id}" cannot be routed through the internal gateway for pi agents`)
  }
  const preferredEndpoint =
    model.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) &&
    model.endpointTypes.includes(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
      ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      : undefined
  const { endpointType } = resolveEffectiveEndpoint(provider, model, preferredEndpoint)
  const adapterFamily = endpointType ? provider.endpointConfigs?.[endpointType]?.adapterFamily : undefined
  const api = resolvePiModelApi(endpointType, adapterFamily)
  const gateway = application.get('ApiGatewayService')
  const { nativeProviders, transportFailures, recordUsage } = bindingOptions ?? {}
  const modelId = formatGatewayModelId(provider.id, getRawModelId(model))
  const modalities: ('text' | 'image')[] = ['text']
  if (
    model.capabilities.includes(MODEL_CAPABILITY.IMAGE_RECOGNITION) ||
    model.inputModalities?.includes(MODALITY.IMAGE)
  ) {
    modalities.push('image')
  }
  const [piAi, { ModelRuntime }] = await Promise.all([loadPiAi(), loadPiSdk()])
  const { InMemoryCredentialStore, createAssistantMessageEventStream } = piAi
  const modelRuntime =
    sharedModels ??
    (await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false
    }))
  // Native provider re-registration replaces its models and stream handler.
  const providerName =
    nativeProviders?.[0] ?? (sharedModels ? `cherry-gateway/${input.sessionId}/${randomUUID()}` : provider.id)
  const registration: Parameters<ModelRuntime['registerProvider']>[1] = {
    name: provider.name,
    api,
    baseUrl: 'http://cherry-runtime.invalid',
    apiKey: INTERNAL_MODEL_API_KEY,
    models: [
      {
        id: modelId,
        name: model.name,
        reasoning: model.capabilities.includes(MODEL_CAPABILITY.REASONING) || model.reasoning !== undefined,
        input: modalities,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: resolveAgentContextWindow(model),
        // Durable treats zero as an unknown ceiling when budgeting summaries.
        maxTokens: model.maxOutputTokens ?? 0
      }
    ],
    streamSimple: (boundModel, context, options) => {
      const output = createAssistantMessageEventStream()
      void (async () => {
        let transportFailure: RecoverableModelTransportFailure | undefined
        try {
          options?.signal?.throwIfAborted()
          const target = await resolveGatewayModelAddress(boundModel.id, true)
            .then((current) => ({
              current,
              endpoint: resolveEffectiveEndpoint(current.provider, current.model, preferredEndpoint)
            }))
            .catch(() => undefined)
          const targetRequiresPlainReasoning = target
            ? needsPlainToolReasoning(target.endpoint.endpointType, target.current.model)
            : true
          const pending = getPendingPiReplay(context, { targetRequiresPlainReasoning })
          if (pending && pending.model !== boundModel.id) {
            const origin = await resolveGatewayModelAddress(pending.model, true).catch(() => {
              throw new ToolContinuationRouteError()
            })
            const binding = await createPiGatewayModelBinding(
              input,
              origin.provider,
              origin.model,
              undefined,
              modelRuntime,
              onRetry,
              transportFailures || recordUsage !== undefined
                ? {
                    ...(transportFailures && { transportFailures }),
                    ...(recordUsage !== undefined && { recordUsage })
                  }
                : undefined
            )
            const stream = binding.modelRuntime.streamSimple(binding.model, context, options)
            for await (const event of stream) output.push(event)
            output.end(await stream.result())
            return
          }

          const current = target?.current ?? (await resolveGatewayModelAddress(boundModel.id, true))
          const endpoint =
            target?.endpoint ?? resolveEffectiveEndpoint(current.provider, current.model, preferredEndpoint)
          const routeId = await resolveReplayRouteId(current.provider, current.model, endpoint)
          if (pending && pending.cherryReplayRouteId !== routeId) throw new ToolContinuationRouteError()
          options?.signal?.throwIfAborted()

          const pinnedModel =
            endpoint.endpointType && endpoint.endpointType !== current.model.endpointTypes?.[0]
              ? { ...current.model, endpointTypes: [endpoint.endpointType] }
              : current.model

          const adapter = resolveAiSdkProviderId(current.provider, endpoint.endpointType)
          const providerOptionsKey = resolveEndpointProviderOptionsKey(current.provider, endpoint)
          const { agentSessionId, usageContext } = gateway.resolveInProcessAgentUsage({
            sessionId: input.sessionId,
            headers: options?.headers,
            traceContext: getPiTraceContext(options?.telemetry)
          })
          const effectiveUsageContext =
            recordUsage === false
              ? {
                  ...(usageContext ?? { agentSessionId, source: null }),
                  recordInvocation: () => {}
                }
              : usageContext

          let maxOutputTokens =
            options?.maxTokens ??
            input.maxOutputTokens ??
            (endpoint.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES && current.model.maxOutputTokens === undefined
              ? 8_192
              : undefined)
          if (maxOutputTokens !== undefined && current.model.maxOutputTokens !== undefined) {
            maxOutputTokens = Math.min(maxOutputTokens, current.model.maxOutputTokens)
          }

          const temperature = options?.temperature ?? input.temperature
          let reasoningSummaryProviderOptions: CallOverrides['providerOptions']
          if (
            input.reasoningSummary !== undefined &&
            input.reasoningEffort !== 'none' &&
            endpoint.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES
          ) {
            const profile = providerRegistryService.resolveReasoningProfile(
              current.provider,
              pinnedModel,
              endpoint.endpointType
            )
            const supportsSummary = (['default', 'auto', 'effort'] as const).some((key) =>
              profile.wire[key]?.operations.some((operation) => operation.target === 'reasoningSummary')
            )
            if (supportsSummary) {
              reasoningSummaryProviderOptions = {
                [providerOptionsKey]: { reasoningSummary: input.reasoningSummary }
              }
            }
          }

          const { system, messages, tools } = piContextToAiSdkRequest(piAi, context, {
            model: boundModel,
            routeId,
            endpointType: endpoint.endpointType,
            adapter,
            providerOptionsKey
          })
          const callOverrides: CallOverrides = {
            ...(maxOutputTokens !== undefined && { maxOutputTokens }),
            ...(temperature !== undefined && { temperature }),
            ...(input.topP !== undefined && { topP: input.topP }),
            ...(options?.toolChoice !== undefined && { toolChoice: options.toolChoice }),
            ...(reasoningSummaryProviderOptions && { providerOptions: reasoningSummaryProviderOptions })
          }

          const {
            fullStream,
            providerOptionsKey: resolvedProviderOptionsKey,
            replayRouteId,
            requiresPlainToolReasoning
          } = await application.get('AiService').streamSingleStep({
            conversation: { id: agentSessionId, topicId: agentSessionId },
            uniqueModelId: current.uniqueModelId,
            resolvedModel: { provider: current.provider, model: pinnedModel, replayRouteId: routeId },
            ...(system !== undefined && { system }),
            messages,
            ...(tools && { tools }),
            ...(Object.keys(callOverrides).length > 0 && { callOverrides }),
            ...(input.reasoningEffort !== undefined && { reasoningEffort: input.reasoningEffort }),
            ...(input.serviceTier !== undefined && { serviceTier: input.serviceTier }),
            ...(input.fastMode !== undefined && { fastMode: input.fastMode }),
            agentSessionId,
            ...(effectiveUsageContext && { usageContext: effectiveUsageContext }),
            tokenUsageSource: 'agent',
            maxRetries: 3,
            ...(options?.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
            ...(options?.signal && { signal: options.signal }),
            onRetryEvent: (event) => {
              if (options?.sessionId && !options.readOnlyFork) onRetry?.(event, options.sessionId)
            },
            ...(transportFailures &&
              !options?.readOnlyFork && {
                onModelTransportFailure: (failure) => {
                  transportFailure = failure
                }
              })
          })

          await pipeAiSdkFullStreamToPi(piAi, fullStream, output, {
            model: boundModel,
            routeId: replayRouteId,
            requiresPlainToolReasoning,
            providerOptionsKey: resolvedProviderOptionsKey,
            signal: options?.signal,
            ...(transportFailures &&
              !options?.readOnlyFork && {
                onTransportFailure: (failure) => {
                  transportFailure ??= failure
                },
                onErrorBeforeEnd: (errorMessage) => {
                  if (transportFailure && !options?.signal?.aborted) {
                    transportFailures.set(errorMessage, transportFailure)
                  }
                }
              })
          })
        } catch (cause) {
          const reason = options?.signal?.aborted ? 'aborted' : 'error'
          const error: AssistantMessage = {
            role: 'assistant',
            content: [],
            api: boundModel.api,
            provider: boundModel.provider,
            model: boundModel.id,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
            },
            timestamp: Date.now(),
            stopReason: reason,
            errorMessage: cause instanceof Error ? cause.message : String(cause)
          }
          if (transportFailure && reason === 'error') transportFailures?.set(error, transportFailure)
          output.push({ type: 'error', reason, error })
          output.end(error)
        }
      })()
      void output
        .result()
        .then((message) => {
          if (!options?.readOnlyFork) onUsage?.(message.usage, options?.sessionId, message.responseId)
        })
        .catch((error) => {
          loggerService.withContext('PiGatewayModelBinding').error('Failed to observe native model response', { error })
        })
      return output
    }
  }
  for (const name of new Set(nativeProviders ?? [providerName])) {
    modelRuntime.registerProvider(name, registration)
    await modelRuntime.setRuntimeApiKey(name, INTERNAL_MODEL_API_KEY)
  }
  const registered = modelRuntime.getModel(providerName, modelId)
  if (!registered) throw new Error(`Pi gateway model ${modelId} was not registered`)
  return { modelRuntime, model: registered, ...(onRetry && { onRetry }) }
}
