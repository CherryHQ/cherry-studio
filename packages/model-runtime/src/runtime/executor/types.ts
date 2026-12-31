import type {
  EmbeddingModelV3,
  ImageModelV3,
  ImageModelV3ProviderMetadata,
  JSONObject,
  ProviderV3,
  RerankingModelV3
} from '@ai-sdk/provider'
import type { embedMany, Experimental_DownloadFunction, generateImage, generateText, rerank, streamText } from 'ai'

import type { ModelRuntimeHost } from '../../host'
import type { ExtensionRegistry } from '../extensions/ExtensionRegistry'
import type { CoreProviderSettingsMap, StringKeys } from '../extensions/types'
import type { AiPlugin } from '../plugins'

export type RuntimeProviderCallEvent =
  | {
      modality: 'embedding'
      requestId: string
      providerId: string
      modelId: string
      usage?: { tokens: number }
      metrics: { timeCompletionMs: number }
      completedAt: number
    }
  | {
      modality: 'image'
      requestId: string
      providerId: string
      modelId: string
      imageCount: number
      usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }
      providerMetadata?: ImageModelV3ProviderMetadata
      metrics: { timeCompletionMs: number }
      completedAt: number
    }
  | {
      modality: 'rerank'
      requestId: string
      providerId: string
      modelId: string
      metrics: { timeCompletionMs: number }
      completedAt: number
    }

export type RuntimeProviderCallHandler = (event: RuntimeProviderCallEvent) => void

export interface RuntimeConfig<
  TSettingsMap extends Record<string, any> = CoreProviderSettingsMap,
  T extends StringKeys<TSettingsMap> = StringKeys<TSettingsMap>
> {
  providerId: T
  provider: ProviderV3
  providerSettings: TSettingsMap[T]
  plugins?: AiPlugin[]
  modelResolver?: (modelId: string) => any
  host?: ModelRuntimeHost
  extensionRegistry?: Pick<ExtensionRegistry, 'resolveToolCapability'>
}

export type generateImageParams = Omit<Parameters<typeof generateImage>[0], 'model'> & {
  model: string | ImageModelV3
  experimental_download?: Experimental_DownloadFunction
  onProviderCall?: RuntimeProviderCallHandler
  onProviderCallStart?: () => RuntimeProviderCallHandler
}
export type generateImageResult = Awaited<ReturnType<typeof generateImage>>
export type generateTextParams = Parameters<typeof generateText>[0]
export type streamTextParams = Parameters<typeof streamText>[0]

export type EmbedManyParams = Omit<Parameters<typeof embedMany>[0], 'model'> & {
  model: string | EmbeddingModelV3
  onProviderCall?: RuntimeProviderCallHandler
  onProviderCallStart?: () => RuntimeProviderCallHandler
}
export type EmbedManyResult = Awaited<ReturnType<typeof embedMany>>

export type RerankParams<VALUE extends JSONObject | string = string> = Omit<
  Parameters<typeof rerank<VALUE>>[0],
  'model'
> & {
  model: string | RerankingModelV3
  onProviderCall?: RuntimeProviderCallHandler
  onProviderCallStart?: () => RuntimeProviderCallHandler
}
export type RerankResult<VALUE extends JSONObject | string = string> = Awaited<ReturnType<typeof rerank<VALUE>>>
