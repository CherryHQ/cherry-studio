import type { ImageModelV3, JSONObject, LanguageModelV3, ProviderV3, RerankingModelV3 } from '@ai-sdk/provider'
import type { LanguageModel } from 'ai'
import {
  createProviderRegistry,
  embedMany as _embedMany,
  generateImage as _generateImage,
  generateText as _generateText,
  rerank as _rerank,
  streamText as _streamText,
  wrapEmbeddingModel,
  wrapImageModel
} from 'ai'

import type { ModelRuntimeHost } from '../../host'
import type { ExtensionRegistry } from '../extensions/ExtensionRegistry'
import type { CoreProviderSettingsMap, StringKeys } from '../extensions/types'
import { isV3Model } from '../modelGuards'
import { type AiPlugin, definePlugin } from '../plugins'
import { ImageGenerationError, ImageModelResolutionError } from '../runtimeErrors'
import { PluginEngine } from './pluginEngine'
import type {
  EmbedManyParams,
  EmbedManyResult,
  generateImageParams,
  generateImageResult,
  generateTextParams,
  RerankParams,
  RerankResult,
  RuntimeConfig,
  RuntimeProviderCallEvent,
  RuntimeProviderCallHandler,
  streamTextParams
} from './types'

type ModelWrapper = (model: LanguageModelV3) => LanguageModelV3

function createFallbackUUID(): string {
  let timestamp = Date.now()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const rand = ((timestamp + Math.random() * 16) % 16) | 0
    timestamp = Math.floor(timestamp / 16)
    return (char === 'x' ? rand : (rand & 0x3) | 0x8).toString(16)
  })
}

function nextRequestUuid(host?: ModelRuntimeHost): string {
  if (host?.randomUUID) return host.randomUUID()
  const webCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (typeof webCrypto?.randomUUID === 'function') {
    return webCrypto.randomUUID()
  }
  return createFallbackUUID()
}

function readPerfNow(host?: ModelRuntimeHost): number {
  if (host?.perfNow) return host.perfNow()
  const perf = (globalThis as { performance?: { now?: () => number } }).performance
  if (typeof perf?.now === 'function') {
    return perf.now()
  }
  return Date.now()
}

function readClockNow(host?: ModelRuntimeHost): number {
  return host?.now ? host.now() : Date.now()
}

function startProviderCall(
  start: (() => RuntimeProviderCallHandler) | undefined,
  fallback: RuntimeProviderCallHandler | undefined
): RuntimeProviderCallHandler | undefined {
  try {
    return start?.() ?? fallback
  } catch {
    return fallback
  }
}

function emitProviderCall(handler: RuntimeProviderCallHandler | undefined, event: RuntimeProviderCallEvent): void {
  try {
    handler?.(event)
  } catch {
    // Usage observation is best-effort and must never change a successful AI result.
  }
}

