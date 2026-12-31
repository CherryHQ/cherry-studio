import type { FetchFunction } from '@ai-sdk/provider-utils'
import type { LanguageModelMiddleware, ModelMessage, TextStreamPart, ToolSet } from 'ai'

import { type ModelRuntimeHost, noopLogger } from '../host'
import { createFlattenTextContentMiddleware } from '../middlewares/flattenTextContent'
import { createProviderErrorBoundaryMiddleware } from '../middlewares/providerErrorBoundary'
import { type ResolvedModelRoute, resolveRoute, type ResolveRouteIntent } from '../route/resolveRoute'
import { InMemoryAffinityStore } from '../routing/affinity'
import { classifyCooldownFailure, InMemoryCooldownStore } from '../routing/cooldown'
import { executeStreamWithFailover, executeValueWithFailover } from '../routing/failover'
import type {
  AffinityStore,
  AttemptHooks,
  AttemptTarget,
  CooldownStore,
  RouteCandidate,
  RoutingPlan
} from '../routing/types'
import { ENDPOINT_TYPE } from '../types/model'
import type { RuntimeModel } from '../types/model'
import type { RuntimeProvider } from '../types/provider'
import {
  createExecutorForRegistry,
  type EmbedManyParams,
  type EmbedManyResult,
  type generateImageParams,
  type generateImageResult,
  type RerankParams,
  type RerankResult,
  type RuntimeExecutor
} from './executor'
import {
  generateSpeech,
  type SpeechOptions,
  type SpeechResult,
  transcribe,
  type TranscriptionOptions,
  type TranscriptionResult
} from './executor/voice'
import { coreExtensions } from './extensions/coreExtensions'
import { ExtensionRegistry } from './extensions/ExtensionRegistry'
import { portableCloudExtensions } from './extensions/portableCloudExtensions'
import { portableCustomExtensions } from './extensions/portableCustomExtensions'
import type { ProviderExtension } from './extensions/ProviderExtension'
import {
  type AuthStrategy,
  bearerAuth,
  buildWireFetchPipeline,
  createRouteFetchPool,
  type FetchMiddleware,
  type RequestMeta,
  RUNTIME_CALL_CONTEXT_HEADER,
  type RuntimeFetchFunction
} from './fetchPipeline'
import { listPortableModels, type PortableListedModels, type PortableModelListHost } from './listModels'
import { type AiPlugin, definePlugin } from './plugins'
import { createPrivacyMaskerMiddleware, isPrivacyMaskerBlockedError, type PrivacyMasker } from './privacyMasker'
import { type PortableSingleStepStreamParams, runPortableSingleStepStream } from './runSingleStepStream'
import { type PortableSingleStepTextParams, runPortableSingleStepText } from './runSingleStepText'

export interface ResolvedCredential {
  readonly apiKey?: string
  readonly auth?: AuthStrategy
  readonly extraHeaders?: Record<string, string>
  readonly receipt?: unknown
  readonly providerSettingsOverrides?: Record<string, unknown>
}

export interface UnifiedModelRuntimeHost extends ModelRuntimeHost {
  readonly fetch?: RuntimeFetchFunction
  readonly compressGzip?: (bytes: Uint8Array) => Promise<Uint8Array>
  readonly formatError?: (code: string, fallback: string) => string
  readonly isCanonicalProvider?: (id: string) => boolean
  readonly resolveAuth?: (
    candidate: RouteCandidate,
    route: ResolvedModelRoute
  ) => Promise<ResolvedCredential> | ResolvedCredential
  readonly extensions?: readonly ProviderExtension<any, any, any>[]
  readonly fetchMiddlewares?: readonly FetchMiddleware[]
  readonly privacyMasker?: PrivacyMasker
  readonly cooldownStore?: CooldownStore
  readonly affinityStore?: AffinityStore
  readonly listModelsHost?: Omit<PortableModelListHost, 'fetch' | 'logger'>
}

export interface ProtocolTransformContext {
  readonly route: ResolvedModelRoute
  readonly attemptIndex: number
  readonly contextOwner?: string
  readonly privacyMasker?: PrivacyMasker
  readonly normalizeError?: (error: unknown) => unknown
  readonly preWireMiddlewares?: readonly LanguageModelMiddleware[]
  readonly postWireMiddlewares?: readonly LanguageModelMiddleware[]
}

