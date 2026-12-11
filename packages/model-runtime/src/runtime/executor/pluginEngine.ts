/* oxlint-disable @eslint-react/naming-convention-context-name */
import type { ImageModelV3, LanguageModelV3 } from '@ai-sdk/provider'
import type { generateImage, LanguageModel } from 'ai'
import { wrapLanguageModel } from 'ai'

import type { ExtensionRegistry } from '../extensions/ExtensionRegistry'
import type { RegisteredProviderId } from '../extensions/types'
import { isV3Model } from '../modelGuards'
import {
  type AiPlugin,
  type AiRequestContext,
  createContext,
  type GenerateTextParams,
  type GenerateTextResult,
  PluginManager,
  type StreamTextParams,
  type StreamTextResult
} from '../plugins'
import { ModelResolutionError, RecursiveDepthError } from '../runtimeErrors'

export class PluginEngine<T extends string = RegisteredProviderId> {
  private basePlugins: AiPlugin<any, any>[] = []

  constructor(
    private readonly providerId: T,
    plugins: AiPlugin[] = [],
    private readonly extensionRegistry?: Pick<ExtensionRegistry, 'resolveToolCapability'>
  ) {
    this.basePlugins = [...plugins]
  }

  use(plugin: AiPlugin): this {
    this.basePlugins.push(plugin)
    return this
  }

  usePlugins(plugins: AiPlugin[]): this {
    this.basePlugins.push(...plugins)
    return this
  }

  removePlugin(pluginName: string): this {
    this.basePlugins = this.basePlugins.filter((p) => p.name !== pluginName)
    return this
  }

  getPluginStats() {
    const tempManager = new PluginManager(this.basePlugins)
    return tempManager.getStats()
  }

  getPlugins() {
    return [...this.basePlugins]
  }

  private createManager<TParams = any, TResult = any>(requestPlugins: AiPlugin<any, any>[]) {
    const plugins = [...this.basePlugins, ...requestPlugins] as AiPlugin<TParams, TResult>[]
    return new PluginManager<TParams, TResult>(plugins)
  }

  async transformAgentSettings<TSettings extends Record<string, any>>(
    model: LanguageModel,
    settings: TSettings
  ): Promise<TSettings> {
    const context = createContext<T, TSettings>(this.providerId, model, settings, this.extensionRegistry)
    const manager = new PluginManager<TSettings>(this.basePlugins as AiPlugin<TSettings>[])
    return manager.executeTransformParams(settings, context)
  }

  async resolveModel(modelId: string, requestPlugins: AiPlugin<any, any>[] = []): Promise<LanguageModelV3> {
    const context = createContext(this.providerId, modelId, {}, this.extensionRegistry)
    const manager = this.createManager(requestPlugins)

    await manager.executeConfigureContext(context)

    const resolved = await manager.executeFirst<LanguageModel>('resolveModel', modelId, context)
    if (!resolved) {
      throw new ModelResolutionError(modelId, this.providerId)
    }
    if (!isV3Model(resolved)) {
      throw new ModelResolutionError(
        modelId,
        this.providerId,
        new Error(`Provider "${this.providerId}" resolved a non-V3 language model`)
      )
    }

    if (context.middlewares && context.middlewares.length > 0) {
      return wrapLanguageModel({
        model: resolved,
        middleware: context.middlewares
      })
    }

    return resolved
  }

