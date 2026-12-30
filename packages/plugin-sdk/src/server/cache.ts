/** Disposable entries. Acquire a handle before each capture so clearing the cache fences late saves. */
export interface PluginCache {
  namespace<T>(name: string, options?: PluginCacheNamespaceOptions): PluginCacheNamespace<T>
}

export interface PluginCacheNamespaceOptions {
  /** Save JSON snapshots across activations. The default is memory only. */
  readonly persist?: boolean
  readonly ttlMs?: number
  readonly maxEntries?: number
}

export interface PluginCacheNamespace<T> {
  get(key: string): T | undefined
  /** False if the capture expired, its activation ended or the host could not store the value. */
  set(key: string, value: T): boolean
  delete(key: string): void
  clear(): void
}
