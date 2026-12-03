import i18n, { type i18n as I18nInstance } from 'i18next'

import type { Disposable } from '@cherrystudio/plugin-sdk'
import {
  getPluginI18nNamespace,
  normalizePluginLocale,
  type PluginI18nBundle,
  type PluginI18nLoader,
  UiPluginRegistry
} from '@cherrystudio/plugin-sdk/ui'
import { loggerService } from '@logger'

import { getBuiltinUiPlugins } from './registerBuiltinUiPlugins'

const logger = loggerService.withContext('PluginI18nBridge')
const FALLBACK_LOCALE = 'en-US'

export const uiPluginRegistry = new UiPluginRegistry()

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
      if (loadedLocalesByPlugin.get(pluginId)?.has(locale)) continue
      try {
        const result = await loader()
        if ((generationByPlugin.get(pluginId) ?? 0) !== generation) return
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
    if (event.type === 'resources') {
      for (const [locale, bundle] of Object.entries(event.resources)) {
        addBundle(event.pluginId, locale, bundle)
      }
      return
    }
    if (event.type === 'loaders') {
      const existing = loadersByPlugin.get(event.pluginId) ?? {}
      loadersByPlugin.set(event.pluginId, { ...existing, ...event.loaders })
      void loadForLanguage(event.pluginId, i18nInstance.language || FALLBACK_LOCALE)
    }
  })

  return {
    dispose() {
      unsubscribeRegistry.dispose()
      i18nInstance.off('languageChanged', onLanguageChanged)
      for (const pluginId of [...loadedLocalesByPlugin.keys()]) {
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
    uiPluginRegistry.registerPlugin(mod, { enabled: true })
  }
}
