import { cacheService } from '@data/CacheService'
import {
  encodePluginCacheSegment,
  pluginUiSharedCacheEntryKey,
  pluginUiSharedCachePrefix
} from '@shared/data/cache/pluginCacheKey'

export { encodePluginCacheSegment, pluginUiSharedCacheEntryKey, pluginUiSharedCachePrefix }

export const PLUGIN_UI_SHARED_CACHE_MAX_KEYS = 256

export interface BoxedPluginSharedValue<T = unknown> {
  readonly value: T
}

export function isBoxedPluginSharedValue(raw: unknown): raw is BoxedPluginSharedValue {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) && Object.hasOwn(raw, 'value')
}

/** Clears every per-key shared cache entry owned by `pluginId` without touching other plugins. */
export function clearPluginUiSharedCache(pluginId: string, options?: { readonly broadcast?: boolean }): void {
  cacheService.deleteSharedByPrefix?.(pluginUiSharedCachePrefix(pluginId), options)
}
