import i18n, { type i18n as I18nInstance } from 'i18next'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import type { Disposable } from '@cherrystudio/plugin-sdk'
import {
  getPluginI18nNamespace,
  normalizePluginLocale,
  type PluginI18nBundle,
  type PluginI18nLoader,
  UiPluginRegistry
} from '@cherrystudio/plugin-sdk/ui'
import { cacheService } from '@data/CacheService'
import { loggerService } from '@logger'

import { getBuiltinUiPlugins } from './registerBuiltinUiPlugins'

const logger = loggerService.withContext('PluginI18nBridge')
const FALLBACK_LOCALE = 'en-US'

export const uiPluginRegistry = new UiPluginRegistry()

/** Removes all renderer `plugin.ui_persist_cache` entries owned by `pluginId` and notifies UI listeners. */
export function clearPluginUiPersistCache(pluginId: string, scope: 'cache' | 'data' = 'cache'): void {
  cacheService.setPersist('plugin.ui_persist_cache', (prev) => {
    if (!Object.prototype.hasOwnProperty.call(prev, pluginId)) return prev
    const next = { ...prev }
    delete next[pluginId]
    return next
  })
  uiPluginRegistry.notifyStorageCleared(pluginId, scope)
}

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

let bootstrapped = false

export function bootstrapBuiltinUiPlugins(): void {
  if (bootstrapped) return
  bootstrapped = true

  attachPluginI18nBridge(uiPluginRegistry, i18n)

  for (const mod of getBuiltinUiPlugins()) {
    uiPluginRegistry.registerPlugin(mod, { enabled: false })
  }
}

/** Re-renders consumers when a plugin's lazy `plugin:<id>` bundle is added or removed. */
export function usePluginI18nBundleVersion(pluginId: string, i18nInstance: I18nInstance = i18n): number {
  const targetNs = getPluginI18nNamespace(pluginId)
  const storeRef = i18nInstance.store as
    | {
        on?: (event: string, listener: (...args: unknown[]) => void) => void
        off?: (event: string, listener: (...args: unknown[]) => void) => void
      }
    | undefined

  const versionRef = useMemo(() => ({ current: 0 }), [])

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!storeRef?.on || !storeRef?.off) return () => {}
      const handleAdded = (_lng: unknown, ns: unknown) => {
        if (ns !== targetNs) return
        versionRef.current += 1
        onStoreChange()
      }
      const handleRemoved = (_lng: unknown, ns: unknown) => {
        if (ns !== targetNs) return
        versionRef.current += 1
        onStoreChange()
      }
      storeRef.on('added', handleAdded)
      storeRef.on('removed', handleRemoved)
      return () => {
        storeRef.off?.('added', handleAdded)
        storeRef.off?.('removed', handleRemoved)
      }
    },
    [storeRef, targetNs, versionRef]
  )

  return useSyncExternalStore(
    subscribe,
    () => versionRef.current,
    () => 0
  )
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
  const storeRef = i18nInstance.store as
    | {
        on?: (event: string, listener: (...args: unknown[]) => void) => void
        off?: (event: string, listener: (...args: unknown[]) => void) => void
      }
    | undefined
  const versionRef = useMemo(() => ({ current: 0 }), [])

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!namespaceKey) return () => {}
      const targetNamespaces = new Set(namespaceKey.split('\0').map(getPluginI18nNamespace))
      const bump = () => {
        versionRef.current += 1
        onStoreChange()
      }
      const handleResourceChange = (_lng: unknown, ns: unknown) => {
        if (typeof ns !== 'string' || !targetNamespaces.has(ns)) return
        bump()
      }
      storeRef?.on?.('added', handleResourceChange)
      storeRef?.on?.('removed', handleResourceChange)
      i18nInstance.on?.('languageChanged', bump)
      return () => {
        storeRef?.off?.('added', handleResourceChange)
        storeRef?.off?.('removed', handleResourceChange)
        i18nInstance.off?.('languageChanged', bump)
      }
    },
    [i18nInstance, namespaceKey, storeRef, versionRef]
  )

  return useSyncExternalStore(
    subscribe,
    () => versionRef.current,
    () => 0
  )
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
    void bundleVersion
    return {
      t: (key: string, vars?: Record<string, unknown>) => String(t(key, { ...vars, ns: namespaces }))
    }
  }, [bundleVersion, namespaces, t])
}
