import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

import type { AssistantMessage, Usage } from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { AgentChange } from '@earendil-works/pi-durable'

import { application } from '@application'
import { executeBufferedStreamSequence } from '@cherrystudio/model-runtime/routing'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { loggerService } from '@logger'
import { getPiTraceContext } from '@main/ai/observability'
import {
  answeredModelSnapshot,
  measureTurnBody,
  type ModelRouter,
  modelRouterRegistry,
  type RoutingAttempt
} from '@main/ai/routing'
import type { RecoverableModelTransportFailure } from '@main/ai/runtime/aiSdk'
import type { CallOverrides } from '@main/ai/types'
import { gatewayAddressForUniqueModelId, resolveGatewayModelAddress } from '@main/features/apiGateway/utils/models'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import type { ModelSnapshot } from '@shared/data/types/message'
import { ENDPOINT_TYPE, type EndpointType, MODALITY, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { RetryPartData } from '@shared/data/types/uiParts'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { createLocalError } from '@shared/utils/localError'
import { getRawModelId, isAnthropicModel, isDeepSeekModel, isGatewayRoutableModel } from '@shared/utils/model'
import { isExternalCliProvider, matchesPreset, resolveEndpointDialect } from '@shared/utils/provider'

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

type PiStreamSimple = NonNullable<Parameters<ModelRuntime['registerProvider']>[1]['streamSimple']>
type BindingInput = Pick<
  AgentRuntimeConnectInput,
  | 'sessionId'
  | 'reasoningEffort'
  | 'serviceTier'
  | 'fastMode'
  | 'temperature'
  | 'topP'
  | 'maxOutputTokens'
  | 'reasoningSummary'
> & {
  agentContextId?: string
}
interface BindingOptions {
  nativeProviders?: readonly [string, ...string[]]
  transportFailures?: WeakMap<AssistantMessage, RecoverableModelTransportFailure>
  recordUsage?: boolean
}

type PiGatewayModelBinding = Awaited<ReturnType<typeof createPiGatewayModelBinding>>

// The routed attempt a call belongs to; per call, because one binding serves every attempt on its model.
const routingAttemptScope = new AsyncLocalStorage<RoutingAttempt>()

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

/** Resolve the effective serving endpoint for Pi Durable (prefers Anthropic Messages over Chat Completions). */
export function resolvePiModelEndpoint(provider: Provider, model: Model) {
  const preferredEndpoint =
    model.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) &&
    model.endpointTypes.includes(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
      ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      : undefined
  return { ...resolveEffectiveEndpoint(provider, model, preferredEndpoint), preferredEndpoint }
}

/** Native Pi protocols target Cherry's internal gateway; Cherry retains provider credentials and billing. */
export async function createPiGatewayModelBinding(
  input: BindingInput,
  provider: Provider,
  model: Model,
  /** `answeredModel` is the real model a Cherry Cloud Auto step answered on. */
  onUsage?: (
    usage: Usage,
    nativeSessionId: string | undefined,
    responseId?: string,
    answeredModel?: ModelSnapshot
  ) => void,
  sharedModels?: ModelRuntime,
  onRetry?: (event: RetryPartData, nativeSessionId: string) => void,
  bindingOptions?: BindingOptions
): Promise<{
  modelRuntime: ModelRuntime
  model: NonNullable<ReturnType<ModelRuntime['getModel']>>
  compaction?: AgentChange['compaction']
  onRetry?: typeof onRetry
}> {
  if (!isGatewayRoutableModel(model, provider)) {
    const target =
      isExternalCliProvider(provider) || provider.id.includes(':')
        ? `Provider "${provider.id}"`
        : `Model "${getRawModelId(model)}" on provider "${provider.id}"`
    throw createLocalError(`${target} cannot be routed through the internal gateway for pi agents`)
  }
  const { endpointType, preferredEndpoint } = resolvePiModelEndpoint(provider, model)
  const adapterFamily = endpointType ? provider.endpointConfigs?.[endpointType]?.adapterFamily : undefined
  const api = resolvePiModelApi(endpointType, adapterFamily)
  const gateway = application.get('ApiGatewayService')
  const { nativeProviders, transportFailures, recordUsage } = bindingOptions ?? {}
  const modelId = formatGatewayModelId(provider.id, getRawModelId(model))
  const boundModelUniqueId = model.id
  const modalities: ('text' | 'image')[] = ['text']
  if (
    model.capabilities.includes(MODEL_CAPABILITY.IMAGE_RECOGNITION) ||
    model.inputModalities?.includes(MODALITY.IMAGE)
  ) {
    modalities.push('image')
  }
  const [piAi, { ModelRuntime }] = await Promise.all([loadPiAi(), loadPiSdk()])
  const { InMemoryCredentialStore, createAssistantMessageEventStream } = piAi
  const compat: Record<string, unknown> = {
    // Non-Claude Anthropic-compatible endpoints (DeepSeek, MiniMax, CherryIN, …) omit
    // thinking signatures; keep thinking blocks instead of downgrading to text (#18150).
    ...(api === 'anthropic-messages' && (matchesPreset(provider, 'cherryin') || !isAnthropicModel(model))
      ? { allowEmptySignature: true }
      : {}),
    /**
     * @quirk openai-compat-stream-options-usage: Forward dialect streamOptions into pi-ai compat.supportsUsageInStreaming so incompatible hosts omit stream_options.include_usage
     * @why pi-ai sends stream_options.include_usage whenever supportsUsageInStreaming !== false, causing HTTP 400 Unknown parameter on incompatible OpenAI-compatible hosts
     * @revisit Remove only if incompatible OpenAI-compatible proxies stop rejecting stream_options.include_usage
     */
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
  // Steps that run on another real model reuse one binding per model, so the shared runtime keeps a bounded
  // set of provider registrations.
  const otherBindings = new Map<string, Promise<PiGatewayModelBinding>>()
  const bindTo = (target: Provider, targetModel: Model): Promise<PiGatewayModelBinding> => {
    const cached = otherBindings.get(targetModel.id)
    if (cached) return cached
    const binding = createPiGatewayModelBinding(
      input,
      target,
      targetModel,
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
    otherBindings.set(targetModel.id, binding)
    binding.catch(() => otherBindings.delete(targetModel.id))
    return binding
  }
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
        maxTokens: model.maxOutputTokens ?? 0,
        inputLimits: { images: { resize: { ...PI_TOOL_IMAGE_RESIZE } } },
        ...(Object.keys(compat).length > 0 ? { compat } : {})
      }
    ],
    streamSimple: (boundModel, context, options) => {
      const output = createAssistantMessageEventStream()
      let answeredModel: ModelSnapshot | undefined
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
            ? needsPlainToolReasoning(target.endpoint.endpointType, target.current.model, target.current.provider)
            : true
          const pending = getPendingPiReplay(context, { targetRequiresPlainReasoning })
          // A pending tool continuation stays on the real model that started it.
          const router = pending ? undefined : modelRouterRegistry.get(boundModelUniqueId)
          if (router) {
            await streamRoutedAttempts({
              router,
              input,
              context,
              options,
              output,
              bindTo,
              onAnswered: (model) => (answeredModel = model)
            })
            return
          }
          if (pending && pending.model !== boundModel.id) {
            const origin = await resolveGatewayModelAddress(pending.model, true).catch(() => {
              throw new ToolContinuationRouteError()
            })
            const binding = await bindTo(origin.provider, origin.model)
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
            endpoint.endpointType &&
            (current.model.endpointTypes?.length !== 1 || current.model.endpointTypes[0] !== endpoint.endpointType)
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

          const activeRoutingAttempt = routingAttemptScope.getStore()
          await pipeAiSdkFullStreamToPi(piAi, fullStream, output, {
            model: boundModel,
            routeId: replayRouteId,
            requiresPlainToolReasoning,
            providerOptionsKey: resolvedProviderOptionsKey,
            signal: options?.signal,
            onStreamError: (cause) => {
              activeRoutingAttempt?.canSwitch(cause, boundModel.id)
            },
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
          if (reason === 'error') routingAttemptScope.getStore()?.canSwitch(cause, boundModel.id)
          // Log unexpected causes with their stack (#27853); deliberate route errors already carry a user-facing message.
          if (reason === 'error' && !(cause instanceof ToolContinuationRouteError))
            loggerService
              .withContext('PiGatewayModelBinding')
              .error('Pi gateway model request failed', { error: cause, modelId: model.id })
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
          if (!options?.readOnlyFork) onUsage?.(message.usage, options?.sessionId, message.responseId, answeredModel)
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
  // Pi normally reserves 16K plus 32K for background compaction. Even the first tool
  // exchange can cross both thresholds in a local 32K slot.
  const reserveTokens = Math.min(16384, Math.floor(registered.contextWindow / 8))
  const compaction =
    provider.id === LOCAL_LLM_PROVIDER_ID
      ? {
          modelOverrides: {
            [registered.provider + '/' + registered.id]: {
              reserveTokens,
              keepRecentTokens: reserveTokens,
              backgroundTokens: 0
            }
          }
        }
      : undefined
  return { modelRuntime, model: registered, compaction, ...(onRetry && { onRetry }) }
}

/**
 * Answers one Pi step under a model router: binds the routed real model for the step, so replay routes and
 * signatures follow the model that actually answers, and moves to the next model when the gateway reports a
 * failure before the first content that the router's policy moves on from.
 */
async function streamRoutedAttempts(args: {
  router: ModelRouter
  input: BindingInput
  context: Parameters<PiStreamSimple>[1]
  options: Parameters<PiStreamSimple>[2]
  output: ReturnType<PiStreamSimple>
  bindTo: (provider: Provider, model: Model) => Promise<PiGatewayModelBinding>
  onAnswered: (model: ModelSnapshot) => void
}): Promise<void> {
  const route = await args.router.route({
    conversationId: args.router.agentConversationId(args.input.sessionId),
    agent: true,
    content: measureTurnBody(args.context),
    usesTools: args.context.messages.some((message) => message.role === 'system' && !!message.toolsAdded?.length),
    reasoningEffort: args.input.reasoningEffort,
    maxOutputTokens: args.options?.maxTokens
  })
  const attempts = [route.uniqueModelId, ...route.fallbackModelIds]
  let activeAttempt: RoutingAttempt | undefined
  let activeBinding: PiGatewayModelBinding | undefined
  await executeBufferedStreamSequence({
    candidates: attempts,
    open: async (uniqueModelId, { isLast }) => {
      const target = await resolveGatewayModelAddress(gatewayAddressForUniqueModelId(uniqueModelId), true)
      const binding = await args.bindTo(target.provider, target.model)
      let switched = false
      let committed = false
      const attempt: RoutingAttempt = {
        canSwitch: (failure) => {
          if (committed) return false
          switched = !isLast && route.shouldSwitchModel(failure)
          return switched
        },
        started: () => {
          committed = true
          route.commit(uniqueModelId)
          args.onAnswered(answeredModelSnapshot(uniqueModelId))
        }
      }
      activeAttempt = attempt
      activeBinding = binding
      const stream = routingAttemptScope.run(attempt, () =>
        binding.modelRuntime.streamSimple(binding.model, args.context, args.options)
      )
      return { stream, didSwitch: () => switched }
    },
    isContentPart: (event) => event.type !== 'start',
    onFirstContent: (event) => {
      if (event.type !== 'error' && activeBinding) activeAttempt?.started(activeBinding.model.id)
    },
    onEmit: (event) => args.output.push(event),
    onSwitch: ({ from, to }) => {
      loggerService.withContext('PiGatewayModelBinding').info('Routed model moves a Pi step to the next model', {
        sessionId: args.input.sessionId,
        failedModel: from,
        nextModel: to
      })
    },
    onComplete: async (stream) => {
      args.output.end(await stream.result())
    }
  })
}
