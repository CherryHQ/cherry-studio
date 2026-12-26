import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

import type { AssistantMessage, Usage } from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { AgentChange } from '@earendil-works/pi-durable'

import { application } from '@application'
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
import { gatewayAddressForUniqueModelId, resolveGatewayModelAddress } from '@main/features/apiGateway/utils/models'
import { isPiCompatibleModel, mapEndpointToPiApi } from '@shared/ai/piModelCompatibility'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import type { ModelSnapshot } from '@shared/data/types/message'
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
import { resolveAgentContextWindow } from '../agentContextWindow'
import type { AgentRuntimeConnectInput } from '../types'
import { loadPiAi, loadPiApiStreamSimple, loadPiSdk } from './piSdk'
import {
  getForeignPiToolOrdinals,
  getPendingPiReplay,
  getSameRoutePiToolSignatures,
  preparePiReplay,
  type ReplayAssistantMessage
} from './replayHistory'

type CapturedOpenAiToolSignature = { id?: string; thoughtSignature?: string }

function captureOpenAiToolSignatures(chunk: unknown, captured: Map<number, CapturedOpenAiToolSignature>): void {
  if (!chunk || typeof chunk !== 'object') return
  const choices = (chunk as { choices?: unknown }).choices
  if (!Array.isArray(choices) || !choices[0] || typeof choices[0] !== 'object') return
  const delta = (choices[0] as { delta?: unknown }).delta
  if (!delta || typeof delta !== 'object') return
  const toolCalls = (delta as { tool_calls?: unknown }).tool_calls
  if (!Array.isArray(toolCalls)) return
  for (const toolCall of toolCalls) {
    if (!toolCall || typeof toolCall !== 'object') continue
    const record = toolCall as {
      index?: unknown
      id?: unknown
      extra_content?: { google?: { thought_signature?: unknown } }
    }
    if (typeof record.index !== 'number') continue
    const entry = captured.get(record.index) ?? {}
    if (typeof record.id === 'string' && record.id) entry.id = record.id
    const signature = record.extra_content?.google?.thought_signature
    if (typeof signature === 'string' && signature.trim()) entry.thoughtSignature = signature
    if (entry.id || entry.thoughtSignature) captured.set(record.index, entry)
  }
}

function applyCapturedOpenAiToolSignatures(
  message: AssistantMessage,
  captured: ReadonlyMap<number, CapturedOpenAiToolSignature>
): void {
  if (captured.size === 0) return
  let toolIndex = 0
  for (const part of message.content) {
    if (part.type !== 'toolCall') continue
    const entry = captured.get(toolIndex++)
    if (!entry?.thoughtSignature || part.thoughtSignature) continue
    if (entry.id && entry.id !== part.id) continue
    part.thoughtSignature = entry.thoughtSignature
  }
}

const OBJECT_TRANSPORT_API_KEY = 'cherry-object-transport'

type PiStreamSimple = NonNullable<Parameters<ModelRuntime['registerProvider']>[1]['streamSimple']>
type BindingInput = Pick<AgentRuntimeConnectInput, 'sessionId' | 'reasoningEffort' | 'serviceTier' | 'fastMode'> & {
  agentContextId?: string
}
interface BindingOptions {
  nativeProviders?: readonly [string, ...string[]]
  transportFailures?: WeakMap<AssistantMessage, RecoverableModelTransportFailure>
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
  const { nativeProviders, transportFailures } = bindingOptions ?? {}
  const modelId = formatGatewayModelId(provider.id, getRawModelId(model))
  const boundModelUniqueId = model.id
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
      transportFailures ? { transportFailures } : undefined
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
      let answeredModel: ModelSnapshot | undefined
      void (async () => {
        let transportFailure: RecoverableModelTransportFailure | undefined
        try {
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
          if (pending && pending.model !== model.id) {
            const origin = await resolveGatewayModelAddress(pending.model, true).catch(() => {
              throw new ToolContinuationRouteError()
            })
            const binding = await bindTo(origin.provider, origin.model)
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
          const capturedToolSignatures =
            model.api === 'openai-completions' ? new Map<number, CapturedOpenAiToolSignature>() : undefined
          const stream = streamSimple(model, preparePiReplay(context, model, routeId), {
            ...options,
            // Anthropic Messages requires a request budget even when the model ceiling is unknown.
            maxTokens:
              options?.maxTokens ?? (model.api === 'anthropic-messages' && model.maxTokens === 0 ? 8_192 : undefined),
            ...(capturedToolSignatures && {
              onProviderStreamEvent: async (chunk, streamModel) => {
                captureOpenAiToolSignatures(chunk, capturedToolSignatures)
                await options?.onProviderStreamEvent?.(chunk, streamModel)
              }
            }),
            objectTransports: gateway.createAgentObjectTransports({
              ...input,
              cacheSessionId: options?.sessionId,
              replayRouteId: routeId,
              routingAttempt: routingAttemptScope.getStore(),
              ...((model.api === 'google-generative-ai' || model.api === 'openai-completions') && {
                omitGeminiSignaturesFor: getForeignPiToolOrdinals(context, routeId)
              }),
              ...(model.api === 'openai-completions' && {
                geminiToolSignatures: getSameRoutePiToolSignatures(context, routeId)
              }),
              headers: options?.headers,
              traceContext: getPiTraceContext(options?.telemetry),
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
              if (capturedToolSignatures && message.stopReason !== 'error' && message.stopReason !== 'aborted') {
                applyCapturedOpenAiToolSignatures(message, capturedToolSignatures)
              }
              if (needsPlainToolReasoning(endpoint.endpointType, current.model, current.provider))
                message.cherryRequiresToolReasoning = true
            }
            output.push(event)
          }
          const result = await stream.result()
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
    await modelRuntime.setRuntimeApiKey(name, OBJECT_TRANSPORT_API_KEY)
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
  for (const [index, uniqueModelId] of attempts.entries()) {
    const target = await resolveGatewayModelAddress(gatewayAddressForUniqueModelId(uniqueModelId), true)
    const binding = await args.bindTo(target.provider, target.model)
    let switched = false
    const attempt: RoutingAttempt = {
      canSwitch: (failure) => {
        switched = index < attempts.length - 1 && route.shouldSwitchModel(failure)
        return switched
      },
      started: () => {
        route.commit(uniqueModelId)
        args.onAnswered(answeredModelSnapshot(uniqueModelId))
      }
    }
    const stream = routingAttemptScope.run(attempt, () =>
      binding.modelRuntime.streamSimple(binding.model, args.context, args.options)
    )
    // Hold events until the attempt either answers or is abandoned, so a switched attempt leaves no trace.
    const held: Parameters<ReturnType<PiStreamSimple>['push']>[0][] = []
    let flowing = false
    for await (const event of stream) {
      if (flowing) {
        args.output.push(event)
        continue
      }
      if (switched) break
      held.push(event)
      if (event.type === 'start') continue
      flowing = true
      for (const heldEvent of held) args.output.push(heldEvent)
    }
    if (switched) {
      loggerService.withContext('PiGatewayModelBinding').info('Routed model moves a Pi step to the next model', {
        sessionId: args.input.sessionId,
        failedModel: uniqueModelId,
        nextModel: attempts[index + 1]
      })
      continue
    }
    args.output.end(await stream.result())
    return
  }
}
