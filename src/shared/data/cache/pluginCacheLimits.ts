/**
 * Bounds for plugin-owned caches. Disposable caches are isolated per plugin;
 * durable state belongs in `ctx.storage` instead.
 */
export const PLUGIN_MEMORY_CACHE_MAX_ENTRIES = 500

/** Soft safety ceiling for one plugin's disk-backed persist cache (1 GiB). */
export const PLUGIN_PERSIST_CACHE_MAX_BYTES = 1024 * 1024 * 1024

const jsonTextEncoder = new TextEncoder()

/** Returns the serialized UTF-8 byte length, or `null` when the value is not JSON-serializable. */
export function getJsonByteLength(value: unknown): number | null {
  try {
    const json = JSON.stringify(value)
    if (json === undefined) return null
    return jsonTextEncoder.encode(json).length
  } catch {
    return null
  }
}