/**
 * Deterministic protocol middleware pipeline owned by `model-runtime`:
 * preWire -> PrivacyMasker (explicit fail-open/fail-closed) -> wire transforms -> postWire -> errorBoundary.
 */
export function buildProtocolTransformPlugins(ctx: ProtocolTransformContext): AiPlugin[] {
  const middlewares: LanguageModelMiddleware[] = []

  if (ctx.preWireMiddlewares?.length) {
    middlewares.push(...ctx.preWireMiddlewares)
  }

  if (ctx.privacyMasker) {
    middlewares.push(
      createPrivacyMaskerMiddleware(ctx.privacyMasker, {
        route: ctx.route,
        attemptIndex: ctx.attemptIndex
      })
    )
  }

  if (ctx.route.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS && ctx.contextOwner !== 'caller') {
    middlewares.push(createFlattenTextContentMiddleware())
  }

  if (ctx.postWireMiddlewares?.length) {
    middlewares.push(...ctx.postWireMiddlewares)
  }

  if (ctx.normalizeError) {
    middlewares.push(createProviderErrorBoundaryMiddleware(ctx.normalizeError))
  }

  return [
    definePlugin({
      name: 'model-runtime-protocol-transform',
      enforce: 'post',
      configureContext: (context) => {
        context.middlewares = [...(context.middlewares ?? []), ...middlewares]
      }
    })
  ]
}

export interface ModelRuntimeStreamInput {
  readonly messages: ModelMessage[]
  readonly params?: Omit<PortableSingleStepStreamParams, 'providerId' | 'modelId'>
  readonly intent?: ResolveRouteIntent
  readonly extraPlugins?: readonly AiPlugin[]
  readonly preWireMiddlewares?: readonly LanguageModelMiddleware[]
  readonly postWireMiddlewares?: readonly LanguageModelMiddleware[]
  readonly contextOwner?: string
  readonly bodyLimitBytes?: number
  readonly signal?: AbortSignal
  readonly traceContext?: unknown
  readonly hooks?: AttemptHooks<ModelMessage[]>
}

export interface ModelRuntimeTextInput {
  readonly messages: ModelMessage[]
  readonly params?: Omit<PortableSingleStepTextParams, 'providerId' | 'modelId'>
  readonly intent?: ResolveRouteIntent
  readonly extraPlugins?: readonly AiPlugin[]
  readonly preWireMiddlewares?: readonly LanguageModelMiddleware[]
  readonly postWireMiddlewares?: readonly LanguageModelMiddleware[]
  readonly contextOwner?: string
  readonly bodyLimitBytes?: number
  readonly signal?: AbortSignal
  readonly traceContext?: unknown
  readonly hooks?: AttemptHooks<ModelMessage[]>
}

export interface ModelRuntime {
  readonly registry: ExtensionRegistry
  readonly cooldownStore: CooldownStore
  readonly affinityStore: AffinityStore
  resolveRoute(
    provider: Pick<
      RuntimeProvider,
      'id' | 'presetProviderId' | 'authType' | 'defaultChatEndpoint' | 'endpointConfigs' | 'settings'
    >,
    model: Pick<
      RuntimeModel,
      'id' | 'apiModelId' | 'endpointTypes' | 'capabilities' | 'inputModalities' | 'outputModalities'
    >,
    intent?: ResolveRouteIntent
  ): ResolvedModelRoute
  registerExtension(extension: ProviderExtension<any, any, any>): void
  streamText(
    plan: RoutingPlan,
    input: ModelRuntimeStreamInput
  ): Promise<{
    readonly fullStream: AsyncIterable<TextStreamPart<ToolSet>>
    readonly answeredTarget: () => AttemptTarget | undefined
  }>
  generateText(
    plan: RoutingPlan,
    input: ModelRuntimeTextInput
  ): Promise<{
    readonly text: string
    readonly usage: unknown
    readonly finishReason: string
    readonly target: AttemptTarget
  }>
  generateImage(
    plan: RoutingPlan,
    input: Omit<generateImageParams, 'model'> & {
      readonly intent?: ResolveRouteIntent
      readonly traceContext?: unknown
    }
  ): Promise<{ readonly result: generateImageResult; readonly target: AttemptTarget }>
  embed(
    plan: RoutingPlan,
    input: Omit<EmbedManyParams, 'model'> & { readonly intent?: ResolveRouteIntent; readonly traceContext?: unknown }
  ): Promise<{ readonly result: EmbedManyResult; readonly target: AttemptTarget }>
  rerank(
    plan: RoutingPlan,
    input: Omit<RerankParams<any>, 'model'> & { readonly intent?: ResolveRouteIntent; readonly traceContext?: unknown }
  ): Promise<{ readonly result: RerankResult<any>; readonly target: AttemptTarget }>
  speech(
    plan: RoutingPlan,
    input: {
      readonly text: string
      readonly options: SpeechOptions
      readonly abortSignal?: AbortSignal
      readonly intent?: ResolveRouteIntent
      readonly traceContext?: unknown
    }
  ): Promise<{ readonly result: SpeechResult; readonly target: AttemptTarget }>
  transcribe(
    plan: RoutingPlan,
    input: {
      readonly audio: Uint8Array
      readonly options: TranscriptionOptions
      readonly abortSignal?: AbortSignal
      readonly intent?: ResolveRouteIntent
      readonly traceContext?: unknown
    }
  ): Promise<{ readonly result: TranscriptionResult; readonly target: AttemptTarget }>
  listModels(
    provider: RuntimeProvider,
    abortSignal?: AbortSignal,
    options?: { throwOnError?: boolean }
  ): Promise<PortableListedModels>
}

