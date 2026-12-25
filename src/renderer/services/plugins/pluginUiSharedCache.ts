import { cacheService } from '@data/CacheService'

export function readPluginUiCacheBucket(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/**
 * Encodes a plugin id into the allowed cache template segment (`[\w-]+`).
 * Hex keeps plugin ids containing dots collision-free and reversible in debugging.
 */
export function encodePluginUiSharedCacheSegment(pluginId: string): string {
  const bytes = new TextEncoder().encode(pluginId)
  let encoded = ''
  for (const byte of bytes) {
    encoded += byte.toString(16).padStart(2, '0')
  }
  return encoded
}

export function pluginUiSharedCacheKey(pluginId: string): `plugin.ui_shared_cache.${string}` {
  return `plugin.ui_shared_cache.${encodePluginUiSharedCacheSegment(pluginId)}`
}

/** Clears the plugin's cross-window shared cache without touching other plugins. */
export function clearPluginUiSharedCache(pluginId: string): void {
  cacheService.setShared(pluginUiSharedCacheKey(pluginId), {})
}
