import type { ProviderV3 } from '@ai-sdk/provider'

import { ProviderCreationError } from '../runtimeErrors'
import { coreExtensions } from './coreExtensions'
import { portableCloudExtensions } from './portableCloudExtensions'
import { portableCustomExtensions } from './portableCustomExtensions'
import type { ProviderExtension } from './ProviderExtension'
import type { CoreProviderSettingsMap, RegisteredProviderId, ToolCapability, ToolFactory } from './types'

export class ExtensionRegistry {
  private extensions: Map<string, ProviderExtension<any, any, any>> = new Map()
  private aliasMap: Map<string, string> = new Map()
  private seeded: boolean

  constructor(private readonly seed?: () => readonly ProviderExtension<any, any, any>[]) {
    this.seeded = !seed
  }

  private ensureSeeded(): void {
    if (this.seeded) return
    this.seeded = true
    if (this.seed) {
      this.registerAll(this.seed())
    }
  }

  register(extension: ProviderExtension<any, any, any>): this {
    this.ensureSeeded()
    const { name, aliases, variants } = extension.config

    if (this.extensions.has(name)) {
      return this
    }

    this.extensions.set(name, extension)

    if (aliases) {
      for (const alias of aliases) {
        if (this.aliasMap.has(alias)) {
          throw new Error(`Provider alias "${alias}" is already registered for "${this.aliasMap.get(alias)}"`)
        }
        this.aliasMap.set(alias, name)
      }
    }

    if (variants) {
      for (const variant of variants) {
        const variantId = `${name}-${variant.suffix}`
        if (this.aliasMap.has(variantId)) {
          throw new Error(
            `Provider variant ID "${variantId}" is already registered for "${this.aliasMap.get(variantId)}"`
          )
        }
        this.aliasMap.set(variantId, name)
      }
    }

    return this
  }

  registerAll(extensions: readonly ProviderExtension<any, any, any>[]): this {
    this.ensureSeeded()
    for (const ext of extensions) {
      this.register(ext)
    }
    return this
  }

  unregister(name: string): boolean {
    this.ensureSeeded()
    const extension = this.extensions.get(name)
    if (!extension) {
      return false
    }

    extension.clearCache()
    this.extensions.delete(name)

    if (extension.config.aliases) {
      for (const alias of extension.config.aliases) {
        this.aliasMap.delete(alias)
      }
    }

    if (extension.config.variants) {
      for (const variant of extension.config.variants) {
        this.aliasMap.delete(`${name}-${variant.suffix}`)
      }
    }

    return true
  }

  get(id: string): ProviderExtension<any, any, any> | undefined {
    this.ensureSeeded()
    if (this.extensions.has(id)) {
      return this.extensions.get(id)
    }

    const realName = this.aliasMap.get(id)
    if (realName) {
      return this.extensions.get(realName)
    }

    return undefined
  }

  getTyped<T extends RegisteredProviderId>(id: T): ProviderExtension<any, any, any> | undefined {
    return this.get(id)
  }

  has(id: string): boolean {
    this.ensureSeeded()
    return this.extensions.has(id) || this.aliasMap.has(id)
  }

  getAll(): ProviderExtension<any, any, any>[] {
    this.ensureSeeded()
    return Array.from(this.extensions.values())
  }

  getAllProviderIds(): RegisteredProviderId[] {
    this.ensureSeeded()
    const ids = new Set<string>()
    for (const extension of this.extensions.values()) {
      for (const id of extension.getProviderIds()) {
        ids.add(id)
      }
    }
    // oxlint-disable-next-line typescript/no-unnecessary-type-assertion
    return Array.from(ids) as RegisteredProviderId[]
  }

  resolveProviderIdWithMode(baseId: string, mode?: string): string | null {
    if (!mode) {
      const extension = this.get(baseId)
      return extension ? extension.config.name : null
    }

    const extension = this.get(baseId)
    if (!extension || !extension.config.variants) {
      return null
    }

    const variant = extension.config.variants.find((v: { suffix: string }) => v.suffix === mode)
    if (!variant) {
      return null
    }

    return `${extension.config.name}-${variant.suffix}`
  }

  parseProviderId(providerId: string): { baseId: RegisteredProviderId; mode?: string; isVariant: boolean } | null {
    this.ensureSeeded()
    for (const ext of this.extensions.values()) {
      if (!ext.config.variants) {
        continue
      }

      for (const variant of ext.config.variants) {
        const variantId = `${ext.config.name}-${variant.suffix}`
        if (variantId === providerId) {
          return {
            baseId: ext.config.name as RegisteredProviderId,
            mode: variant.suffix,
            isVariant: true
          }
        }
      }
    }

    const extension = this.get(providerId)
    if (extension) {
      return {
        baseId: extension.config.name as RegisteredProviderId,
        isVariant: false
      }
    }

    return null
  }

