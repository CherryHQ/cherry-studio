/**
 * 运行时执行器
 * 专注于插件化的AI调用处理
 */
import type { ImageModelV3, JSONObject, LanguageModelV3, ProviderV3, RerankingModelV3 } from '@ai-sdk/provider'
import type { ImageModel, LanguageModel } from 'ai'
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

import { isV3Model } from '../models/utils'
import { type AiPlugin, definePlugin } from '../plugins'
import type { CoreProviderSettingsMap, StringKeys } from '../providers/types'
import { ImageGenerationError, ImageModelResolutionError } from './errors'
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
  private registry: ReturnType<typeof createProviderRegistry<Record<string, ProviderV3>, ':'>>
  private readonly resolveModelPlugin: AiPlugin
  private readonly resolveImageModelPlugin: AiPlugin

  constructor(config: RuntimeConfig<TSettingsMap, T>) {
    this.config = config
    // 创建插件客户端
    this.pluginEngine = new PluginEngine(config.providerId, config.plugins || [])
    this.resolveModelPlugin = definePlugin({
      name: '_internal_resolveModel',
      enforce: 'post',
      // 仅负责解析 modelId → model 对象，middleware 由 pluginEngine 统一应用
      resolveModel: (modelId: string) => this.resolveModel(modelId)
    })
    this.resolveImageModelPlugin = definePlugin({
      name: '_internal_resolveImageModel',
      enforce: 'post',
      resolveModel: (modelId: string) => this.resolveImageModel(modelId)
    })

    // Some v3 providers (e.g., @openrouter/ai-sdk-provider) expose textEmbeddingModel
    // but not embeddingModel. Patch for AI SDK registry compatibility.
    const provider = config.provider

    if (!provider.embeddingModel && provider.textEmbeddingModel) {
      provider.embeddingModel = (modelId: string) => provider.textEmbeddingModel!(modelId)
    }

    this.registry = createProviderRegistry({
      [config.providerId]: provider
    })
  }

  // === 高阶重载：直接使用模型 ===

  /**
   * 流式文本生成
   * @param wrapModel 在 provider 中间件之后应用的最外层模型包装器。
   */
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

  // === 其他方法的重载 ===

  /**
   * 生成文本
   * @param wrapModel 在 provider 中间件之后应用的最外层模型包装器。
   */
  async generateText(params: generateTextParams, wrapModel?: ModelWrapper): Promise<ReturnType<typeof _generateText>> {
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

  /**
   * 生成图像
   */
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
                  // SAFETY: The SDK adapts V2 images by changing only the version; this wrapper supplies v3 and preserves receiver calls.
                  // This observer reads shared modelId/images and optional usage, without claiming support for V3-only image features.
                  model: resolvedModel as ImageModelV3,
                  middleware: {
                    specificationVersion: 'v3',
                    wrapGenerate: async ({ doGenerate, model: activeModel }) => {
                      const handler = startProviderCall(onProviderCallStart, onProviderCall)
                      const startedAt = performance.now()
                      const result = await doGenerate()

                      const event: Omit<
                        Extract<RuntimeProviderCallEvent, { modality: 'image' }>,
                        'metrics' | 'completedAt'
                      > = {
                        modality: 'image',
                        requestId: `ai-core:image:${crypto.randomUUID()}`,
                        providerId: this.config.providerId,
                        modelId: activeModel.modelId,
                        imageCount: result.images.length
                      }

                      if (result.usage) event.usage = result.usage
                      emitProviderCall(handler, {
                        ...event,
                        metrics: { timeCompletionMs: Math.max(0, Math.round(performance.now() - startedAt)) },
                        completedAt: Date.now()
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

  /**
   * 批量嵌入文本
   */
  async embedMany(params: EmbedManyParams): Promise<EmbedManyResult> {
    const { model: modelOrId, onProviderCall, onProviderCallStart, ...options } = params

    // 解析 embedding 模型
    const embeddingModel =
      typeof modelOrId === 'string'
        ? this.registry.embeddingModel<string>(`${this.config.providerId}:${modelOrId}`)
        : modelOrId

    const observedModel =
      onProviderCall || onProviderCallStart
        ? wrapEmbeddingModel({
            model: embeddingModel,
            middleware: {
              specificationVersion: 'v3',
              wrapEmbed: async ({ doEmbed, model }) => {
                const handler = startProviderCall(onProviderCallStart, onProviderCall)
                const startedAt = performance.now()
                const result = await doEmbed()

                const event: Omit<
                  Extract<RuntimeProviderCallEvent, { modality: 'embedding' }>,
                  'metrics' | 'completedAt'
                > = {
                  modality: 'embedding',
                  requestId: `ai-core:embedding:${crypto.randomUUID()}`,
                  providerId: this.config.providerId,
                  modelId: model.modelId
                }

                if (result.usage) event.usage = result.usage
                emitProviderCall(handler, {
                  ...event,
                  metrics: { timeCompletionMs: Math.max(0, Math.round(performance.now() - startedAt)) },
                  completedAt: Date.now()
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
        ? this.registry.rerankingModel<string>(`${this.config.providerId}:${modelOrId}`)
        : modelOrId

    const observedModel: RerankingModelV3 =
      onProviderCall || onProviderCallStart
        ? {
            specificationVersion: rerankingModel.specificationVersion,
            provider: rerankingModel.provider,
            modelId: rerankingModel.modelId,
            doRerank: async (callOptions) => {
              const handler = startProviderCall(onProviderCallStart, onProviderCall)
              const startedAt = performance.now()
              const result = await rerankingModel.doRerank(callOptions)
              emitProviderCall(handler, {
                modality: 'rerank',
                requestId: `ai-core:rerank:${crypto.randomUUID()}`,
                providerId: this.config.providerId,
                modelId: rerankingModel.modelId,
                metrics: { timeCompletionMs: Math.max(0, Math.round(performance.now() - startedAt)) },
                completedAt: Date.now()
              })

              return result
            }
          }
        : rerankingModel

    return _rerank<VALUE>({ model: observedModel, ...options })
  }

  // === 辅助方法 ===

  /**
   * Resolve a model id to a `LanguageModelV3` instance using this
   * executor's configured provider + registry.
   *
   * Single source of truth for model resolution: respects the optional
   * `modelResolver` (xAI responses, OpenAI chat, etc.) and falls back
   * to `registry.languageModel('${providerId}:${modelId}')`. Both the
   * agent path (via internal `resolveModel` → `streamText`) and external
   * callers that need a bare `LanguageModelV3` (e.g. context-build's
   * compression model) go through this method, so the resolution logic
   * never forks.
   */
  public async languageModel(modelId: string): Promise<LanguageModelV3> {
    if (this.config.modelResolver) {
      return this.config.modelResolver(modelId)
    }

    return this.registry.languageModel<string>(`${this.config.providerId}:${modelId}`)
  }

  /**
   * Resolve a model id through the plugin chain: `configureContext` middleware
   * contributed by this executor's plugins is applied to the returned model.
   * Use `languageModel()` instead when the bare provider model is wanted.
   */
  public resolveLanguageModel(modelId: string): Promise<LanguageModelV3> {
    return this.pluginEngine.resolveModel(modelId, [this.resolveModelPlugin])
  }

  private wrapModel(model: LanguageModel, wrapModel?: ModelWrapper): LanguageModel {
    if (!wrapModel) return model
    if (!isV3Model(model)) throw new Error('Model wrapper requires a V3 language model')
    return wrapModel(model)
  }

  /**
   * 解析模型：将字符串 modelId 解析为 model 对象
   *
   * 对于有 modelResolver 的配置（如 xAI responses, OpenAI chat），
   * 使用 resolver 函数解析模型，而不是通过 registry.languageModel()。
   * resolver 在 extension 声明处类型安全地捕获了具体 provider 方法。
   */
  private async resolveModel(modelOrId: LanguageModel): Promise<LanguageModelV3> {
    if (typeof modelOrId === 'string') {
      return this.languageModel(modelOrId)
    } else {
      if (!isV3Model(modelOrId)) {
        throw new Error(
          `Model must be V3. Provider "${this.config.providerId}" returned a V2 model. ` +
            'All providers should be wrapped with wrapProvider to return V3 models.'
        )
      }

      return modelOrId
    }
  }

  /**
   * 解析图像模型：如果是字符串则创建图像模型，如果是模型则直接返回
   */
  private async resolveImageModel(modelOrId: ImageModel): Promise<Exclude<ImageModel, string>> {
    try {
      if (typeof modelOrId === 'string') {
        return this.registry.imageModel<string>(`${this.config.providerId}:${modelOrId}`)
      } else {
        return modelOrId
      }
    } catch (error) {
      throw new ImageModelResolutionError(
        typeof modelOrId === 'string' ? modelOrId : modelOrId.modelId,
        this.config.providerId,
        error instanceof Error ? error : undefined
      )
    }
  }

  // === 静态工厂方法 ===

  /**
   * 创建执行器 - 支持已知provider的类型安全
   */
  static create<
    TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
    T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
  >(
    providerId: T,
    provider: ProviderV3,
    options: TSettingsMap[T],
    plugins?: AiPlugin[],
    modelResolver?: (modelId: string) => any
  ): RuntimeExecutor<TSettingsMap, T> {
    return new RuntimeExecutor<TSettingsMap, T>({
      providerId,
      provider,
      providerSettings: options,
      plugins,
      modelResolver
    })
  }

  /**
   * 创建OpenAI Compatible执行器
   * ✅ Now accepts provider instance directly
   */
  static createOpenAICompatible(
    provider: ProviderV3, // ✅ Accept provider instance
    options: CoreProviderSettingsMap['openai-compatible'],
    plugins: AiPlugin[] = []
  ): RuntimeExecutor<CoreProviderSettingsMap, 'openai-compatible'> {
    return new RuntimeExecutor<CoreProviderSettingsMap, 'openai-compatible'>({
      providerId: 'openai-compatible',
      provider, // ✅ Pass provider to config
      providerSettings: options,
      plugins
    })
  }
}
