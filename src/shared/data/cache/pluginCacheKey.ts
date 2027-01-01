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

export function decodePluginCacheSegment(segment: string): string | null {
  if (segment === '_') return ''
  if (segment.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(segment)) return null
  const bytes = new Uint8Array(segment.length / 2)
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(segment.slice(i * 2, i * 2 + 2), 16)
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

const PLUGIN_UI_SHARED_CACHE_ROOT_PREFIX = 'plugin.ui_shared_cache.'

export function pluginUiSharedCachePrefix(pluginId: string): `plugin.ui_shared_cache.${string}.` {
  return `${PLUGIN_UI_SHARED_CACHE_ROOT_PREFIX}${encodePluginCacheSegment(pluginId)}.`
}

export function pluginUiSharedCacheEntryKey(
  pluginId: string,
  key: string
): `plugin.ui_shared_cache.${string}.${string}` {
  return `${pluginUiSharedCachePrefix(pluginId)}${encodePluginCacheSegment(key)}`
}

export function parsePluginIdFromUiSharedCacheKey(key: string): string | null {
  if (!key.startsWith(PLUGIN_UI_SHARED_CACHE_ROOT_PREFIX)) return null
  const rest = key.slice(PLUGIN_UI_SHARED_CACHE_ROOT_PREFIX.length)
  const dot = rest.indexOf('.')
  if (dot <= 0) return null
  return decodePluginCacheSegment(rest.slice(0, dot))
}
