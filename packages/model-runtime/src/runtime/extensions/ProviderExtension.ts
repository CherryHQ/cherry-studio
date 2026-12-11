import type { ProviderV3, RerankingModelV3 } from '@ai-sdk/provider'

import { deepMergeObjects } from '../objectUtils'
import type { ProviderVariant, ToolFactoryMap } from './types'

class BoundedLruMap<K, V> implements Iterable<[K, V]> {
  private readonly entriesMap = new Map<K, V>()

  constructor(private readonly maxSize: number) {}

  get(key: K): V | undefined {
    if (!this.entriesMap.has(key)) {
      return undefined
    }
    const value = this.entriesMap.get(key) as V
    this.entriesMap.delete(key)
    this.entriesMap.set(key, value)
    return value
  }

  has(key: K): boolean {
    return this.entriesMap.has(key)
  }

  set(key: K, value: V): this {
    if (this.entriesMap.has(key)) {
      this.entriesMap.delete(key)
    } else if (this.entriesMap.size >= this.maxSize) {
      const oldestKey = this.entriesMap.keys().next().value
      if (oldestKey !== undefined) {
        this.entriesMap.delete(oldestKey)
      }
    }
    this.entriesMap.set(key, value)
    return this
  }

  clear(): void {
    this.entriesMap.clear()
  }

  get size(): number {
    return this.entriesMap.size
  }

  [Symbol.iterator](): IterableIterator<[K, V]> {
    return this.entriesMap.entries()
  }
}

export type ProviderCreatorFunction<TSettings = any> = (settings?: TSettings) => ProviderV3 | Promise<ProviderV3>

export type ProviderModule<TSettings = any> = Record<string, any> & {
  [K: string]: ProviderCreatorFunction<TSettings> | any
}

interface ProviderExtensionConfigBase<
  TSettings = any,
  TProvider extends ProviderV3 = ProviderV3,
  TName extends string = string
> {
  name: TName
  aliases?: readonly string[]
  defaultOptions?: Partial<TSettings>
  supportsImageGeneration?: boolean
  variants?: readonly ProviderVariant<TSettings, TProvider, any>[]
  toolFactories?: ToolFactoryMap<TProvider>
  createRerankingModel?: (modelId: string, settings: TSettings) => RerankingModelV3
}

interface ProviderExtensionConfigWithCreate<
  TSettings = any,
  TProvider extends ProviderV3 = ProviderV3,
  TName extends string = string
> extends ProviderExtensionConfigBase<TSettings, TProvider, TName> {
  create: ProviderCreatorFunction<TSettings>
  import?: never
  creatorFunctionName?: never
}

interface ProviderExtensionConfigWithImport<
  TSettings = any,
  TProvider extends ProviderV3 = ProviderV3,
  TName extends string = string
> extends ProviderExtensionConfigBase<TSettings, TProvider, TName> {
  create?: never
  import: () => Promise<ProviderModule<TSettings>>
  creatorFunctionName: string
}

export type ProviderExtensionConfig<
  TSettings = any,
  TProvider extends ProviderV3 = ProviderV3,
  TName extends string = string
> =
  | ProviderExtensionConfigWithCreate<TSettings, TProvider, TName>
  | ProviderExtensionConfigWithImport<TSettings, TProvider, TName>

export class ProviderExtension<
  TSettings = any,
  TProvider extends ProviderV3 = ProviderV3,
  TConfig extends ProviderExtensionConfig<TSettings, TProvider, string> = ProviderExtensionConfig<
    TSettings,
    TProvider,
    string
  >
