import i18n, { type i18n as I18nInstance } from 'i18next'
import { useMemo, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { type Disposable, toDisposable, assertValidPluginId } from '@cherrystudio/plugin-sdk'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { pluginCommandHost } from '@renderer/services/command'
import type { ExtensionPoint, PluginBarrierSnapshot } from '@renderer/types/plugin'
import {
  getPluginI18nNamespace,
  normalizePluginLocale,
  type PluginI18nBundle,
  type PluginI18nLoader,
  type PluginIconDescriptor,
  type UiPluginModule,
  isDefinedUiPlugin
} from '@renderer/utils/pluginUi'

import { activateUiPlugin, type UiModule } from './pluginActivation'
import { parseUiManifest } from './pluginManifest'
import { clearPluginUiPersistCache as clearIsolatedPluginUiPersistCache } from './pluginUiPersistCache'
import { clearPluginUiSharedCache } from './pluginUiSharedCache'
import type { RendererWindowCommandOverrides } from './rendererPluginApi'
import { projectUi, type UiRegistration, type RegisteredExtension, type PluginI18nChangeEvent } from './uiContributions'

export type { RegisteredExtension, PluginI18nChangeEvent } from './uiContributions'

const logger = loggerService.withContext('UiPluginRegistry')
const FALLBACK_LOCALE = 'en-US'

function notify(listener: () => void) {
  try {
    listener()
  } catch (error) {
    logger.error('Plugin subscriber failed', error as Error)
  }
}

export class UiPluginRegistry {
  private sequence = 0
  private modules = new Map<string, UiRegistration>()
  private snapshot = projectUi(this.modules, 0)
  private readonly listeners = new Set<() => void>()
  private readonly i18nListeners = new Set<(event: PluginI18nChangeEvent) => void>()
  private readonly barrierListeners = new Map<string, Set<(barrier: PluginBarrierSnapshot) => void>>()
  private readonly barrierSnapshots = new Map<string, PluginBarrierSnapshot>()
  private readonly cacheEpochs = new Map<string, number>()
  private readonly mainCacheEpochs = new Map<string, number>()
  private readonly appliedScopeClearTokens = new Map<string, { readonly bootId: string; readonly cacheEpoch: number }>()
  private readonly appliedBarrierClearTokens = new Map<
    string,
    { readonly bootId: string; readonly cacheEpoch: number }
  >()
  private readonly revisions = new Map<string, { revision: number }>()
  private readonly withoutUi = new Set<string>()
  private readonly accountEpochs = new Map<string, number>()

  constructor(
    private readonly commands?: typeof pluginCommandHost,
    private windowOverrides?: RendererWindowCommandOverrides
  ) {}

  setWindowOverrides(windowOverrides?: RendererWindowCommandOverrides): void {
    this.windowOverrides = windowOverrides
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  readonly getSnapshot = () => this.snapshot.summary

  getExtensions<T>(point: ExtensionPoint<T>): readonly RegisteredExtension<T>[] {
    const slot = this.snapshot.slots.get(point.id)
    return slot?.point === point ? (slot.entries as RegisteredExtension<T>[]) : []
  }
  getApi(id: string) {
    return this.modules.get(id)?.active?.api
  }
  getSettingsPage(id: string) {
    return this.snapshot.settings.get(id)
  }
  getPluginIcon(id: string): PluginIconDescriptor | undefined {
    const mod = this.modules.get(id)?.module
    const settings = this.snapshot.settings.get(id)?.contribution
    const icon = (mod && 'icon' in mod ? mod.icon : undefined) ?? settings?.icon
    const svgIcon = (mod && 'svgIcon' in mod ? mod.svgIcon : undefined) ?? settings?.svgIcon
    if (!icon && !svgIcon) return undefined
    return {
      ...(icon ? { icon } : {}),
      ...(svgIcon ? { svgIcon } : {})
    }
  }
  isRegistered(id: string) {
    return this.modules.has(id)
  }
  isEnabled(id: string) {
    return !!this.modules.get(id)?.active
  }

  /** The plugin runs, and its manifest was read to the end without anything to show. */
  lacksUi(id: string) {
    return this.withoutUi.has(id)
  }

  /** Counts changes of the plugin's account, so that nothing read for an earlier one is shown again. */
  getAccountEpoch(id: string) {
    return this.accountEpochs.get(id) ?? 0
  }

  changeAccount(id: string) {
    this.accountEpochs.set(id, this.getAccountEpoch(id) + 1)
    this.refresh()
  }

  /** Tells subscribers about a change that no contribution shows. */
  private refresh() {
    const { summary } = this.snapshot
    this.snapshot = { ...this.snapshot, summary: { ...summary, version: summary.version + 1 } }
    for (const listener of this.listeners) notify(listener)
  }

  getBarrier(id: string): PluginBarrierSnapshot {
    const registration = this.modules.get(id)
    const registered = !!registration
    const active = !!registration?.active
    const generation = registration?.active?.generation ?? 0
    const cacheEpoch = this.cacheEpochs.get(id) ?? 0
    const mainCacheEpoch = this.mainCacheEpochs.get(id) ?? 0
    const cached = this.barrierSnapshots.get(id)
    if (
      cached &&
      cached.registered === registered &&
      cached.active === active &&
      cached.generation === generation &&
      cached.cacheEpoch === cacheEpoch &&
      cached.mainCacheEpoch === mainCacheEpoch
    ) {
      return cached
    }
    const next: PluginBarrierSnapshot = Object.freeze({
      registered,
      active,
      generation,
      cacheEpoch,
      mainCacheEpoch
    })
    this.barrierSnapshots.set(id, next)
    return next
  }

  isBarrierCurrent(id: string, expected: PluginBarrierSnapshot): boolean {
    const current = this.getBarrier(id)
    if (current.registered !== expected.registered) return false
    if (current.registered) {
      return (
        current.active &&
        current.generation === expected.generation &&
        current.cacheEpoch === expected.cacheEpoch &&
        current.mainCacheEpoch === expected.mainCacheEpoch
      )
    }
    return current.cacheEpoch === expected.cacheEpoch && current.mainCacheEpoch === expected.mainCacheEpoch
  }

  onBarrierChange(id: string, listener: (barrier: PluginBarrierSnapshot) => void): () => void {
    let bucket = this.barrierListeners.get(id)
    if (!bucket) {
      bucket = new Set()
      this.barrierListeners.set(id, bucket)
    }
    bucket.add(listener)
    return () => {
      const current = this.barrierListeners.get(id)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.barrierListeners.delete(id)
    }
  }

  private emitBarrier(id: string): void {
    const bucket = this.barrierListeners.get(id)
    if (!bucket || bucket.size === 0) return
    const snapshot = this.getBarrier(id)
    for (const listener of [...bucket]) {
      notify(() => listener(snapshot))
    }
  }

  /**
   * Deduplicates window-local clear deliveries per `(pluginId, scope, bootId, cacheEpoch)`:
   * - Duplicate delivery of the same `(scope, bootId, cacheEpoch)` returns `'skip'`.
   * - A distinct scope whose epoch is already covered by a newer clear returns `'notify-only'`
   *   so scope listeners still fire without re-wiping newer writes or double-advancing the barrier.
   */
  claimClearOperation(
    id: string,
    scope: 'cache' | 'data',
    clearToken?: { readonly bootId?: string; readonly cacheEpoch?: number }
  ): 'full' | 'notify-only' | 'skip' {
    if (clearToken?.bootId === undefined || clearToken.cacheEpoch === undefined) return 'full'
    const scopeKey = `${id}\0${scope}`
    const prevScope = this.appliedScopeClearTokens.get(scopeKey)
    if (prevScope && prevScope.bootId === clearToken.bootId && prevScope.cacheEpoch >= clearToken.cacheEpoch) {
      return 'skip'
    }
    this.appliedScopeClearTokens.set(scopeKey, { bootId: clearToken.bootId, cacheEpoch: clearToken.cacheEpoch })
    const prevBarrier = this.appliedBarrierClearTokens.get(id)
    if (prevBarrier && prevBarrier.bootId === clearToken.bootId && prevBarrier.cacheEpoch >= clearToken.cacheEpoch) {
      return 'notify-only'
    }
    this.appliedBarrierClearTokens.set(id, { bootId: clearToken.bootId, cacheEpoch: clearToken.cacheEpoch })
    return 'full'
  }

  /** Mirrors Main's authoritative cacheEpoch without coupling it to renderer-local disposal bumps. */
  syncMainCacheEpoch(id: string, incomingEpoch: number): void {
    const prev = this.mainCacheEpochs.get(id) ?? 0
    if (incomingEpoch <= prev) return
    this.mainCacheEpochs.set(id, incomingEpoch)
    this.emitBarrier(id)
  }

  advanceCacheEpoch(id: string, incomingEpoch?: number): number {
    const prev = this.cacheEpochs.get(id) ?? 0
    const next = Math.max(prev + 1, incomingEpoch ?? 0)
    this.cacheEpochs.set(id, next)
    this.emitBarrier(id)
    return next
  }

  notifyStorageClearedListeners(id: string, scope: 'cache' | 'data' = 'cache'): void {
    const listeners = this.modules.get(id)?.active?.cacheClearListeners
    if (!listeners) return
    for (const listener of [...listeners]) {
      try {
        listener(scope)
      } catch {
        // Isolate listener failures so one subscriber cannot block other cleanup handlers.
      }
    }
  }

  notifyStorageCleared(id: string, scope: 'cache' | 'data' = 'cache', cacheEpoch?: number): void {
    if (cacheEpoch !== undefined) {
      this.syncMainCacheEpoch(id, cacheEpoch)
    }
    this.advanceCacheEpoch(id, cacheEpoch)
    this.notifyStorageClearedListeners(id, scope)
  }

  onI18nChange(listener: (event: PluginI18nChangeEvent) => void) {
    this.i18nListeners.add(listener)
    for (const event of this.snapshot.locales.values()) notify(() => listener(event))
    return toDisposable(() => {
      this.i18nListeners.delete(listener)
    })
  }

  private publish(id: string, next?: UiRegistration) {
    const previous = this.modules.get(id)
    const candidate = new Map(this.modules)
    if (next) candidate.set(id, next)
    else candidate.delete(id)
    const snapshot = projectUi(candidate, this.snapshot.summary.version + 1)
    const hadLocale = this.snapshot.locales.has(id)
    const updateCommands = this.snapshot.commandOwners.has(id) || snapshot.commandOwners.has(id)
    this.modules = candidate
    this.snapshot = snapshot
    if (updateCommands) this.commands?.replace(snapshot.commands)
    const event = snapshot.locales.get(id)
    if (event || hadLocale)
      for (const listener of this.i18nListeners) notify(() => listener(event ?? { type: 'dispose', pluginId: id }))
    for (const listener of this.listeners) notify(listener)
    if (previous?.active !== next?.active) {
      // Fence barriers before disposal so synchronous onDispose callbacks cannot repopulate caches.
      if (previous?.active && !next?.active) {
        this.advanceCacheEpoch(id)
      } else {
        this.emitBarrier(id)
      }
      previous?.active?.store.dispose()
    }
  }

  private activate(module: UiModule, generation = 0) {
    const record: UiRegistration = { module }
    record.active = activateUiPlugin(
      module,
      () => ++this.sequence,
      () => {
        if (this.modules.get(module.id) === record) this.publish(module.id, record)
      },
      generation,
      this.windowOverrides
    )
    try {
      this.publish(module.id, record)
    } catch (error) {
      if (this.modules.get(module.id) !== record) record.active.store.dispose()
      throw error
    }
  }

  registerPlugin(module: UiPluginModule, { enabled = true } = {}): Disposable {
    if (!isDefinedUiPlugin(module)) throw new Error('Unvalidated UI module')
    assertValidPluginId(module.id)
    const { id } = module
    if (this.modules.has(id)) throw new Error(`UI plugin "${id}" is already registered`)
    if (enabled) this.activate(module)
    else this.publish(id, { module })
    return toDisposable(() => {
      if (this.modules.get(id)?.module === module) this.publish(id)
    })
  }

  enablePlugin(id: string) {
    const previous = this.modules.get(id)
    if (previous && !previous.active) this.activate(previous.module)
  }

  disablePlugin(id: string) {
    const previous = this.modules.get(id)
    if (previous?.active) this.publish(id, { module: previous.module })
  }

  /** Retain removals until window teardown so an old list cannot resurrect a package. */
  async sync(
    {
      id,
      installState,
      revision,
      generation,
      cacheEpoch,
      runtimeState
    }: {
      id: string
      installState: string
      revision?: number
      generation?: number
      cacheEpoch?: number
      runtimeState?: string
    },
    initial = false,
    loadSurfaces?: () => Promise<{ createSurfaceModule: (id: string, generation: number, source: unknown) => UiModule }>
  ) {
    if (cacheEpoch !== undefined) {
      this.syncMainCacheEpoch(id, cacheEpoch)
    }
    const previous = this.revisions.get(id)
    if (previous && (revision === undefined ? initial : revision <= previous.revision)) return
    const current = { revision: revision ?? -1 }
    this.revisions.set(id, current)
    this.withoutUi.delete(id)
    const enabled = installState === 'installed-enabled'
    const existing = this.modules.get(id)
    const builtin = existing && 'setup' in existing.module
    try {
      if (builtin) {
        const active = enabled && runtimeState !== 'faulted' && runtimeState !== 'disposed'
        if (!active) this.disablePlugin(id)
        else if (!existing.active || (generation !== undefined && existing.active.generation !== generation)) {
          this.activate(existing.module, generation)
        }
        return
      }
      const surfaces = existing && 'views' in existing.module && existing.module.views
      if (surfaces) {
        if (enabled && runtimeState === 'active' && generation === surfaces.generation) return
        this.publish(id)
      }
      const source = enabled ? await ipcApi.request('plugin.ui_manifest', { pluginId: id }) : null
      if (this.revisions.get(id) !== current) return
      if (source && typeof source === 'object' && 'kind' in source && source.kind === 'surfaces') {
        if (!loadSurfaces || runtimeState !== 'active' || generation === undefined)
          throw new Error('Unavailable surface host')
        const { createSurfaceModule } = await loadSurfaces()
        if (this.revisions.get(id) === current) this.activate(createSurfaceModule(id, generation, source), generation)
        return
      }
      const module = source ? parseUiManifest(source) : undefined
      if (module?.id === id) this.activate(module)
      else if (this.modules.has(id)) this.publish(id)
    } catch (error) {
      if (this.revisions.get(id) !== current) return
      if (!builtin && this.modules.has(id)) this.publish(id)
      logger.warn('Failed to register plugin UI', { pluginId: id, error })
    } finally {
      const running = enabled && runtimeState === 'active'
      if (running && !builtin && !this.isEnabled(id) && this.revisions.get(id) === current) {
        this.withoutUi.add(id)
        this.refresh()
      }
    }
  }

  releaseInstallations() {
    for (const id of this.revisions.keys()) {
      const entry = this.modules.get(id)
      if (entry && !('setup' in entry.module)) this.publish(id)
    }
    this.revisions.clear()
    this.withoutUi.clear()
  }
}

export function useUiPluginRegistrySnapshot(registry: UiPluginRegistry) {
  return useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot)
}

export const uiPluginRegistry = new UiPluginRegistry(pluginCommandHost)

/** Removes all renderer cache entries owned by `pluginId`, advances cacheEpoch, and notifies UI listeners. */
export function clearPluginUiCaches(
  pluginId: string,
  scope: 'cache' | 'data' = 'cache',
  registry: UiPluginRegistry = uiPluginRegistry,
  cacheEpoch?: number,
  options?: {
    readonly broadcast?: boolean
    readonly clearToken?: { readonly bootId?: string; readonly cacheEpoch?: number }
  }
): void {
  const action = registry.claimClearOperation(pluginId, scope, options?.clearToken)
  if (action === 'skip') return
  if (action === 'notify-only') {
    registry.notifyStorageClearedListeners(pluginId, scope)
    return
  }
  clearIsolatedPluginUiPersistCache(pluginId, options)
  clearPluginUiSharedCache(pluginId, options)
  registry.notifyStorageCleared(pluginId, scope, cacheEpoch)
}

/** @deprecated Use `clearPluginUiCaches` instead. */
export const clearPluginUiPersistCache = clearPluginUiCaches

function unwrapBundle(loaded: PluginI18nBundle | { readonly default: PluginI18nBundle }): PluginI18nBundle {
  if ('default' in loaded && typeof loaded.default === 'object' && loaded.default !== null) {
    return loaded.default
  }
  return loaded as PluginI18nBundle
}

/**
 * Bridges `UiPluginRegistry` i18n registrations into an isolated `plugin:<id>`
 * namespace on `i18next`. Never mutates the host `'translation'` namespace,
 * lazy-loads only active + `en-US` fallback bundles, guards against stale async
 * loads after disable, and removes bundles on plugin disposal.
 */
export function attachPluginI18nBridge(registry: UiPluginRegistry, i18nInstance: I18nInstance = i18n): Disposable {
  const loadedLocalesByPlugin = new Map<string, Set<string>>()
  const loaderFetchedLocalesByPlugin = new Map<string, Set<string>>()
  const loadersByPlugin = new Map<string, Record<string, PluginI18nLoader>>()
  const generationByPlugin = new Map<string, number>()

  const bumpGeneration = (pluginId: string): number => {
    const next = (generationByPlugin.get(pluginId) ?? 0) + 1
    generationByPlugin.set(pluginId, next)
    return next
  }

  const addBundle = (pluginId: string, locale: string, bundle: PluginI18nBundle): void => {
    const canonical = normalizePluginLocale(locale)
    const ns = getPluginI18nNamespace(pluginId)
    i18nInstance.addResourceBundle(canonical, ns, { ...bundle }, true, true)
    const loaded = loadedLocalesByPlugin.get(pluginId) ?? new Set<string>()
    loaded.add(canonical)
    loadedLocalesByPlugin.set(pluginId, loaded)
  }

  const loadForLanguage = async (pluginId: string, rawLanguage: string): Promise<void> => {
    const loaders = loadersByPlugin.get(pluginId)
    if (!loaders) return
    const targetLocale = normalizePluginLocale(rawLanguage || FALLBACK_LOCALE)
    const generation = generationByPlugin.get(pluginId) ?? 0
    const localesToLoad = targetLocale === FALLBACK_LOCALE ? [FALLBACK_LOCALE] : [FALLBACK_LOCALE, targetLocale]

    for (const locale of localesToLoad) {
      const loader = loaders[locale]
      if (!loader) continue
      if (loaderFetchedLocalesByPlugin.get(pluginId)?.has(locale)) continue
      try {
        const result = await loader()
        if ((generationByPlugin.get(pluginId) ?? 0) !== generation) return
        const fetched = loaderFetchedLocalesByPlugin.get(pluginId) ?? new Set<string>()
        fetched.add(locale)
        loaderFetchedLocalesByPlugin.set(pluginId, fetched)
        addBundle(pluginId, locale, unwrapBundle(result))
      } catch (err) {
        logger.warn(`Failed to load i18n bundle "${locale}" for plugin "${pluginId}"`, {
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }
  }

  const removeAllBundles = (pluginId: string): void => {
    bumpGeneration(pluginId)
    loadersByPlugin.delete(pluginId)
    loaderFetchedLocalesByPlugin.delete(pluginId)
    const loaded = loadedLocalesByPlugin.get(pluginId)
    if (!loaded) return
    const ns = getPluginI18nNamespace(pluginId)
    for (const locale of loaded) {
      i18nInstance.removeResourceBundle(locale, ns)
    }
    loadedLocalesByPlugin.delete(pluginId)
  }

  const onLanguageChanged = (nextLanguage: string): void => {
    for (const pluginId of loadersByPlugin.keys()) {
      void loadForLanguage(pluginId, nextLanguage)
    }
  }

  i18nInstance.on('languageChanged', onLanguageChanged)

  const unsubscribeRegistry = registry.onI18nChange((event) => {
    if (event.type === 'dispose') {
      removeAllBundles(event.pluginId)
      return
    }
    if (event.type === 'sync') {
      removeAllBundles(event.pluginId)
      for (const [locale, bundle] of Object.entries(event.resources)) {
        addBundle(event.pluginId, locale, bundle)
      }
      if (Object.keys(event.loaders).length > 0) {
        loadersByPlugin.set(event.pluginId, { ...event.loaders })
        void loadForLanguage(event.pluginId, i18nInstance.language || FALLBACK_LOCALE)
      }
    }
  })

  return {
    dispose() {
      unsubscribeRegistry.dispose()
      i18nInstance.off('languageChanged', onLanguageChanged)
      const pluginIds = new Set([
        ...loadedLocalesByPlugin.keys(),
        ...loadersByPlugin.keys(),
        ...generationByPlugin.keys()
      ])
      for (const pluginId of pluginIds) {
        removeAllBundles(pluginId)
      }
    }
  }
}

/** Re-renders consumers when a plugin's bundle or the active language changes. */
export function usePluginI18nBundleVersion(pluginId: string, i18nInstance: I18nInstance = i18n): number {
  return usePluginsI18nVersion([pluginId], i18nInstance)
}

/** Translates a key within `[plugin:<id>, 'translation']` outside of React hook contexts. */
export function translatePluginNamespaceKey(
  pluginId: string,
  key: string,
  vars?: Record<string, unknown>,
  i18nInstance: I18nInstance = i18n
): string {
  const pluginNs = getPluginI18nNamespace(pluginId)
  if (typeof i18nInstance.t !== 'function') return key
  const translated = i18nInstance.t(key, { ...vars, ns: [pluginNs, 'translation'] })
  return typeof translated === 'string' && translated.length > 0 ? translated : key
}

/** Re-renders consumers when any listed plugin's `plugin:<id>` bundle or the active language changes. */
export function usePluginsI18nVersion(
  pluginIds: readonly (string | undefined)[],
  i18nInstance: I18nInstance = i18n
): number {
  const namespaceKey = useMemo(
    () => [...new Set(pluginIds.filter((id): id is string => Boolean(id)))].sort().join('\0'),
    [pluginIds]
  )
  const store = i18nInstance.store
  const { subscribe, getSnapshot } = useMemo(() => {
    const namespaces = namespaceKey ? namespaceKey.split('\0').map(getPluginI18nNamespace) : []
    // Hidden Activities unsubscribe but keep their memos. Compare values, not references:
    // i18next can deep-merge a lazy bundle into an existing namespace in place.
    const readSnapshot = () => {
      if (!namespaces.length) return undefined
      const bundles = Object.entries(store?.data ?? {}).flatMap(([locale, resources]) =>
        namespaces.filter((ns) => resources[ns] !== undefined).map((ns) => [locale, ns, resources[ns]])
      )
      return JSON.stringify([i18nInstance.language, bundles])
    }
    let detachedSnapshot = readSnapshot()
    let version = 0
    const getSnapshot = () => {
      if (detachedSnapshot !== undefined) {
        const next = readSnapshot()
        if (next !== detachedSnapshot) {
          detachedSnapshot = next
          version++
        }
      }
      return version
    }
    const subscribe = (onStoreChange: () => void) => {
      if (!namespaces.length) return () => {}
      const handleChange = () => {
        version++
        onStoreChange()
      }
      const handleResourceChange = (_lng: string, ns: string) => {
        if (namespaces.includes(ns)) handleChange()
      }
      store?.on?.('added', handleResourceChange)
      store?.on?.('removed', handleResourceChange)
      i18nInstance.on?.('languageChanged', handleChange)
      // Close the render-to-subscribe gap, then rely on events while connected.
      getSnapshot()
      detachedSnapshot = undefined
      return () => {
        detachedSnapshot = readSnapshot()
        store?.off?.('added', handleResourceChange)
        store?.off?.('removed', handleResourceChange)
        i18nInstance.off?.('languageChanged', handleChange)
      }
    }
    return { subscribe, getSnapshot }
  }, [i18nInstance, namespaceKey, store])

  return useSyncExternalStore(subscribe, getSnapshot, () => 0)
}

/**
 * Translates within `[plugin:<id>, 'translation']` while explicitly passing `ns`
 * per call (required by `react-i18next@14` to fall back to `'translation'`) and
 * refreshing mounted views when deferred plugin locale bundles arrive.
 */
export function usePluginNamespaceTranslation(pluginId: string): {
  readonly t: (key: string, vars?: Record<string, unknown>) => string
} {
  const pluginNs = getPluginI18nNamespace(pluginId)
  const namespaces = useMemo(() => [pluginNs, 'translation'] as const, [pluginNs])
  const bundleVersion = usePluginI18nBundleVersion(pluginId)
  const { t } = useTranslation(namespaces, { useSuspense: false })

  return useMemo(() => {
    bundleVersion
    return {
      t: (key: string, vars?: Record<string, unknown>) => String(t(key, { ...vars, ns: namespaces }))
    }
  }, [bundleVersion, namespaces, t])
}
