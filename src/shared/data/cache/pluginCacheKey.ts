/**
 * Encodes an arbitrary string into a valid CacheService template segment (`[\w-]+`).
 * Hex encoding keeps dots, colons, non-ASCII, and `__proto__` collision-free;
 * empty strings encode as `_` so they still satisfy the non-empty segment regex.
 */
export function encodePluginCacheSegment(value: string): string {
  if (value.length === 0) return '_'
  const bytes = new TextEncoder().encode(value)
  let encoded = ''
  for (const byte of bytes) {
    encoded += byte.toString(16).padStart(2, '0')
  }
  return encoded
}

export function pluginUiSharedCachePrefix(pluginId: string): `plugin.ui_shared_cache.${string}.` {
  return `plugin.ui_shared_cache.${encodePluginCacheSegment(pluginId)}.`
}

export function pluginUiSharedCacheEntryKey(
  pluginId: string,
  key: string
): `plugin.ui_shared_cache.${string}.${string}` {
  return `${pluginUiSharedCachePrefix(pluginId)}${encodePluginCacheSegment(key)}`
}
