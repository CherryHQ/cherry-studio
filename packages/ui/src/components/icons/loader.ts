import type * as modelLoadersNs from './models/loaders'
import type { ModelIconKey } from './models/meta-catalog'
import type * as providerCatalogNs from './providers/catalog'
import type * as providerLoadersNs from './providers/loaders'
import type { ProviderIconKey } from './providers/meta-catalog'
import type { IconRef } from './registry'
import type { CompoundIcon } from './types'

/**
 * Async access to generated icon implementations.
 *
 * Ordinary lookups load one icon module by key. The provider bulk catalog stays
 * available for ProviderLogoPicker, which intentionally renders every provider.
 * Per-icon loads are cached and deduplicated for the lifetime of one renderer.
 */

type ProviderCatalogModule = typeof providerCatalogNs
type ProviderLoadersModule = typeof providerLoadersNs
type ModelLoadersModule = typeof modelLoadersNs

declare const __CHERRY_EXTERNAL_UI_ICONS__: boolean | undefined

type UiIconsRuntime = {
  Fragment: unknown
  jsx: (...args: unknown[]) => unknown
  jsxs: (...args: unknown[]) => unknown
  useId: () => string
  Avatar: unknown
  AvatarFallback: unknown
  cn: (...args: unknown[]) => string
}

type UiIconsRuntimeHost = typeof globalThis & {
  __APP_UI_ICONS_BASE_URL__?: string
  __CHERRY_UI_ICONS_RUNTIME__?: UiIconsRuntime
}

let externalRuntimePromise: Promise<void> | undefined

function ensureExternalIconsRuntime(): Promise<void> {
  const host = globalThis as UiIconsRuntimeHost
  if (host.__CHERRY_UI_ICONS_RUNTIME__) return Promise.resolve()
  externalRuntimePromise ??= Promise.all([
    import('react'),
    import('react/jsx-runtime'),
    import('../primitives/avatar'),
    import('../../lib/utils')
  ])
    .then(([reactMod, jsxRuntime, avatar, utils]) => {
      host.__CHERRY_UI_ICONS_RUNTIME__ = {
        Fragment: jsxRuntime.Fragment,
        jsx: jsxRuntime.jsx as (...args: unknown[]) => unknown,
        jsxs: jsxRuntime.jsxs as (...args: unknown[]) => unknown,
        useId: reactMod.useId,
        Avatar: avatar.Avatar,
        AvatarFallback: avatar.AvatarFallback,
        cn: utils.cn as (...args: unknown[]) => string
      }
    })
    .catch((error) => {
      externalRuntimePromise = undefined
      throw error
    })
  return externalRuntimePromise
}

async function loadExternalIconsEntry<T>(entryFile: string): Promise<T> {
  await ensureExternalIconsRuntime()
  const baseUrl = (globalThis as UiIconsRuntimeHost).__APP_UI_ICONS_BASE_URL__
  if (!baseUrl) {
    throw new Error('Missing __APP_UI_ICONS_BASE_URL__ for external UI icons')
  }
  return (await import(/* @vite-ignore */ `${baseUrl}${entryFile}`)) as T
}

let providerCatalogModule: ProviderCatalogModule | undefined
let providerCatalogPromise: Promise<ProviderCatalogModule> | undefined
let providerLoadersPromise: Promise<ProviderLoadersModule> | undefined
let modelLoadersPromise: Promise<ModelLoadersModule> | undefined

const loadedIcons = new Map<string, CompoundIcon>()
const iconPromises = new Map<string, Promise<CompoundIcon>>()

function iconCacheKey(kind: IconRef['kind'], key: string): string {
  return `${kind}:${key}`
}

function loadCachedIcon(cacheKey: string, load: () => Promise<CompoundIcon>): Promise<CompoundIcon> {
  const loaded = loadedIcons.get(cacheKey)
  if (loaded) return Promise.resolve(loaded)

  const pending = iconPromises.get(cacheKey)
  if (pending) return pending

  const promise = load().then(
    (icon) => {
      loadedIcons.set(cacheKey, icon)
      iconPromises.delete(cacheKey)
      return icon
    },
    (error) => {
      iconPromises.delete(cacheKey)
      throw error
    }
  )
  iconPromises.set(cacheKey, promise)
  return promise
}

function loadProviderCatalogModule(): Promise<ProviderCatalogModule> {
  if (providerCatalogPromise) return providerCatalogPromise

  const loadModule =
    typeof __CHERRY_EXTERNAL_UI_ICONS__ !== 'undefined' && __CHERRY_EXTERNAL_UI_ICONS__
      ? loadExternalIconsEntry<ProviderCatalogModule>('provider-catalog.mjs')
      : import('./providers/catalog')

  const promise = loadModule
    .then((module) => {
      providerCatalogModule = module
      for (const [key, icon] of Object.entries(module.PROVIDER_ICON_CATALOG)) {
        loadedIcons.set(iconCacheKey('provider', key), icon)
      }
      return module
    })
    .catch((error) => {
      providerCatalogPromise = undefined
      throw error
    })
  providerCatalogPromise = promise
  return promise
}

function loadProviderLoadersModule(): Promise<ProviderLoadersModule> {
  if (typeof __CHERRY_EXTERNAL_UI_ICONS__ !== 'undefined' && __CHERRY_EXTERNAL_UI_ICONS__) {
    providerLoadersPromise ??= loadExternalIconsEntry<ProviderLoadersModule>('provider-loaders.mjs')
  } else {
    providerLoadersPromise ??= import('./providers/loaders')
  }
  return providerLoadersPromise
}

function loadModelLoadersModule(): Promise<ModelLoadersModule> {
  if (typeof __CHERRY_EXTERNAL_UI_ICONS__ !== 'undefined' && __CHERRY_EXTERNAL_UI_ICONS__) {
    modelLoadersPromise ??= loadExternalIconsEntry<ModelLoadersModule>('model-loaders.mjs')
  } else {
    modelLoadersPromise ??= import('./models/loaders')
  }
  return modelLoadersPromise
}

export async function loadProviderIconCatalog(): Promise<Record<ProviderIconKey, CompoundIcon>> {
  return (await loadProviderCatalogModule()).PROVIDER_ICON_CATALOG
}

export async function loadProviderIcon(key: ProviderIconKey): Promise<CompoundIcon> {
  const cacheKey = iconCacheKey('provider', key)
  return loadCachedIcon(cacheKey, async () => {
    if (providerCatalogModule) {
      return providerCatalogModule.PROVIDER_ICON_CATALOG[key]
    }
    const loaders = await loadProviderLoadersModule()
    return loaders.PROVIDER_ICON_LOADERS[key]()
  })
}

export async function loadModelIcon(key: ModelIconKey): Promise<CompoundIcon> {
  const cacheKey = iconCacheKey('model', key)
  return loadCachedIcon(cacheKey, async () => {
    const loaders = await loadModelLoadersModule()
    return loaders.MODEL_ICON_LOADERS[key]()
  })
}

export function loadIcon(ref: IconRef): Promise<CompoundIcon> {
  return ref.kind === 'provider' ? loadProviderIcon(ref.key) : loadModelIcon(ref.key)
}

/** Synchronous lookup that only hits once the matching icon has loaded. */
export function getLoadedIcon(ref: IconRef): CompoundIcon | undefined {
  if (ref.kind === 'provider' && providerCatalogModule) {
    return providerCatalogModule.PROVIDER_ICON_CATALOG[ref.key]
  }
  return loadedIcons.get(iconCacheKey(ref.kind, ref.key))
}