  async executeWithPlugins<TParams extends GenerateTextParams, TResult extends GenerateTextResult>(
    methodName: string,
    params: TParams,
    executor: (model: LanguageModel, transformedParams: TParams) => TResult,
    _context?: AiRequestContext<TParams, TResult>,
    requestPlugins: AiPlugin<any, any>[] = []
  ): Promise<TResult> {
    let resolvedModel: LanguageModel | undefined
    let modelId: string
    const { model } = params
    if (typeof model === 'string') {
      modelId = model
    } else {
      resolvedModel = model
      modelId = model.modelId
    }

    const context = _context ?? createContext(this.providerId, model, params, this.extensionRegistry)
    if (_context && !_context.extensionRegistry && this.extensionRegistry) {
      _context.extensionRegistry = this.extensionRegistry
    }
    const manager = this.createManager<TParams, TResult>(requestPlugins)

    context.recursiveCall = async <R = TResult>(newParams: Partial<TParams>): Promise<R> => {
      if (context.recursiveDepth >= context.maxRecursiveDepth) {
        throw new RecursiveDepthError(context.requestId, context.recursiveDepth, context.maxRecursiveDepth)
      }

      const previousDepth = context.recursiveDepth
      const wasRecursive = context.isRecursiveCall

      try {
        context.recursiveDepth = previousDepth + 1
        context.isRecursiveCall = true

        return (await this.executeWithPlugins(
          methodName,
          { ...params, ...newParams },
          executor,
          context,
          requestPlugins
        )) as unknown as R
      } finally {
        context.recursiveDepth = previousDepth
        context.isRecursiveCall = wasRecursive
      }
    }

    try {
      await manager.executeConfigureContext(context)
      await manager.executeParallel('onRequestStart', context)

      if (typeof model === 'string') {
        const resolved = await manager.executeFirst<LanguageModel>('resolveModel', modelId, context)
        if (!resolved) {
          throw new ModelResolutionError(modelId, this.providerId)
        }
        resolvedModel = resolved
        context.model = resolvedModel
      }

      if (!resolvedModel) {
        throw new ModelResolutionError(modelId, this.providerId)
      }

      if (context.middlewares && context.middlewares.length > 0) {
        resolvedModel = wrapLanguageModel({
          model: resolvedModel as LanguageModelV3,
          middleware: context.middlewares
        })
      }

      const transformedParams = await manager.executeTransformParams(params, context)
      const result = await executor(resolvedModel, transformedParams)
      const transformedResult = await manager.executeTransformResult(result, context)

      await manager.executeParallel('onRequestEnd', context, transformedResult)
      return transformedResult
    } catch (error) {
      await manager.executeParallel('onError', context, undefined, error as Error)
      throw error
    }
  }

  async executeImageWithPlugins<
    TParams extends Omit<Parameters<typeof generateImage>[0], 'model'> & { model: string | ImageModelV3 },
    TResult extends ReturnType<typeof generateImage>
  >(
    methodName: string,
    params: TParams,
    executor: (model: ImageModelV3, transformedParams: TParams) => TResult,
    _context?: AiRequestContext<TParams, TResult>,
    requestPlugins: AiPlugin<any, any>[] = []
  ): Promise<TResult> {
    let resolvedModel: ImageModelV3 | undefined
    let modelId: string
    const { model } = params
    if (typeof model === 'string') {
      modelId = model
    } else {
      resolvedModel = model
      modelId = model.modelId
    }

    const context = _context ?? createContext(this.providerId, model, params, this.extensionRegistry)
    if (_context && !_context.extensionRegistry && this.extensionRegistry) {
      _context.extensionRegistry = this.extensionRegistry
    }
    const manager = this.createManager<TParams, TResult>(requestPlugins)

    context.recursiveCall = async <R = TResult>(newParams: Partial<TParams>): Promise<R> => {
      if (context.recursiveDepth >= context.maxRecursiveDepth) {
        throw new RecursiveDepthError(context.requestId, context.recursiveDepth, context.maxRecursiveDepth)
      }

      const previousDepth = context.recursiveDepth
      const wasRecursive = context.isRecursiveCall

      try {
        context.recursiveDepth = previousDepth + 1
        context.isRecursiveCall = true

        return (await this.executeImageWithPlugins(
          methodName,
          { ...params, ...newParams },
          executor,
          context,
          requestPlugins
        )) as unknown as R
      } finally {
        context.recursiveDepth = previousDepth
        context.isRecursiveCall = wasRecursive
      }
    }

    try {
      await manager.executeConfigureContext(context)
      await manager.executeParallel('onRequestStart', context)

      if (typeof model === 'string') {
        const resolved = await manager.executeFirst<ImageModelV3>('resolveModel', modelId, context)
        if (!resolved) {
          throw new ModelResolutionError(modelId, this.providerId)
        }
        resolvedModel = resolved
        context.model = resolvedModel
      }

      if (!resolvedModel) {
        throw new ModelResolutionError(modelId, this.providerId)
      }

      const transformedParams = await manager.executeTransformParams(params, context)
      const result = await executor(resolvedModel, transformedParams)
      const transformedResult = await manager.executeTransformResult(result, context)

      await manager.executeParallel('onRequestEnd', context, transformedResult)
      return transformedResult
    } catch (error) {
      await manager.executeParallel('onError', context, undefined, error as Error)
      throw error
    }
  }