export class RuntimeExecutor<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
> {
  public pluginEngine: PluginEngine<T>
  private config: RuntimeConfig<TSettingsMap, T>
  private registry: ReturnType<typeof createProviderRegistry>
  private readonly resolveModelPlugin: AiPlugin
  private readonly resolveImageModelPlugin: AiPlugin

  constructor(config: RuntimeConfig<TSettingsMap, T>) {
    this.config = config
    this.pluginEngine = new PluginEngine(config.providerId, config.plugins || [], config.extensionRegistry)
    this.resolveModelPlugin = definePlugin({
      name: '_internal_resolveModel',
      enforce: 'post',
      resolveModel: (modelId: string) => this.resolveModel(modelId)
    })
    this.resolveImageModelPlugin = definePlugin({
      name: '_internal_resolveImageModel',
      enforce: 'post',
      resolveModel: (modelId: string) => this.resolveImageModel(modelId)
    })

    const provider = config.provider
    if (!provider.embeddingModel && provider.textEmbeddingModel) {
      provider.embeddingModel = (modelId: string) => provider.textEmbeddingModel!(modelId)
    }

    this.registry = createProviderRegistry({
      [config.providerId]: provider
    })
  }

  async streamText(params: streamTextParams, wrapModel?: ModelWrapper): Promise<ReturnType<typeof _streamText>> {
    const { model } = params
    const requestPlugins = typeof model === 'string' ? [this.resolveModelPlugin] : []

    return this.pluginEngine.executeStreamWithPlugins(
      'streamText',
      params,
      (resolvedModel, transformedParams, streamTransforms) => {
        const experimental_transform =
          params?.experimental_transform ?? (streamTransforms.length > 0 ? streamTransforms : undefined)

        return _streamText({
          ...transformedParams,
          model: this.wrapModel(resolvedModel, wrapModel),
          experimental_transform
        })
      },
      undefined,
      requestPlugins
    )
  }

  async generateText(
    params: generateTextParams,
    wrapModel?: ModelWrapper
  ): Promise<Awaited<ReturnType<typeof _generateText>>> {
    const { model } = params
    const requestPlugins = typeof model === 'string' ? [this.resolveModelPlugin] : []

    return this.pluginEngine.executeWithPlugins<Parameters<typeof _generateText>[0], ReturnType<typeof _generateText>>(
      'generateText',
      params,
      (resolvedModel, transformedParams) =>
        _generateText({ ...transformedParams, model: this.wrapModel(resolvedModel, wrapModel) }),
      undefined,
      requestPlugins
    )
  }

  async generateImage(params: generateImageParams): Promise<generateImageResult> {
    try {
      const { model, onProviderCall, onProviderCallStart, ...providerParams } = params
      const requestPlugins = typeof model === 'string' ? [this.resolveImageModelPlugin] : []

      return this.pluginEngine.executeImageWithPlugins(
        'generateImage',
        { ...providerParams, model },
        (resolvedModel, transformedParams) => {
          const observedModel =
            onProviderCall || onProviderCallStart
              ? wrapImageModel({
                  model: resolvedModel,
                  middleware: {
                    specificationVersion: 'v3',
                    wrapGenerate: async ({ doGenerate, model: activeModel }) => {
                      const handler = startProviderCall(onProviderCallStart, onProviderCall)
                      const startedAt = readPerfNow(this.config.host)
                      const result = await doGenerate()
                      emitProviderCall(handler, {
                        modality: 'image',
                        requestId: `ai-core:image:${nextRequestUuid(this.config.host)}`,
                        providerId: this.config.providerId,
                        modelId: activeModel.modelId,
                        imageCount: result.images.length,
                        ...(result.usage ? { usage: result.usage } : {}),
                        ...(result.providerMetadata ? { providerMetadata: result.providerMetadata } : {}),
                        metrics: {
                          timeCompletionMs: Math.max(0, Math.round(readPerfNow(this.config.host) - startedAt))
                        },
                        completedAt: readClockNow(this.config.host)
                      })
                      return result
                    }
                  }
                })
              : resolvedModel
          return _generateImage({ ...transformedParams, model: observedModel })
        },
        undefined,
        requestPlugins
      )
    } catch (error) {
      if (error instanceof Error) {
        const modelId = typeof params.model === 'string' ? params.model : params.model.modelId
        throw new ImageGenerationError(
          `Failed to generate image: ${error.message}`,
          this.config.providerId,
          modelId,
          error
        )
      }
      throw error
    }
  }

  async embedMany(params: EmbedManyParams): Promise<EmbedManyResult> {
    const { model: modelOrId, onProviderCall, onProviderCallStart, ...options } = params

    const embeddingModel =
      typeof modelOrId === 'string'
        ? this.registry.embeddingModel(`${this.config.providerId}:${modelOrId}` as `${string}:${string}`)
        : modelOrId

    const observedModel =
      onProviderCall || onProviderCallStart
        ? wrapEmbeddingModel({
            model: embeddingModel,
            middleware: {
              specificationVersion: 'v3',
              wrapEmbed: async ({ doEmbed, model }) => {
                const handler = startProviderCall(onProviderCallStart, onProviderCall)
                const startedAt = readPerfNow(this.config.host)
                const result = await doEmbed()
                emitProviderCall(handler, {
                  modality: 'embedding',
                  requestId: `ai-core:embedding:${nextRequestUuid(this.config.host)}`,
                  providerId: this.config.providerId,
                  modelId: model.modelId,
                  ...(result.usage ? { usage: result.usage } : {}),
                  metrics: {
                    timeCompletionMs: Math.max(0, Math.round(readPerfNow(this.config.host) - startedAt))
                  },
                  completedAt: readClockNow(this.config.host)
                })
                return result
              }
            }
          })
        : embeddingModel

    return _embedMany({
      model: observedModel,
      ...options
    })
  }

  async rerank<VALUE extends JSONObject | string = string>(params: RerankParams<VALUE>): Promise<RerankResult<VALUE>> {
    const { model: modelOrId, onProviderCall, onProviderCallStart, ...options } = params

    const rerankingModel =
      typeof modelOrId === 'string'
        ? this.registry.rerankingModel(`${this.config.providerId}:${modelOrId}` as `${string}:${string}`)
        : modelOrId

    const observedModel: RerankingModelV3 =
      onProviderCall || onProviderCallStart
        ? {
            specificationVersion: rerankingModel.specificationVersion,
            provider: rerankingModel.provider,
            modelId: rerankingModel.modelId,
            doRerank: async (callOptions) => {
              const handler = startProviderCall(onProviderCallStart, onProviderCall)
              const startedAt = readPerfNow(this.config.host)
              const result = await rerankingModel.doRerank(callOptions)
              emitProviderCall(handler, {
                modality: 'rerank',
                requestId: `ai-core:rerank:${nextRequestUuid(this.config.host)}`,
                providerId: this.config.providerId,
                modelId: rerankingModel.modelId,
                metrics: {
                  timeCompletionMs: Math.max(0, Math.round(readPerfNow(this.config.host) - startedAt))
                },
                completedAt: readClockNow(this.config.host)
              })
              return result
            }
          }
        : rerankingModel
    return _rerank<VALUE>({ model: observedModel, ...options })
  }

  public get provider(): ProviderV3 {
    return this.config.provider
  }

  public async languageModel(modelId: string): Promise<LanguageModelV3> {
    if (this.config.modelResolver) {
      return this.config.modelResolver(modelId)
    }
    return this.registry.languageModel(`${this.config.providerId}:${modelId}` as `${string}:${string}`)
  }

  public resolveLanguageModel(modelId: string): Promise<LanguageModelV3> {
    return this.pluginEngine.resolveModel(modelId, [this.resolveModelPlugin])
  }

  private wrapModel(model: LanguageModel, wrapModel?: ModelWrapper): LanguageModel {
    if (!wrapModel) return model
    if (!isV3Model(model)) throw new Error('Model wrapper requires a V3 language model')
    return wrapModel(model)
  }

  private async resolveModel(modelOrId: LanguageModel): Promise<LanguageModelV3> {
    if (typeof modelOrId === 'string') {
      return this.languageModel(modelOrId)
    }
    if (!isV3Model(modelOrId)) {
      throw new Error(
        `Model must be V3. Provider "${this.config.providerId}" returned a V2 model. ` +
          'All providers should be wrapped with wrapProvider to return V3 models.'
      )
    }
    return modelOrId
  }

  private async resolveImageModel(modelOrId: ImageModelV3 | string): Promise<ImageModelV3> {
    try {
      if (typeof modelOrId === 'string') {
        return this.registry.imageModel(`${this.config.providerId}:${modelOrId}` as `${string}:${string}`)
      }
      return modelOrId
    } catch (error) {
      throw new ImageModelResolutionError(
        typeof modelOrId === 'string' ? modelOrId : modelOrId.modelId,
        this.config.providerId,
        error instanceof Error ? error : undefined
      )
    }
  }

  static create<
    TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
    T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
  >(
    providerId: T,
    provider: ProviderV3,
    options: TSettingsMap[T],
    plugins?: AiPlugin[],
    modelResolver?: (modelId: string) => any,
    host?: ModelRuntimeHost,
    extensionRegistry?: Pick<ExtensionRegistry, 'resolveToolCapability'>
  ): RuntimeExecutor<TSettingsMap, T> {
    return new RuntimeExecutor<TSettingsMap, T>({
      providerId,
      provider,
      providerSettings: options,
      plugins,
      modelResolver,
      host,
      extensionRegistry
    })
  }

  static createOpenAICompatible(
    provider: ProviderV3,
    options: CoreProviderSettingsMap['openai-compatible'],
    plugins: AiPlugin[] = [],
    host?: ModelRuntimeHost
  ): RuntimeExecutor<CoreProviderSettingsMap, 'openai-compatible'> {
    return new RuntimeExecutor<CoreProviderSettingsMap, 'openai-compatible'>({
      providerId: 'openai-compatible',
      provider,
      providerSettings: options,
      plugins,
      host
    })
  }
}
