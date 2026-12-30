export interface ExtensionPolicy {
  readonly cardinality?: 'one' | 'many'
  readonly maxPerPlugin?: number
}

export interface ExtensionPoint<T> {
  readonly id: string
  readonly policy: ExtensionPolicy
  readonly __contribution?: T
}

export interface PluginExtension<T = unknown> {
  point: ExtensionPoint<T>
  contribution: T
}

export interface PluginBarrierSnapshot {
  readonly registered: boolean
  readonly active: boolean
  readonly generation: number
  /** Renderer-local monotonic invalidation barrier (advances on local disable/disposal and clears). */
  readonly cacheEpoch: number
  /** Authoritative Main-process cache epoch mirrored strictly from Main messages (never bumped locally). */
  readonly mainCacheEpoch: number
}
