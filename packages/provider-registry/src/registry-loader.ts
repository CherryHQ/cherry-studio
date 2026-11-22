/**
 * Registry Loader — read, validate, cache, and query registry JSON data.
 *
 * Cached data auto-expires after an idle period (default 30s).
 * Any access resets the timer. When the timer fires, all data and indexes
 * are released — the next access triggers a fresh load from disk.
 */

import { readFileSync } from 'node:fs'

import semver from 'semver'

import { type CatalogManifest, type RegistryFileName, REGISTRY_SCHEMA_VERSION } from './catalog'
import type { RegistryCatalog } from './registry'
import { ModelIndex, ProviderModelIndex } from './registry-index'
import type { ModelConfig } from './schemas/model'
import { ModelListSchema } from './schemas/model'
import type { ProviderConfig } from './schemas/provider'
import { ProviderListSchema } from './schemas/provider'
import type { ProviderModelOverride } from './schemas/provider-models'
import { ProviderModelListSchema } from './schemas/provider-models'

// Re-export the top-level list schemas so Node-side consumers (e.g. the remote
// registry updater) can validate a downloaded payload in memory before writing
// it to disk — the same schemas this loader validates with on read.
export { ModelListSchema } from './schemas/model'
export { ProviderListSchema } from './schemas/provider'
export { ProviderModelListSchema } from './schemas/provider-models'

export type { CatalogManifest, RegistryFileName, RemoteRegistryFileName } from './catalog'
export {
  CatalogManifestSchema,
  REGISTRY_FILES,
  REGISTRY_MIN_APP_VERSION,
  REGISTRY_SCHEMA_VERSION,
  REMOTE_REGISTRY_FILES
} from './catalog'

/** Whether this app lies inside the manifest's explicit semantic and freshness range. */
export function isCatalogManifestCompatible(manifest: CatalogManifest, appVersion: string): boolean {
  if (manifest.schemaVersion !== REGISTRY_SCHEMA_VERSION) return false
  const app = semver.coerce(appVersion)?.version
  const minimum = semver.coerce(manifest.minAppVersion)?.version
  const source = semver.coerce(manifest.sourceAppVersion)?.version
  if (!app || !minimum || !source) return false
  return semver.gte(app, minimum) && semver.lte(app, source)
}

function readAndParse<T>(jsonPath: string, schema: { parse: (data: unknown) => T }): T {
  try {
    const data = JSON.parse(readFileSync(jsonPath, 'utf-8'))
    return schema.parse(data)
  } catch (error) {
    throw new Error(`Failed to load registry file: ${jsonPath}`, { cause: error })
  }
}

export function readModelRegistry(jsonPath: string): { version: string; models: ModelConfig[] } {
  const registry = readAndParse(jsonPath, ModelListSchema)
  return { version: registry.version, models: registry.models }
}

export function readProviderRegistry(jsonPath: string): { version: string; providers: ProviderConfig[] } {
  const registry = readAndParse(jsonPath, ProviderListSchema)
  return { version: registry.version, providers: registry.providers }
}

export function readProviderModelRegistry(jsonPath: string): { version: string; overrides: ProviderModelOverride[] } {
  const registry = readAndParse(jsonPath, ProviderModelListSchema)
  return { version: registry.version, overrides: registry.overrides }
}

export interface RegistryPaths {
  models: string
  providers: string
  providerModels: string
  /**
   * The bundled provider-models file, set while `providerModels` points at a remote snapshot. A snapshot
   * published before a provider existed has no rows for it; that provider keeps its bundled rows.
   */
  bundledProviderModels?: string
}

export interface RegistryLoaderOptions {
  idleTtlMs?: number
  fallbacks?: Partial<RegistryCatalog>
  onFallback?: (event: { file: RegistryFileName; path: string; error: unknown }) => void
  onDiskLoad?: (event: { file: RegistryFileName; path: string }) => void
}

/**
 * Add the bundled rows of every provider the active rows never mention. A remote snapshot published before a
 * provider was added carries no rows for it, so a registry-listed preset would list no models and stale-model
 * cleanup would offer to delete the ones the user already saved. Providers the snapshot does mention keep
 * exactly its rows.
 */
function withBundledRowsForUnknownProviders(
  active: ProviderModelOverride[],
  bundled: readonly ProviderModelOverride[]
): ProviderModelOverride[] {
  if (bundled.length === 0) return active
  const known = new Set(active.map((row) => row.providerId))
  const missing = bundled.filter((row) => !known.has(row.providerId))
  return missing.length > 0 ? [...active, ...missing] : active
}

/** Default idle TTL in milliseconds (30 seconds). */
const DEFAULT_IDLE_TTL_MS = 30_000

/**
 * Cached registry data with pre-computed indexes and idle auto-expiry.
 *
 * Data is lazily loaded on first access, indexes are built once after load,
 * and everything is released after {@link idleTtlMs} of no access.
 */
export class RegistryLoader {
  private models: ModelConfig[] | null = null
  private providers: ProviderConfig[] | null = null
  private providerModels: ProviderModelOverride[] | null = null
  private modelsVersion: string | null = null
  private providersVersion: string | null = null
  private providerModelsVersion: string | null = null

