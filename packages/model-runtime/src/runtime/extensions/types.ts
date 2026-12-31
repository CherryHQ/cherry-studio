import type { ProviderV2, ProviderV3 } from '@ai-sdk/provider'
import type {
  EmbeddingModel,
  EmbeddingModelUsage,
  ImageModel,
  ImageModelUsage,
  LanguageModel,
  LanguageModelUsage,
  SpeechModel,
  TranscriptionModel
} from 'ai'

import type { coreExtensions } from './coreExtensions'
import type { ProviderExtension } from './ProviderExtension'
import type { ToolFactoryMap } from './toolFactory'

export type StringKeys<T> = Extract<keyof T, string>

export type RegisteredProviderId = StringKeys<CoreProviderSettingsMap>

export type ProviderId = RegisteredProviderId | (string & {})

export class ProviderError extends Error {
  constructor(
    message: string,
    public providerId: string,
    public code?: string,
    public cause?: Error
  ) {
    super(message)
    this.name = 'ProviderError'
  }
}

export type AiSdkModel = LanguageModel | ImageModel | EmbeddingModel | TranscriptionModel | SpeechModel
export type AiSdkProvider = ProviderV2 | ProviderV3
export type AiSdkUsage = LanguageModelUsage | ImageModelUsage | EmbeddingModelUsage

export type AiSdkModelType = 'text' | 'image' | 'embedding' | 'transcription' | 'speech'

const METHOD_MAP = {
  text: 'languageModel',
  image: 'imageModel',
  embedding: 'embeddingModel',
  transcription: 'transcriptionModel',
  speech: 'speechModel'
} as const satisfies Record<AiSdkModelType, keyof ProviderV3>

type AiSdkModelReturnMap = {
  text: LanguageModel
  image: ImageModel
  embedding: EmbeddingModel
  transcription: TranscriptionModel
  speech: SpeechModel
}

export type AiSdkMethodName<T extends AiSdkModelType> = (typeof METHOD_MAP)[T]

export type AiSdkModelReturn<T extends AiSdkModelType> = AiSdkModelReturnMap[T]

export interface ProviderVariant<
  TSettings = any,
  TProvider extends ProviderV3 = ProviderV3,
  TOutput extends ProviderV3 = TProvider
> {
  suffix: string
  name: string
  resolveModel?: (provider: TOutput, modelId: string) => LanguageModel
  transform?: (baseProvider: TProvider, settings?: TSettings) => TOutput | Promise<TOutput>
  toolFactories?: ToolFactoryMap<TOutput>
}

export type ExtractProviderIds<TConfig> = TConfig extends { name: infer TName }
  ? TName extends string
    ?
        | TName
        | (TConfig extends { aliases: infer TAliases }
            ? TAliases extends readonly string[]
              ? TAliases[number]
              : never
            : never)
        | (TConfig extends { variants: infer TVariants }
            ? TVariants extends readonly any[]
              ? TVariants[number] extends { suffix: infer TSuffix }
                ? TSuffix extends string
                  ? `${TName}-${TSuffix}`
                  : never
                : never
              : never
            : never)
    : never
  : never

export type ExtractExtensionIds<T> = T extends { config: infer TConfig } ? ExtractProviderIds<TConfig> : never

export type ExtractExtensionSettings<T> = T extends ProviderExtension<infer TSettings, any, any> ? TSettings : never

export type ExtensionToSettingsMap<T> =
  T extends ProviderExtension<infer TSettings, any, infer TConfig>
    ? { [K in ExtractProviderIds<TConfig>]: TSettings }
    : never

export type CoreProviderSettingsMap = UnionToIntersection<ExtensionToSettingsMap<(typeof coreExtensions)[number]>>

type ExtractVariantIds<TConfig, TName extends string> = TConfig extends {
  variants: readonly { suffix: infer TSuffix extends string }[]
}
  ? `${TName}-${TSuffix}`
  : never

export type ExtensionConfigToIdResolutionMap<TConfig> = TConfig extends { name: infer TName extends string }
  ? {
      readonly [K in
        | TName
        | (TConfig extends { aliases: readonly (infer TAlias extends string)[] } ? TAlias : never)
        | ExtractVariantIds<TConfig, TName>]: K extends ExtractVariantIds<TConfig, TName> ? K : TName
    }
  : never

export type UnionToIntersection<U> = (U extends any ? (x: U) => void : never) extends (x: infer I) => void ? I : never

export type { ToolCapability, ToolFactory, ToolFactoryMap, ToolFactoryPatch } from './toolFactory'

export type ExtractToolConfig<TExt, K extends string> = TExt extends {
  config: { toolFactories?: { [P in K]?: (provider: any) => (config: infer C) => any } }
}
  ? C
  : never

type ExtractVariantToolConfig<TExt, K extends string> = TExt extends {
  config: {
    name: infer TName extends string
    variants?: readonly (infer V)[]
  }
}
  ? V extends {
      suffix: infer TSuffix extends string
      toolFactories?: { [P in K]?: (provider: any) => (config: infer C) => any }
    }
    ? { id: `${TName}-${TSuffix}`; config: C }
    : never
  : never

export type ExtractToolConfigMap<TExtUnion, K extends string> = UnionToIntersection<
  | (TExtUnion extends any
      ? ExtractToolConfig<TExtUnion, K> extends never
        ? never
        : TExtUnion extends { config: { name: infer TName extends string } }
          ? { [P in TName]?: ExtractToolConfig<TExtUnion, K> }
          : never
      : never)
  | (TExtUnion extends any
      ? ExtractVariantToolConfig<TExtUnion, K> extends never
        ? never
        : ExtractVariantToolConfig<TExtUnion, K> extends { id: infer TId extends string; config: infer C }
          ? { [P in TId]?: C }
          : never
      : never)
>

export type WebSearchToolConfigMap = ExtractToolConfigMap<(typeof coreExtensions)[number], 'webSearch'>