function isStreamContentPart(part: TextStreamPart<ToolSet>): boolean {
  switch (part.type) {
    case 'text-delta':
      return part.text.length > 0
    case 'reasoning-delta':
      return part.text.length > 0
    case 'tool-call':
    case 'tool-input-start':
    case 'file':
      return true
    default:
      return false
  }
}

function attachCleanup<T>(stream: AsyncIterable<T>, cleanup: () => void): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      try {
        for await (const chunk of stream) {
          yield chunk
        }
      } finally {
        cleanup()
      }
    }
  }
}

export function createModelRuntime(host: UnifiedModelRuntimeHost = {}): ModelRuntime {
  const logger = host.logger ?? noopLogger
  const baseFetch: RuntimeFetchFunction = host.fetch ?? ((input, init) => fetch(input, init))
  const cooldownStore = host.cooldownStore ?? new InMemoryCooldownStore()
  const affinityStore = host.affinityStore ?? new InMemoryAffinityStore()
  const fetchPool = createRouteFetchPool()
  let callCounter = 0

  const registry = new ExtensionRegistry(() => [
    ...coreExtensions,
    ...portableCustomExtensions,
    ...portableCloudExtensions,
    ...(host.extensions ?? [])
  ])

  const buildAttemptExecutor = async (
    candidate: RouteCandidate,
    route: ResolvedModelRoute,
    attemptIndex: number,
    options: {
      readonly longRunning?: boolean
      readonly traceContext?: unknown
      readonly bodyLimitBytes?: number
      readonly plugins?: readonly AiPlugin[]
    } = {}
  ): Promise<{ executor: RuntimeExecutor<any, any>; callId: string; cleanup: () => void }> => {
    const credential = host.resolveAuth ? await host.resolveAuth(candidate, route) : {}
    const auth = credential.auth ?? (credential.apiKey ? bearerAuth(credential.apiKey) : undefined)
    const meta: RequestMeta = {
      route,
      attemptIndex,
      ...(options.longRunning ? { longRunning: true } : {}),
      ...(options.traceContext !== undefined ? { traceContext: options.traceContext } : {})
    }
    const wireFetch: FetchFunction = buildWireFetchPipeline({
      route,
      baseFetch,
      meta,
      auth,
      bodyLimitBytes: options.bodyLimitBytes,
      logger,
      fetchMiddlewares: host.fetchMiddlewares
    })

    const callId = `rt-${++callCounter}`
    const cleanup = fetchPool.registerCall(callId, wireFetch)
    const routeFetchKey = `${route.adapterId}|${route.providerId}|${route.endpointType ?? ''}|${route.baseURL ?? ''}|${options.longRunning ? 'long' : 'std'}`
    const stableFetch = fetchPool.getStableFetch(routeFetchKey, wireFetch)

    const providerSettings: Record<string, unknown> = {
      ...(route.adapterId === 'open-responses' ? { url: route.baseURL, name: 'openai' } : { baseURL: route.baseURL }),
      apiKey: credential.apiKey ?? '',
      headers: {
        ...host.defaultHeaders,
        ...credential.extraHeaders
      },
      ...(route.adapterId === 'openai-compatible' ? { name: route.providerId } : {}),
      ...credential.providerSettingsOverrides,
      fetch: stableFetch
    }

    const adapterId = registry.has(route.adapterId) ? route.adapterId : 'openai-compatible'
    const executor = await createExecutorForRegistry<Record<string, any>, string>(
      registry,
      adapterId,
      providerSettings,
      [...(options.plugins ?? [])],
      host
    )
    return { executor, callId, cleanup }
  }

  return {
    registry,
    cooldownStore,
    affinityStore,

    resolveRoute(provider, model, intent) {
      return resolveRoute(provider, model, intent)
    },

    registerExtension(extension) {
      if (registry.has(extension.config.name)) {
        registry.unregister(extension.config.name)
      }
      registry.register(extension)
    },

    async streamText(plan, input) {
      const failover = await executeStreamWithFailover<ModelMessage[], TextStreamPart<ToolSet>>({
        plan,
        payload: input.messages,
        isContentPart: isStreamContentPart,
        extractStreamError: (part) => (part.type === 'error' ? part.error : undefined),
        hooks: input.hooks,
        options: {
          cooldownStore,
          affinityStore,
          now: host.now,
          resolveRouteIntent: input.intent,
          shouldSwitch: (error) => !isPrivacyMaskerBlockedError(error) && classifyCooldownFailure(error) !== undefined
        },
        invoke: async (candidate, route, attemptMessages, attemptIndex) => {
          const plugins = [
            ...(input.extraPlugins ?? []),
            ...buildProtocolTransformPlugins({
              route,
              attemptIndex,
              contextOwner: input.contextOwner,
              privacyMasker: host.privacyMasker,
              preWireMiddlewares: input.preWireMiddlewares,
              postWireMiddlewares: input.postWireMiddlewares
            })
          ]
          const { executor, callId, cleanup } = await buildAttemptExecutor(candidate, route, attemptIndex, {
            traceContext: input.traceContext,
            bodyLimitBytes: input.bodyLimitBytes,
            plugins
          })
          try {
            const { fullStream } = await runPortableSingleStepStream(
              {
                ...input.params,
                options: {
                  ...input.params?.options,
                  headers: {
                    ...input.params?.options?.headers,
                    [RUNTIME_CALL_CONTEXT_HEADER]: callId
                  }
                },
                providerId: route.adapterId,
                modelId: route.wireModelId
              },
              { messages: attemptMessages },
              {
                logger,
                createExecutor: async () => executor
              },
              input.signal
            )
            return attachCleanup(fullStream, cleanup)
          } catch (error) {
            cleanup()
            throw error
          }
        }
      })

      return {
        fullStream: failover.stream,
        answeredTarget: failover.answeredTarget
      }
    },

    async generateText(plan, input) {
      const { result, target } = await executeValueWithFailover({
        plan,
        payload: input.messages,
        hooks: input.hooks,
        options: {
          cooldownStore,
          affinityStore,
          now: host.now,
          resolveRouteIntent: input.intent,
          shouldSwitch: (error) => !isPrivacyMaskerBlockedError(error) && classifyCooldownFailure(error) !== undefined
        },
        invoke: async (candidate, route, attemptMessages, attemptIndex) => {
          const plugins = [
            ...(input.extraPlugins ?? []),
            ...buildProtocolTransformPlugins({
              route,
              attemptIndex,
              contextOwner: input.contextOwner,
              privacyMasker: host.privacyMasker,
              preWireMiddlewares: input.preWireMiddlewares,
              postWireMiddlewares: input.postWireMiddlewares
            })
          ]
          const { executor, callId, cleanup } = await buildAttemptExecutor(candidate, route, attemptIndex, {
            traceContext: input.traceContext,
            bodyLimitBytes: input.bodyLimitBytes,
            plugins
          })
          try {
            return await runPortableSingleStepText(
              {
                ...input.params,
                options: {
                  ...input.params?.options,
                  headers: {
                    ...input.params?.options?.headers,
                    [RUNTIME_CALL_CONTEXT_HEADER]: callId
                  }
                },
                providerId: route.adapterId,
                modelId: route.wireModelId
              },
              { messages: attemptMessages },
              {
                logger,
                createExecutor: async () => executor
              },
              input.signal
            )
          } finally {
            cleanup()
          }
        }
      })
      return { ...result, target }
    },

    async generateImage(plan, input) {
      const { intent, traceContext, ...imageParams } = input
      return executeValueWithFailover({
        plan,
        payload: imageParams,
        options: {
          cooldownStore,
          affinityStore,
          now: host.now,
          resolveRouteIntent: { modalityEndpoint: ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, ...intent }
        },
        invoke: async (candidate, route, params, attemptIndex) => {
          const { executor, callId, cleanup } = await buildAttemptExecutor(candidate, route, attemptIndex, {
            longRunning: true,
            traceContext
          })
          try {
            return await executor.generateImage({
              ...params,
              headers: {
                ...params.headers,
                [RUNTIME_CALL_CONTEXT_HEADER]: callId
              },
              model: route.wireModelId
            })
          } finally {
            cleanup()
          }
        }
      })
    },

    async embed(plan, input) {
      const { intent, traceContext, ...embedParams } = input
      return executeValueWithFailover({
        plan,
        payload: embedParams,
        options: {
          cooldownStore,
          affinityStore,
          now: host.now,
          resolveRouteIntent: { modalityEndpoint: ENDPOINT_TYPE.OPENAI_EMBEDDINGS, ...intent }
        },
        invoke: async (candidate, route, params, attemptIndex) => {
          const { executor, callId, cleanup } = await buildAttemptExecutor(candidate, route, attemptIndex, {
            traceContext
          })
          try {
            return await executor.embedMany({
              ...params,
              headers: {
                ...params.headers,
                [RUNTIME_CALL_CONTEXT_HEADER]: callId
              },
              model: route.wireModelId
            })
          } finally {
            cleanup()
          }
        }
      })
    },

    async rerank(plan, input) {
      const { intent, traceContext, ...rerankParams } = input
      return executeValueWithFailover({
        plan,
        payload: rerankParams,
        options: {
          cooldownStore,
          affinityStore,
          now: host.now,
          resolveRouteIntent: { modalityEndpoint: ENDPOINT_TYPE.JINA_RERANK, ...intent }
        },
        invoke: async (candidate, route, params, attemptIndex) => {
          const { executor, callId, cleanup } = await buildAttemptExecutor(candidate, route, attemptIndex, {
            traceContext
          })
          try {
            return await executor.rerank({
              ...params,
              headers: {
                ...params.headers,
                [RUNTIME_CALL_CONTEXT_HEADER]: callId
              },
              model: route.wireModelId
            })
          } finally {
            cleanup()
          }
        }
      })
    },

    async speech(plan, input) {
      const { intent, traceContext, text, options, abortSignal } = input
      return executeValueWithFailover({
        plan,
        payload: { text, options },
        options: {
          cooldownStore,
          affinityStore,
          now: host.now,
          resolveRouteIntent: { modalityEndpoint: ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH, ...intent }
        },
        invoke: async (candidate, route, params, attemptIndex) => {
          const { executor, cleanup } = await buildAttemptExecutor(candidate, route, attemptIndex, {
            traceContext
          })
          try {
            const model = executor.provider.speechModel?.(route.wireModelId)
            if (!model) throw new Error(`Provider "${route.adapterId}" does not support speech generation`)
            return await generateSpeech(model, params.text, params.options, abortSignal ?? new AbortController().signal)
          } finally {
            cleanup()
          }
        }
      })
    },

    async transcribe(plan, input) {
      const { intent, traceContext, audio, options, abortSignal } = input
      return executeValueWithFailover({
        plan,
        payload: { audio, options },
        options: {
          cooldownStore,
          affinityStore,
          now: host.now,
          resolveRouteIntent: { modalityEndpoint: ENDPOINT_TYPE.OPENAI_AUDIO_TRANSCRIPTION, ...intent }
        },
        invoke: async (candidate, route, params, attemptIndex) => {
          const { executor, cleanup } = await buildAttemptExecutor(candidate, route, attemptIndex, {
            traceContext
          })
          try {
            const model = executor.provider.transcriptionModel?.(route.wireModelId)
            if (!model) throw new Error(`Provider "${route.adapterId}" does not support audio transcription`)
            return await transcribe(model, params.audio, params.options, abortSignal ?? new AbortController().signal)
          } finally {
            cleanup()
          }
        }
      })
    },

    async listModels(provider, abortSignal, options) {
      return listPortableModels(
        provider,
        {
          fetch: (input, init) => baseFetch(input, { ...init, cache: 'no-store' }),
          logger,
          isCanonicalProvider: host.isCanonicalProvider,
          ...host.listModelsHost
        },
        abortSignal,
        options
      )
    }
  }
}
