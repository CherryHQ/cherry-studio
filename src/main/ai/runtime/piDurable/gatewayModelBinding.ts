import { randomUUID } from 'node:crypto'

import type { AssistantMessage, Usage } from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'

import { application } from '@application'
import { loggerService } from '@logger'
import { getPiTraceContext } from '@main/ai/observability'
import type { RecoverableModelTransportFailure } from '@main/ai/runtime/aiSdk'
import { resolveGatewayModelAddress } from '@main/features/apiGateway/utils/models'
import { isPiCompatibleModel, mapEndpointToPiApi } from '@shared/ai/piModelCompatibility'
import { ENDPOINT_TYPE, MODALITY, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { RetryPartData } from '@shared/data/types/uiParts'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { createLocalError } from '@shared/utils/localError'
import { getRawModelId, isAnthropicModel, isDeepSeekModel } from '@shared/utils/model'
import { isExternalCliProvider, matchesPreset, resolveEndpointDialect } from '@shared/utils/provider'

import { resolveEffectiveEndpoint } from '../../provider/endpoint'
import { resolveReplayRouteId } from '../../provider/sdkConfig'
import { needsPlainToolReasoning, ToolContinuationRouteError } from '../../replay/routePolicy'
import { privateModelRequestError } from '../../utils/privateModelRequestError'
import { resolveAgentContextWindow } from '../agentContextWindow'
import type { AgentRuntimeConnectInput } from '../types'
import { loadPiAi, loadPiApiStreamSimple, loadPiSdk } from './piSdk'
import {
  getForeignPiToolOrdinals,
  getPendingPiReplay,
  preparePiReplay,
  type ReplayAssistantMessage
} from './replayHistory'

const OBJECT_TRANSPORT_API_KEY = 'cherry-object-transport'

/**
 * Size that `read` fits file images to before they enter the transcript. Every later turn replays them, so
 * pi's 4.5 MiB default fills a 32 MiB gateway body in about seven reads. Tightened to 1 MiB raw (~1.33 MiB
 * base64; expressed in `pi-durable`'s `base64Length` units) so native transcript storage stays bounded while
 * preserving 2000px geometry. Only `read` applies it: MCP and computer-use screenshots keep their geometry,
 * because their click coordinates are in captured pixels.
 */
const PI_TOOL_IMAGE_MAX_RAW_BYTES = 1024 * 1024
export const PI_TOOL_IMAGE_RESIZE = {
  maxWidth: 2000,
  maxHeight: 2000,
  maxBytes: Math.ceil(PI_TOOL_IMAGE_MAX_RAW_BYTES / 3) * 4
} as const

/** Native Pi protocols target Cherry's internal gateway; Cherry retains provider credentials and billing. */
export async function createPiGatewayModelBinding(
  input: Pick<AgentRuntimeConnectInput, 'sessionId' | 'reasoningEffort' | 'serviceTier' | 'fastMode'>,
  provider: Provider,
  model: Model,
  onUsage?: (usage: Usage, nativeSessionId: string | undefined, responseId?: string) => void,
  sharedModels?: ModelRuntime,
  onRetry?: (event: RetryPartData, nativeSessionId: string) => void,
  bindingOptions?: {
    privateDiagnostics?: true
    requiresPrivateDiagnostics?: () => boolean
    nativeProviders?: readonly [string, ...string[]]
    transportFailures?: WeakMap<AssistantMessage, RecoverableModelTransportFailure>
  }
): Promise<{
  modelRuntime: ModelRuntime
  model: NonNullable<ReturnType<ModelRuntime['getModel']>>
  onRetry?: typeof onRetry
}> {
  if (!isPiCompatibleModel(provider, model)) {
    const target =
      isExternalCliProvider(provider) || provider.id.includes(':')
        ? `Provider "${provider.id}"`
        : `Model "${getRawModelId(model)}" on provider "${provider.id}"`
    throw createLocalError(`${target} cannot be routed through the internal gateway for pi agents`)
  }
  const preferredEndpoint =
    model.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) &&
    model.endpointTypes.includes(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
      ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      : undefined
  const { endpointType } = resolveEffectiveEndpoint(provider, model, preferredEndpoint)
  const adapterFamily = endpointType ? provider.endpointConfigs?.[endpointType]?.adapterFamily : undefined
  const api = mapEndpointToPiApi(endpointType, adapterFamily) ?? 'openai-completions'
  const gateway = application.get('ApiGatewayService')
  const { nativeProviders, transportFailures, requiresPrivateDiagnostics } = bindingOptions ?? {}
  const modelId = formatGatewayModelId(provider.id, getRawModelId(model))
  const modalities: ('text' | 'image')[] = ['text']
  if (
    model.capabilities.includes(MODEL_CAPABILITY.IMAGE_RECOGNITION) ||
    model.inputModalities?.includes(MODALITY.IMAGE)
  ) {
    modalities.push('image')
  }
  const [{ InMemoryCredentialStore, createAssistantMessageEventStream }, { ModelRuntime }, streamSimple] =
    await Promise.all([loadPiAi(), loadPiSdk(), loadPiApiStreamSimple(api)])
  const compat: Record<string, unknown> = {
    // Non-Claude Anthropic-compatible endpoints (DeepSeek, MiniMax, CherryIN, …) omit
    // thinking signatures; keep thinking blocks instead of downgrading to text (#18150).
    ...(api === 'anthropic-messages' && (matchesPreset(provider, 'cherryin') || !isAnthropicModel(model))
      ? { allowEmptySignature: true }
      : {}),
    // Cherry's endpoint capability overrides pi's always-true stream usage inference
    // (pi-ai `supportsUsageInStreaming !== false` sends `stream_options.include_usage`).
    // `stream_options` is chat-completions-only; Responses never carries it.
    ...(api === 'openai-completions'
      ? {
          supportsUsageInStreaming: resolveEndpointDialect(provider, endpointType).streamOptions,
          ...(isDeepSeekModel(model, provider) ? { requiresReasoningContentOnAssistantMessages: true } : {})
        }
      : {})
  }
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
    // Native clients require a key even though object calls use Cherry's trusted execution path.
    apiKey: OBJECT_TRANSPORT_API_KEY,
    models: [
      {
        id: modelId,
        name: model.name,
        reasoning: model.capabilities.includes(MODEL_CAPABILITY.REASONING) || model.reasoning !== undefined,
        input: modalities,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: resolveAgentContextWindow(model),
        // Durable treats zero as an unknown ceiling when budgeting summaries.
        maxTokens: model.maxOutputTokens ?? 0,
        inputLimits: { images: { resize: { ...PI_TOOL_IMAGE_RESIZE } } },
        ...(Object.keys(compat).length > 0 ? { compat } : {})
      }
    ],
    streamSimple: (model, context, options) => {
      const output = createAssistantMessageEventStream()
      let privateDiagnostics = bindingOptions?.privateDiagnostics
      void (async () => {
        let transportFailure: RecoverableModelTransportFailure | undefined
        try {
          if (!privateDiagnostics && requiresPrivateDiagnostics) {
            privateDiagnostics = true
            if (!requiresPrivateDiagnostics()) privateDiagnostics = undefined
          }
          options?.signal?.throwIfAborted()
          const target = await resolveGatewayModelAddress(model.id, true)
            .then((current) => ({
              current,
              endpoint: resolveEffectiveEndpoint(current.provider, current.model, preferredEndpoint)
            }))
            .catch(() => undefined)
          const targetRequiresPlainReasoning = target
            ? needsPlainToolReasoning(target.endpoint.endpointType, target.current.model, target.current.provider)
            : true
          const pending = getPendingPiReplay(context, { targetRequiresPlainReasoning })
          if (pending && pending.model !== model.id) {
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
              { transportFailures, privateDiagnostics }
            )
            const stream = binding.modelRuntime.streamSimple(binding.model, context, options)
            for await (const event of stream) output.push(event)
            output.end(await stream.result())
            return
          }
          const current = target?.current ?? (await resolveGatewayModelAddress(model.id, true))
          const endpoint =
            target?.endpoint ?? resolveEffectiveEndpoint(current.provider, current.model, preferredEndpoint)
          const routeId = await resolveReplayRouteId(current.provider, current.model, endpoint)
          if (pending && pending.cherryReplayRouteId !== routeId) throw new ToolContinuationRouteError()
          options?.signal?.throwIfAborted()
          const stream = streamSimple(model, preparePiReplay(context, model, routeId), {
            ...options,
            // Anthropic Messages requires a request budget even when the model ceiling is unknown.
            maxTokens:
              options?.maxTokens ?? (model.api === 'anthropic-messages' && model.maxTokens === 0 ? 8_192 : undefined),
            objectTransports: gateway.createAgentObjectTransports({
              ...input,
              cacheSessionId: options?.sessionId,
              replayRouteId: routeId,
              ...(model.api === 'google-generative-ai' && {
                omitGeminiSignaturesFor: getForeignPiToolOrdinals(context, routeId)
              }),
              headers: options?.headers,
              privateDiagnostics,
              traceContext: privateDiagnostics ? undefined : getPiTraceContext(options?.telemetry),
              onRetryEvent: (event) => {
                if (options?.sessionId && !options.readOnlyFork) onRetry?.(event, options.sessionId)
              },
              ...(transportFailures &&
                !options?.readOnlyFork && {
                  onModelTransportFailure: (failure) => {
                    transportFailure = failure
                  }
                })
            }),
            disableContinuation: true,
            reasoning: undefined,
            maxRetries: 0
          })
          for await (const event of stream) {
            if (event.type === 'done') {
              const message = event.message as ReplayAssistantMessage
              message.cherryReplayRouteId = routeId
              if (needsPlainToolReasoning(endpoint.endpointType, current.model, current.provider))
                message.cherryRequiresToolReasoning = true
            }
            if (privateDiagnostics && event.type === 'error')
              event.error.errorMessage = privateModelRequestError().message
            output.push(event)
          }
          const result = await stream.result()
          if (privateDiagnostics && result.stopReason === 'error')
            result.errorMessage = privateModelRequestError().message
          if (transportFailure && !options?.signal?.aborted && result.stopReason === 'error') {
            transportFailures?.set(result, transportFailure)
          }
          output.end(result)
        } catch (cause) {
          const reason = options?.signal?.aborted ? 'aborted' : 'error'
          // Log unexpected causes with their stack (#27853); deliberate route errors already carry a user-facing message.
          if (reason === 'error' && !(cause instanceof ToolContinuationRouteError))
            loggerService
              .withContext('PiGatewayModelBinding')
              .error('Pi gateway model request failed', { error: cause, modelId: model.id })
          const error: AssistantMessage = {
            role: 'assistant',
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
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
            errorMessage: privateDiagnostics
              ? privateModelRequestError().message
              : cause instanceof Error
                ? cause.message
                : String(cause)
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
          loggerService.withContext('PiGatewayModelBinding').error('Failed to observe native model response', {
            error: privateDiagnostics ? privateModelRequestError(error) : error
          })
        })
      return output
    }
  }
  for (const name of new Set(nativeProviders ?? [providerName])) {
    modelRuntime.registerProvider(name, registration)
    await modelRuntime.setRuntimeApiKey(name, OBJECT_TRANSPORT_API_KEY)
  }
  const registered = modelRuntime.getModel(providerName, modelId)
  if (!registered) throw new Error(`Pi gateway model ${modelId} was not registered`)
  return { modelRuntime, model: registered, ...(onRetry && { onRetry }) }
}