  private modelIndex: ModelIndex | null = null
  private overrideIndex: ProviderModelIndex | null = null

  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private readonly fallbackRetryAt = new Map<RegistryFileName, number>()
  private readonly idleTtlMs: number
  private readonly options: RegistryLoaderOptions

  constructor(
    private readonly paths: RegistryPaths,
    options?: number | RegistryLoaderOptions
  ) {
    this.options = typeof options === 'number' ? { idleTtlMs: options } : (options ?? {})
    this.idleTtlMs = this.options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
  }

  private read<T>(file: RegistryFileName, path: string, fallback: T | undefined, read: (path: string) => T): T {
    let data: T
    try {
      data = read(path)
    } catch (error) {
      if (fallback === undefined) throw error
      this.fallbackRetryAt.set(file, Date.now() + this.idleTtlMs)
      this.options.onFallback?.({ file, path, error })
      return fallback
    }
    this.fallbackRetryAt.delete(file)
    this.options.onDiskLoad?.({ file, path })
    return data
  }

  private canUseCache(file: RegistryFileName): boolean {
    const retryAt = this.fallbackRetryAt.get(file)
    return retryAt === undefined || Date.now() < retryAt
  }

  /** Reset the idle timer. Called on every public access. */
  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.invalidate(), this.idleTtlMs)
  }

  /** Load and cache models.json. Returns models array. */
  loadModels(): ModelConfig[] {
    this.touch()
    if (this.models && this.canUseCache('models.json')) return this.models
    const data = this.read('models.json', this.paths.models, this.options.fallbacks?.models, readModelRegistry)
    // Copy loaded arrays so callers cannot mutate the shared in-bundle arrays.
    this.models = data.models?.slice() ?? []
    this.modelsVersion = data.version
    this.modelIndex = new ModelIndex(this.models)
    return this.models
  }

  /** Load and cache providers.json. Returns providers array. */
  loadProviders(): ProviderConfig[] {
    this.touch()
    if (this.providers && this.canUseCache('providers.json')) return this.providers
    const data = this.read(
      'providers.json',
      this.paths.providers,
      this.options.fallbacks?.providers,
      readProviderRegistry
    )
    this.providers = data.providers?.slice() ?? []
    this.providersVersion = data.version
    return this.providers
  }

  /**
   * Load and cache provider-models.json. Returns overrides array. While a remote snapshot is active, providers
   * it never mentions keep their bundled rows; the version stays the snapshot's.
   */
  loadProviderModels(): ProviderModelOverride[] {
    this.touch()
    if (this.providerModels && this.canUseCache('provider-models.json')) return this.providerModels
    const data = this.read(
      'provider-models.json',
      this.paths.providerModels,
      this.options.fallbacks?.providerModels,
      readProviderModelRegistry
    )
    this.providerModels = withBundledRowsForUnknownProviders(
      data.overrides?.slice() ?? [],
      this.readBundledProviderModels()
    )
    this.providerModelsVersion = data.version
    this.overrideIndex = new ProviderModelIndex(this.providerModels)
    return this.providerModels
  }

  /**
   * Bundled rows to fall back on while a snapshot is active. When the bundled file cannot be read, the in-bundle
   * catalog supplies the same rows; with neither, nothing is added.
   */
  private readBundledProviderModels(): readonly ProviderModelOverride[] {
    const bundledPath = this.paths.bundledProviderModels
    if (!bundledPath || bundledPath === this.paths.providerModels) return []
    try {
      return readProviderModelRegistry(bundledPath).overrides ?? []
    } catch {
      return this.options.fallbacks?.providerModels?.overrides ?? []
    }
  }

  /** Get the models.json version string. */
  getModelsVersion(): string {
    this.loadModels()
    return this.modelsVersion!
  }

  /** Get the providers.json version string. */
  getProvidersVersion(): string {
    this.loadProviders()
    return this.providersVersion!
  }

  /** Get the provider-models.json version string. */
  getProviderModelsVersion(): string {
    this.loadProviderModels()
    return this.providerModelsVersion!
  }

  findProvider(providerId: string): ProviderConfig | null {
    const providers = this.loadProviders()
    return providers.find((p) => p.id === providerId) ?? null
  }

  findModel(modelId: string): ModelConfig | null {
    this.loadModels()
    return this.modelIndex!.findModel(modelId)
  }

  findOverride(providerId: string, modelId: string): ProviderModelOverride | null {
    this.loadProviderModels()
    return this.overrideIndex!.findOverride(providerId, modelId)
  }

  getOverridesForProvider(providerId: string): ProviderModelOverride[] {
    this.loadProviderModels()
    return this.overrideIndex!.getOverridesForProvider(providerId)
  }

  /** Release all cached data and indexes. Next access triggers a fresh load. */
  invalidate(): void {
    this.fallbackRetryAt.clear()
    this.models = null
    this.providers = null
    this.providerModels = null
    this.modelsVersion = null
    this.providersVersion = null
    this.providerModelsVersion = null
    this.modelIndex = null
    this.overrideIndex = null
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }
}
