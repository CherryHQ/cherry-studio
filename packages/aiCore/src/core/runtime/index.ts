import { createExecutorForRegistry, RuntimeExecutor } from '@cherrystudio/model-runtime/runtime'

import type { AiPlugin } from '../plugins'
import { extensionRegistry } from '../providers'
import type { CoreProviderSettingsMap, StringKeys } from '../providers/types'

export {
  generateSpeech,
  PluginEngine,
  RuntimeExecutor,
  transcribe,
  type EmbedManyParams,
  type EmbedManyResult,
  type RerankParams,
  type RerankResult,
  type RuntimeConfig,
  type RuntimeProviderCallEvent,
  type RuntimeProviderCallHandler,
  type SpeechOptions,
  type SpeechResult,
  type TranscriptionOptions,
  type TranscriptionResult
} from '@cherrystudio/model-runtime/runtime'

export async function createExecutor<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(providerId: T, options: TSettingsMap[T], plugins?: AiPlugin[]): Promise<RuntimeExecutor<TSettingsMap, T>> {
  return createExecutorForRegistry<TSettingsMap, T>(extensionRegistry, providerId, options, plugins)
}

export async function resolveLanguageModel<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(providerId: T, options: TSettingsMap[T], modelId: string, plugins?: AiPlugin[]) {
  const executor = await createExecutor<TSettingsMap, T>(providerId, options, plugins)
  return executor.resolveLanguageModel(modelId)
}

export async function streamText<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(
  providerId: T,
  options: TSettingsMap[T],
  params: Parameters<RuntimeExecutor<TSettingsMap, T>['streamText']>[0],
  plugins?: AiPlugin[]
): Promise<ReturnType<RuntimeExecutor<TSettingsMap, T>['streamText']>> {
  const executor = await createExecutor<TSettingsMap, T>(providerId, options, plugins)
  return executor.streamText(params)
}

export async function generateText<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(
  providerId: T,
  options: TSettingsMap[T],
  params: Parameters<RuntimeExecutor<TSettingsMap, T>['generateText']>[0],
  plugins?: AiPlugin[]
): Promise<ReturnType<RuntimeExecutor<TSettingsMap, T>['generateText']>> {
  const executor = await createExecutor<TSettingsMap, T>(providerId, options, plugins)
  return executor.generateText(params)
}

export async function generateImage<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(
  providerId: T,
  options: TSettingsMap[T],
  params: Parameters<RuntimeExecutor<TSettingsMap, T>['generateImage']>[0],
  plugins?: AiPlugin[]
): Promise<ReturnType<RuntimeExecutor<TSettingsMap, T>['generateImage']>> {
  const executor = await createExecutor<TSettingsMap, T>(providerId, options, plugins)
  return executor.generateImage(params)
}

export async function embedMany<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(
  providerId: T,
  options: TSettingsMap[T],
  params: Parameters<RuntimeExecutor<TSettingsMap, T>['embedMany']>[0],
  plugins?: AiPlugin[]
): Promise<ReturnType<RuntimeExecutor<TSettingsMap, T>['embedMany']>> {
  const executor = await createExecutor<TSettingsMap, T>(providerId, options, plugins)
  return executor.embedMany(params)
}

export async function rerank<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
>(
  providerId: T,
  options: TSettingsMap[T],
  params: Parameters<RuntimeExecutor<TSettingsMap, T>['rerank']>[0],
  plugins?: AiPlugin[]
): Promise<ReturnType<RuntimeExecutor<TSettingsMap, T>['rerank']>> {
  const executor = await createExecutor<TSettingsMap, T>(providerId, options, plugins)
  return executor.rerank(params)
}

export async function createOpenAICompatibleExecutor(
  options: CoreProviderSettingsMap['openai-compatible'],
  plugins?: AiPlugin[]
): Promise<RuntimeExecutor<CoreProviderSettingsMap, 'openai-compatible'>> {
  const provider = await extensionRegistry.createProvider('openai-compatible', options)
  return RuntimeExecutor.createOpenAICompatible(provider, options, plugins)
}

export { createAgent, type CreateAgentOptions } from '../agents'