  isVariant(id: string): boolean {
    const parsed = this.parseProviderId(id)
    return parsed?.isVariant ?? false
  }

  getBaseProviderId(id: string): RegisteredProviderId | null {
    const parsed = this.parseProviderId(id)
    return parsed?.baseId ?? null
  }

  getVariantMode(variantId: string): string | null {
    const parsed = this.parseProviderId(variantId)
    return parsed?.mode ?? null
  }

  getModelResolver(providerId: string): ((provider: ProviderV3, modelId: string) => any) | undefined {
    const parsed = this.parseProviderId(providerId)
    if (!parsed) return undefined

    const extension = this.get(parsed.baseId)
    if (!extension) return undefined

    if (parsed.isVariant && parsed.mode) {
      const variant = extension.getVariant(parsed.mode)
      if (variant?.resolveModel) return variant.resolveModel
    }

    return undefined
  }

  getVariants(baseId: string): string[] {
    const extension = this.get(baseId)
    if (!extension?.config.variants) {
      return []
    }

    return extension.config.variants.map((v: { suffix: string }) => `${extension.config.name}-${v.suffix}`)
  }

  getToolFactory(providerId: string, capability: ToolCapability): ToolFactory | undefined {
    const parsed = this.parseProviderId(providerId)
    if (!parsed) return undefined

    const { baseId, mode, isVariant } = parsed
    const extension = this.get(baseId)
    if (!extension) return undefined

    if (isVariant && mode) {
      const variant = extension.getVariant(mode)
      if (variant?.toolFactories?.[capability]) {
        return variant.toolFactories[capability]
      }
    }

    return extension.config.toolFactories?.[capability]
  }

  async resolveToolCapability(
    providerId: string,
    capability: ToolCapability,
    modelProvider?: string
  ): Promise<{ factory: ToolFactory; provider: ProviderV3 } | undefined> {
    const directFactory = this.getToolFactory(providerId, capability)
    if (directFactory) {
      const provider = await this.getToolProvider(providerId)
      if (provider) return { factory: directFactory, provider }
    }

    if (typeof modelProvider === 'string') {
      const segments = modelProvider.split('.')
      for (let i = segments.length - 1; i >= 0; i--) {
        const factory = this.getToolFactory(segments[i], capability)
        if (factory) {
          const provider = await this.getToolProvider(segments[i])
          if (provider) return { factory, provider }
        }
      }
    }

    return undefined
  }

  private async getToolProvider(providerId: string): Promise<ProviderV3 | undefined> {
    const parsed = this.parseProviderId(providerId)
    if (!parsed) return undefined

    const extension = this.get(parsed.baseId)
    if (!extension) return undefined

    try {
      return await extension.createProvider(
        extension.getCachedProvider() ? undefined : { apiKey: '_tool_descriptor' },
        parsed.isVariant ? parsed.mode : undefined
      )
    } catch {
      return undefined
    }
  }

  clear(): void {
    // Mark seeded before clearing so clear() stays empty instead of re-seeding on the next read.
    this.seeded = true
    this.extensions.clear()
    this.aliasMap.clear()
  }

  async createProvider<T extends RegisteredProviderId>(id: T, settings: CoreProviderSettingsMap[T]): Promise<ProviderV3>
  async createProvider(id: string, settings?: unknown): Promise<ProviderV3>
  async createProvider(id: string, settings?: unknown): Promise<ProviderV3> {
    const parsed = this.parseProviderId(id)
    if (!parsed) {
      throw new Error(`Provider extension "${id}" not found. Did you forget to register it?`)
    }

    const { baseId, mode: variantSuffix } = parsed
    const extension = this.get(baseId)
    if (!extension) {
      throw new Error(`Provider extension "${baseId}" not found. Did you forget to register it?`)
    }

    try {
      return await extension.createProvider(settings, variantSuffix)
    } catch (error) {
      throw new ProviderCreationError(
        `Failed to create provider "${id}"`,
        id,
        error instanceof Error ? error : new Error(String(error))
      )
    }
  }
}

export const extensionRegistry = new ExtensionRegistry(() => [
  ...coreExtensions,
  ...portableCustomExtensions,
  ...portableCloudExtensions
])

export function hasProviderConfig(providerId: string): boolean {
  return extensionRegistry.has(providerId)
}