  async executeStreamWithPlugins<TParams extends StreamTextParams, TResult extends StreamTextResult>(
    methodName: string,
    params: TParams,
    executor: (model: LanguageModel, transformedParams: TParams, streamTransforms: any[]) => TResult,
    _context?: AiRequestContext<TParams, TResult>,
    requestPlugins: AiPlugin<any, any>[] = []
  ): Promise<TResult> {
    let resolvedModel: LanguageModel | undefined
    let modelId: string
    const { model } = params
    if (typeof model === 'string') {
      modelId = model
    } else {
      resolvedModel = model
      modelId = model.modelId
    }

    const context = _context ?? createContext(this.providerId, model, params, this.extensionRegistry)
    if (_context && !_context.extensionRegistry && this.extensionRegistry) {
      _context.extensionRegistry = this.extensionRegistry
    }
    const manager = this.createManager<TParams, TResult>(requestPlugins)

    context.recursiveCall = async <R = TResult>(newParams: Partial<TParams>): Promise<R> => {
      if (context.recursiveDepth >= context.maxRecursiveDepth) {
        throw new RecursiveDepthError(context.requestId, context.recursiveDepth, context.maxRecursiveDepth)
      }

      const previousDepth = context.recursiveDepth
      const wasRecursive = context.isRecursiveCall

      try {
        context.recursiveDepth = previousDepth + 1
        context.isRecursiveCall = true

        return (await this.executeStreamWithPlugins(
          methodName,
          { ...params, ...newParams },
          executor,
          context,
          requestPlugins
        )) as unknown as R
      } finally {
        context.recursiveDepth = previousDepth
        context.isRecursiveCall = wasRecursive
      }
    }

    try {
      await manager.executeConfigureContext(context)
      await manager.executeParallel('onRequestStart', context)

      if (typeof model === 'string') {
        const resolved = await manager.executeFirst<LanguageModel>('resolveModel', modelId, context)
        if (!resolved) {
          throw new ModelResolutionError(modelId, this.providerId)
        }
        resolvedModel = resolved
        context.model = resolvedModel
      }

      if (!resolvedModel) {
        throw new ModelResolutionError(modelId, this.providerId)
      }

      if (context.middlewares && context.middlewares.length > 0) {
        if (typeof resolvedModel === 'string') {
          throw new Error(`Model must be resolved before applying middlewares, got string: ${resolvedModel}`)
        }
        resolvedModel = wrapLanguageModel({
          model: resolvedModel as LanguageModelV3,
          middleware: context.middlewares
        })
      }

      const transformedParams = await manager.executeTransformParams(params, context)
      const streamTransforms = manager.collectStreamTransforms(transformedParams, context)
      const result = executor(resolvedModel, transformedParams, streamTransforms)
      const transformedResult = await manager.executeTransformResult(result, context)

      await manager.executeParallel('onRequestEnd', context, transformedResult)
      return transformedResult
    } catch (error) {
      await manager.executeParallel('onError', context, undefined, error as Error)
      throw error
    }
  }
}