> {
  private instances: BoundedLruMap<string, TProvider>
  private pendingCreations: Map<string, Promise<TProvider>> = new Map()
  private functionIds = new WeakMap<object, number>()
  private nextFunctionId = 0

  constructor(public readonly config: TConfig) {
    if (!config.name) {
      throw new Error('ProviderExtension: name is required')
    }
    this.instances = new BoundedLruMap<string, TProvider>(10)
  }

  static create<
    const TConfig extends ProviderExtensionConfig<any, any, string>,
    TSettings = TConfig extends ProviderExtensionConfig<infer S, any, any> ? S : any,
    TProvider extends ProviderV3 = TConfig extends ProviderExtensionConfig<any, infer P, any> ? P : ProviderV3
  >(config: TConfig | (() => TConfig)): ProviderExtension<TSettings, TProvider, TConfig>
  static create(config: any): ProviderExtension<any, any, any> {
    const resolvedConfig = typeof config === 'function' ? config() : config
    return new ProviderExtension(resolvedConfig)
  }

  get options(): Readonly<Partial<TSettings>> {
    return Object.freeze({ ...this.config.defaultOptions })
  }

  private computeHash(settings?: TSettings, variantSuffix?: string): string {
    const baseKey = (() => {
      if (settings === undefined || settings === null) {
        return 'default'
      }

      const seen = new WeakSet()
      const stableStringify = (obj: any): string => {
        if (obj === null || obj === undefined) return 'null'
        if (typeof obj === 'function') {
          let id = this.functionIds.get(obj)
          if (id === undefined) {
            id = this.nextFunctionId++
            this.functionIds.set(obj, id)
          }
          return `[function:${id}]`
        }
        if (typeof obj !== 'object') return JSON.stringify(obj)
        if (seen.has(obj)) return '"[circular]"'
        seen.add(obj)
        if (Array.isArray(obj)) return `[${obj.map(stableStringify).join(',')}]`

        const keys = Object.keys(obj).sort()
        const pairs = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
        return `{${pairs.join(',')}}`
      }

      return stableStringify(settings)
    })()

    return variantSuffix ? `${baseKey}:${variantSuffix}` : baseKey
  }

  async createProvider(settings?: TSettings, variantSuffix?: string): Promise<TProvider> {
    if (variantSuffix) {
      const variant = this.getVariant(variantSuffix)
      if (!variant) {
        throw new Error(
          `ProviderExtension "${this.config.name}": variant "${variantSuffix}" not found. ` +
            `Available variants: ${this.config.variants?.map((v) => v.suffix).join(', ') || 'none'}`
        )
      }
    }

    const mergedSettings = deepMergeObjects(this.config.defaultOptions || {}, settings || {}) as TSettings
    const hash = this.computeHash(mergedSettings, variantSuffix)

    const cachedInstance = this.instances.get(hash)
    if (cachedInstance) {
      return cachedInstance
    }

    const pending = this.pendingCreations.get(hash)
    if (pending) {
      return pending
    }

    const creationPromise = this._doCreateProvider(mergedSettings, variantSuffix, hash)
    this.pendingCreations.set(hash, creationPromise)

    try {
      return await creationPromise
    } finally {
      this.pendingCreations.delete(hash)
    }
  }

  async getBaseProvider(settings?: TSettings): Promise<TProvider> {
    return this.createProvider(settings)
  }

  private async _doCreateProvider(
    mergedSettings: TSettings,
    variantSuffix: string | undefined,
    hash: string
  ): Promise<TProvider> {
    let baseProvider: ProviderV3

    if (this.config.create) {
      baseProvider = await Promise.resolve(this.config.create(mergedSettings))
    } else if (this.config.import && this.config.creatorFunctionName) {
      const module = await this.config.import()
      const creatorFn = module[this.config.creatorFunctionName]

      if (!creatorFn || typeof creatorFn !== 'function') {
        throw new Error(
          `ProviderExtension "${this.config.name}": creatorFunctionName "${this.config.creatorFunctionName}" not found in imported module`
        )
      }

      baseProvider = await Promise.resolve(creatorFn(mergedSettings))
    } else {
      throw new Error(`ProviderExtension "${this.config.name}": cannot create provider, invalid configuration`)
    }

    this.attachRerankingModel(baseProvider as TProvider, mergedSettings)

    let finalProvider: TProvider
    if (variantSuffix) {
      const variant = this.getVariant(variantSuffix)!
      if (variant.transform) {
        const baseHash = this.computeHash(mergedSettings)
        if (!this.instances.has(baseHash)) {
          this.instances.set(baseHash, baseProvider as TProvider)
        }
        finalProvider = await Promise.resolve(variant.transform(baseProvider as TProvider, mergedSettings))
      } else {
        finalProvider = baseProvider as TProvider
      }
    } else {
      finalProvider = baseProvider as TProvider
    }

    this.attachRerankingModel(finalProvider, mergedSettings)
    this.instances.set(hash, finalProvider)

    return finalProvider
  }

  private attachRerankingModel(provider: TProvider, settings: TSettings): void {
    const { createRerankingModel } = this.config
    if (!createRerankingModel || provider.rerankingModel) {
      return
    }

    provider.rerankingModel = (modelId: string) => createRerankingModel(modelId, settings)
  }

  configure(settings: Partial<TSettings>): ProviderExtension<TSettings, TProvider> {
    return new ProviderExtension({
      ...this.config,
      defaultOptions: deepMergeObjects(this.config.defaultOptions || ({} as any), settings)
    })
  }

  getProviderIds(): string[] {
    const ids = [this.config.name, ...(this.config.aliases || [])]
    if (this.config.variants) {
      for (const variant of this.config.variants) {
        ids.push(`${this.config.name}-${variant.suffix}`)
      }
    }
    return ids
  }

  hasProviderId(id: string): boolean {
    return this.getProviderIds().includes(id)
  }

  getVariant(suffix: string): ProviderVariant<TSettings, TProvider> | undefined {
    return this.config.variants?.find((v) => v.suffix === suffix)
  }

  clearCache(): void {
    this.instances.clear()
    this.pendingCreations.clear()
  }

  getCachedProvider(): TProvider | undefined {
    for (const [key, value] of this.instances) {
      if (!key.includes(':')) return value
    }
    for (const [, value] of this.instances) {
      return value
    }
    return undefined
  }

  getCacheStats(): { cachedInstances: number } {
    return {
      cachedInstances: this.instances.size
    }
  }
}
