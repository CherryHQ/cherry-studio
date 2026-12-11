import type { ModelRuntimeHost } from '../../host'
import { type ExtensionRegistry, extensionRegistry } from '../extensions/ExtensionRegistry'
import type { CoreProviderSettingsMap, StringKeys } from '../extensions/types'
import type { AiPlugin } from '../plugins'
import { RuntimeExecutor } from './executor'

export { RuntimeExecutor } from './executor'
export { PluginEngine } from './pluginEngine'
export type {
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
export { generateSpeech, transcribe } from './voice'
export type { SpeechOptions, SpeechResult, TranscriptionOptions, TranscriptionResult } from './voice'

export async function createExecutorForRegistry<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(
  registry: Pick<ExtensionRegistry, 'has' | 'createProvider' | 'getModelResolver'> &
    Partial<Pick<ExtensionRegistry, 'resolveToolCapability'>>,
  providerId: T,
  options: TSettingsMap[T],
  plugins?: AiPlugin[],
  host?: ModelRuntimeHost
): Promise<RuntimeExecutor<TSettingsMap, T>> {
  if (!registry.has(providerId)) {
    throw new Error(`Provider extension "${providerId}" not registered`)
  }

  const provider = await registry.createProvider(providerId, options || {})
  const resolver = registry.getModelResolver(providerId)
  const modelResolver = resolver ? (modelId: string) => resolver(provider, modelId) : undefined
  const scopedRegistry = registry.resolveToolCapability
    ? { resolveToolCapability: registry.resolveToolCapability.bind(registry) }
    : undefined

  return RuntimeExecutor.create<TSettingsMap, T>(
    providerId,
    provider,
    options,
    plugins,
    modelResolver,
    host,
    scopedRegistry
  )
}

export async function createExecutor<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(
  providerId: T,
  options: TSettingsMap[T],
  plugins?: AiPlugin[],
  host?: ModelRuntimeHost
): Promise<RuntimeExecutor<TSettingsMap, T>> {
  return createExecutorForRegistry<TSettingsMap, T>(extensionRegistry, providerId, options, plugins, host)
}

export async function resolveLanguageModel<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(providerId: T, options: TSettingsMap[T], modelId: string, plugins?: AiPlugin[], host?: ModelRuntimeHost) {
  const executor = await createExecutor<TSettingsMap, T>(providerId, options, plugins, host)
  return executor.resolveLanguageModel(modelId)
}

export async function streamText<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(
  providerId: T,
  options: TSettingsMap[T],
  params: Parameters<RuntimeExecutor<TSettingsMap, T>['streamText']>[0],
  plugins?: AiPlugin[],
  host?: ModelRuntimeHost
): Promise<ReturnType<RuntimeExecutor<TSettingsMap, T>['streamText']>> {
  const executor = await createExecutor<TSettingsMap, T>(providerId, options, plugins, host)
  return executor.streamText(params)
}

export async function generateText<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(
  providerId: T,
  options: TSettingsMap[T],
  params: Parameters<RuntimeExecutor<TSettingsMap, T>['generateText']>[0],
  plugins?: AiPlugin[],
  host?: ModelRuntimeHost
): Promise<ReturnType<RuntimeExecutor<TSettingsMap, T>['generateText']>> {
  const executor = await createExecutor<TSettingsMap, T>(providerId, options, plugins, host)
  return executor.generateText(params)
}

export async function generateImage<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(
  providerId: T,
  options: TSettingsMap[T],
  params: Parameters<RuntimeExecutor<TSettingsMap, T>['generateImage']>[0],
  plugins?: AiPlugin[],
  host?: ModelRuntimeHost
): Promise<ReturnType<RuntimeExecutor<TSettingsMap, T>['generateImage']>> {
  const executor = await createExecutor<TSettingsMap, T>(providerId, options, plugins, host)
  return executor.generateImage(params)
}

export async function embedMany<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(
  providerId: T,
  options: TSettingsMap[T],
  params: Parameters<RuntimeExecutor<TSettingsMap, T>['embedMany']>[0],
  plugins?: AiPlugin[],
  host?: ModelRuntimeHost
): Promise<ReturnType<RuntimeExecutor<TSettingsMap, T>['embedMany']>> {
  const executor = await createExecutor<TSettingsMap, T>(providerId, options, plugins, host)
  return executor.embedMany(params)
}

export async function rerank<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(
  providerId: T,
  options: TSettingsMap[T],
  params: Parameters<RuntimeExecutor<TSettingsMap, T>['rerank']>[0],
  plugins?: AiPlugin[],
  host?: ModelRuntimeHost
): Promise<ReturnType<RuntimeExecutor<TSettingsMap, T>['rerank']>> {
  const executor = await createExecutor<TSettingsMap, T>(providerId, options, plugins, host)
  return executor.rerank(params)
}

export async function createOpenAICompatibleExecutor(
  options: CoreProviderSettingsMap['openai-compatible'],
  plugins?: AiPlugin[],
  host?: ModelRuntimeHost
): Promise<RuntimeExecutor<CoreProviderSettingsMap, 'openai-compatible'>> {
  const provider = await extensionRegistry.createProvider('openai-compatible', options)
  return RuntimeExecutor.createOpenAICompatible(provider, options, plugins, host)
}
