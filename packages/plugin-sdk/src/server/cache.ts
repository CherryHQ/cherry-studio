export interface PluginCacheHandle {
  get<T>(key: string): T | undefined
  /** Return `false` to signal a rejected write (e.g. persist quota exceeded). */
  set<T>(key: string, value: T, opts?: { ttlMs?: number }): unknown
  delete(key: string): void
  clear(): void
  deletePrefix?(prefix: string): void
}

export interface PluginCacheFlightContext {
  readonly seq: number
  isCurrent(): boolean
  invalidate(): void
}

export interface PluginCacheReadOptions<T> {
  readonly ttlMs?: number
  readonly persistTtlMs?: number
  readonly force?: boolean
  readonly signal?: AbortSignal
  readonly persistKey?: string
  readonly shouldCache?: (value: T) => boolean
  readonly shouldPersist?: (value: T) => boolean
  readonly shouldUsePersisted?: (value: T) => boolean
  readonly onCommit?: (value: T, flight: PluginCacheFlightContext) => void
  readonly onError?: (error: unknown, flight: PluginCacheFlightContext) => void
  readonly overrideSeq?: number
}

export interface PluginCacheReadResult<T> {
  readonly value: T
  readonly source: 'memory' | 'persist' | 'loader'
}

export interface PluginCacheNamespaceOptions {
  readonly maxEntries?: number
  readonly ttlMs?: number
  readonly persist?: boolean
  readonly persistTtlMs?: number
  readonly persistKeyPrefix?: string
}

export interface PluginCacheNamespace<T> {
  get(key: string): T | undefined
  set(
    key: string,
    value: T,
    options?: {
      readonly ttlMs?: number
      readonly persist?: boolean
      readonly persistTtlMs?: number
      readonly persistKey?: string
    }
  ): void
  delete(
    key: string,
    options?: { readonly beforeSeq?: number; readonly persist?: boolean; readonly persistKey?: string }
  ): void
  clear(options?: { readonly persist?: boolean }): void
  clearPersist(): void
  read(
    key: string,
    loader: (loadSignal: AbortSignal | undefined, flight: PluginCacheFlightContext) => Promise<T>,
    options?: PluginCacheReadOptions<T>
  ): Promise<PluginCacheReadResult<T>>
}

export interface PluginCacheFactory {
  namespace<T>(name: string, options?: PluginCacheNamespaceOptions): PluginCacheNamespace<T>
  /** Allocates the next flight sequence number shared across this factory's namespaces. */
  allocateSeq(): number
  /** Clears memory entries and fences flights with seq < beforeSeq while preserving newer flights. */
  invalidateBefore(beforeSeq: number): void
  /** Invalidates all namespaces and flights under this factory (optionally clearing persist too). */
  invalidateAll(options?: { readonly persist?: boolean }): void
  /** Returns the current monotonic cache epoch observed by this factory. */
  getEpoch(): number
}

export interface PluginCacheHandles {
  readonly memoryCache: PluginCacheHandle
  readonly persistCache?: PluginCacheHandle
  /** Out-of-band host cache epoch (never stored inside bounded memoryCache maps). */
  readonly getEpoch?: () => number
  /** Host activation guard; returns false once the plugin session is disposed/stale. */
  readonly isActive?: () => boolean
  readonly allocateSeq?: () => number
}

function withAbortSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    void promise.catch(() => {})
    return Promise.reject(signal.reason ?? new Error('Aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

function safeRead<T>(cache: PluginCacheHandle | undefined, key: string): T | undefined {
  if (!cache) return undefined
  try {
    return cache.get<T>(key)
  } catch {
    return undefined
  }
}

function safeWrite<T>(cache: PluginCacheHandle | undefined, key: string, value: T, ttlMs: number | undefined): boolean {
  if (!cache) return false
  try {
    const result = cache.set(key, value, ttlMs !== undefined ? { ttlMs } : undefined)
    return result !== false
  } catch {
    return false
  }
}

function safeDelete(cache: PluginCacheHandle | undefined, key: string): void {
  if (!cache) return
  try {
    cache.delete(key)
  } catch {
    // Cache deletes are best-effort.
  }
}

function safeDeletePrefix(cache: PluginCacheHandle | undefined, prefix: string, trackedKeys: Set<string>): void {
  if (!cache) return
  if (cache.deletePrefix) {
    try {
      cache.deletePrefix(prefix)
    } catch {
      // Best-effort prefix clear.
    }
    // Also remove tracked out-of-prefix persistKey aliases owned by this namespace.
    for (const key of [...trackedKeys]) {
      if (!key.startsWith(prefix)) safeDelete(cache, key)
    }
    trackedKeys.clear()
    return
  }
  for (const key of [...trackedKeys]) {
    safeDelete(cache, key)
  }
  trackedKeys.clear()
}

/**
 * Creates a plugin-scoped cache factory combining a fast memory tier with an
 * optional disposable disk tier. Namespaces are singletons per name and share
 * out-of-band host epoch fencing, coherent L1/L2 operations, single-flight
 * coalescing, and forced-refresh ordering.
 */
export function createPluginCache(handles: PluginCacheHandles): PluginCacheFactory {
  const { memoryCache, persistCache } = handles
  const isActive = handles.isActive ?? (() => true)
  let localEpoch = 0
  let localFlightSeq = 0
  const allocateSeq =
    handles.allocateSeq ??
    (() => {
      localFlightSeq += 1
      return localFlightSeq
    })

  const currentEpoch = (): number => (handles.getEpoch ? handles.getEpoch() : 0) + localEpoch
  let lastObservedEpoch = currentEpoch()

  const namespaces = new Map<string, PluginCacheNamespace<any>>()
  const namespaceEpochResets = new Set<(persistCleared: boolean) => void>()
  const namespaceBeforeCleanups = new Set<(beforeSeq: number) => void>()

  const syncEpoch = (persistCleared = true): number => {
    const epoch = currentEpoch()
    if (epoch !== lastObservedEpoch) {
      lastObservedEpoch = epoch
      for (const reset of [...namespaceEpochResets]) reset(persistCleared)
    }
    return epoch
  }

  function createNamespace<T>(name: string, namespaceOptions?: PluginCacheNamespaceOptions): PluginCacheNamespace<T> {
    interface FlightToken {
      readonly seq: number
      readonly cacheSeq: number
      invalidated: boolean
    }

    interface InFlightEntry {
      readonly promise: Promise<T>
      readonly seq: number
      readonly cacheSeq: number
      readonly epoch: number
      readonly nsGen: number
    }

    const memoryPrefix = `${name}\0`
    const persistKeyPrefix = namespaceOptions?.persistKeyPrefix ?? `${name}\0`
    const maxEntries = namespaceOptions?.maxEntries ?? Number.POSITIVE_INFINITY
    const defaultTtlMs = namespaceOptions?.ttlMs
    const defaultPersistTtlMs = namespaceOptions?.persistTtlMs
    const persistEnabledByDefault = namespaceOptions?.persist === true
    const keys = new Set<string>()
    const persistedKeys = new Set<string>()
    const inFlight = new Map<string, InFlightEntry>()
    const inFlightForce = new Map<string, InFlightEntry>()
    const activeFlights = new Map<string, Set<FlightToken>>()
    let namespaceGeneration = 0

    const fullKeyOf = (key: string): string => `${memoryPrefix}${key}`
    const persistKeyOf = (key: string): string => `${persistKeyPrefix}${key}`

    const invalidateKeyFlights = (key: string, beforeSeq?: number): void => {
      const flights = activeFlights.get(key)
      if (!flights) return
      for (const token of flights) {
        if (beforeSeq === undefined || token.seq < beforeSeq) {
          token.invalidated = true
        }
      }
    }

    const invalidateAllFlights = (): void => {
      for (const flights of activeFlights.values()) {
        for (const token of flights) token.invalidated = true
      }
      activeFlights.clear()
    }

    const resetLocal = (persistCleared: boolean): void => {
      namespaceGeneration += 1
      invalidateAllFlights()
      keys.clear()
      if (persistCleared) {
        persistedKeys.clear()
      }
      inFlight.clear()
      inFlightForce.clear()
    }
    namespaceEpochResets.add(resetLocal)

    namespaceBeforeCleanups.add((beforeSeq) => {
      keys.clear()
      for (const flights of activeFlights.values()) {
        for (const token of flights) {
          if (token.seq < beforeSeq) token.invalidated = true
        }
      }
      for (const [key, entry] of inFlight) {
        if (entry.seq < beforeSeq) inFlight.delete(key)
      }
      for (const [key, entry] of inFlightForce) {
        if (entry.seq < beforeSeq) inFlightForce.delete(key)
      }
    })

    const writeMemoryEntry = (key: string, value: T, ttlMs: number | undefined): void => {
      const fullKey = fullKeyOf(key)
      if (keys.has(fullKey)) {
        keys.delete(fullKey)
      } else {
        while (keys.size >= maxEntries) {
          const oldest = keys.values().next().value
          if (oldest === undefined) break
          keys.delete(oldest)
          memoryCache.delete(oldest)
        }
      }
      keys.add(fullKey)
      memoryCache.set(fullKey, { value }, ttlMs !== undefined ? { ttlMs } : undefined)
    }

    const setEntry = (
      key: string,
      value: T,
      options?: {
        readonly ttlMs?: number
        readonly persist?: boolean
        readonly persistTtlMs?: number
        readonly persistKey?: string
      }
    ): void => {
      syncEpoch()
      if (!isActive()) return
      invalidateKeyFlights(key)
      inFlight.delete(key)
      inFlightForce.delete(key)
      writeMemoryEntry(key, value, options?.ttlMs ?? defaultTtlMs)

      if (!persistCache) return
      const resolvedPersistKey = options?.persistKey ?? persistKeyOf(key)
      const shouldWritePersist =
        options?.persist === true ||
        options?.persistTtlMs !== undefined ||
        (persistEnabledByDefault && options?.persist !== false)
      if (shouldWritePersist) {
        if (safeWrite(persistCache, resolvedPersistKey, value, options?.persistTtlMs ?? defaultPersistTtlMs)) {
          persistedKeys.add(resolvedPersistKey)
        } else {
          // Persist rejected (e.g. quota exceeded): evict older disk copy so memory eviction never resurrects stale data.
          persistedKeys.delete(resolvedPersistKey)
          safeDelete(persistCache, resolvedPersistKey)
        }
      } else {
        // Keep L1/L2 coherent: drop any older persisted copy so memory expiry cannot resurrect stale data.
        persistedKeys.delete(resolvedPersistKey)
        safeDelete(persistCache, resolvedPersistKey)
      }
    }

    const deleteEntry = (
      key: string,
      options?: { readonly beforeSeq?: number; readonly persist?: boolean; readonly persistKey?: string }
    ): void => {
      syncEpoch()
      const fullKey = fullKeyOf(key)
      keys.delete(fullKey)
      memoryCache.delete(fullKey)
      const currentFlight = inFlight.get(key)
      if (currentFlight && (options?.beforeSeq === undefined || currentFlight.seq < options.beforeSeq)) {
        inFlight.delete(key)
      }
      const currentForce = inFlightForce.get(key)
      if (currentForce && (options?.beforeSeq === undefined || currentForce.seq < options.beforeSeq)) {
        inFlightForce.delete(key)
      }
      invalidateKeyFlights(key, options?.beforeSeq)
      if (persistCache && options?.persist !== false) {
        const resolvedPersistKey = options?.persistKey ?? persistKeyOf(key)
        if (options?.persist === true || persistEnabledByDefault || persistedKeys.has(resolvedPersistKey)) {
          persistedKeys.delete(resolvedPersistKey)
          safeDelete(persistCache, resolvedPersistKey)
        }
      }
    }

    const clear = (options?: { readonly persist?: boolean }): void => {
      syncEpoch()
      namespaceGeneration += 1
      invalidateAllFlights()
      safeDeletePrefix(memoryCache, memoryPrefix, keys)
      inFlight.clear()
      inFlightForce.clear()
      if (options?.persist !== false) {
        safeDeletePrefix(persistCache, persistKeyPrefix, persistedKeys)
      }
    }

    const clearPersist = (): void => {
      syncEpoch()
      safeDeletePrefix(persistCache, persistKeyPrefix, persistedKeys)
    }

    const read = async (
      key: string,
      loader: (loadSignal: AbortSignal | undefined, flight: PluginCacheFlightContext) => Promise<T>,
      options?: PluginCacheReadOptions<T>
    ): Promise<PluginCacheReadResult<T>> => {
      const signal = options?.signal
      if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
      const epoch = syncEpoch()
      const fullKey = fullKeyOf(key)
      const force = options?.force === true
      const ttlMs = options?.ttlMs ?? defaultTtlMs
      const persistTtlMs = options?.persistTtlMs ?? defaultPersistTtlMs
      const persistAllowed = Boolean(persistCache) && (persistEnabledByDefault || options?.persistTtlMs !== undefined)
      const resolvedPersistKey = options?.persistKey ?? persistKeyOf(key)

      if (!force) {
        const boxed = memoryCache.get<{ readonly value: T }>(fullKey)
        if (boxed) {
          keys.delete(fullKey)
          keys.add(fullKey)
          return { value: boxed.value, source: 'memory' }
        }
        keys.delete(fullKey)

        if (persistAllowed && persistCache) {
          const raw = safeRead<unknown>(persistCache, resolvedPersistKey)
          if (raw !== undefined) {
            const value = raw as T
            if (options?.shouldUsePersisted?.(value) ?? true) {
              persistedKeys.add(resolvedPersistKey)
              if (isActive() && (options?.shouldCache?.(value) ?? true)) {
                writeMemoryEntry(key, value, ttlMs)
              }
              return { value, source: 'persist' }
            }
          }
        }

        const existingForce = inFlightForce.get(key)
        if (existingForce && existingForce.epoch === epoch && existingForce.nsGen === namespaceGeneration) {
          return { value: await withAbortSignal(existingForce.promise, signal), source: 'loader' }
        }
        const existingFlight = inFlight.get(key)
        if (existingFlight && existingFlight.epoch === epoch && existingFlight.nsGen === namespaceGeneration) {
          return { value: await withAbortSignal(existingFlight.promise, signal), source: 'loader' }
        }
      } else if (options?.overrideSeq === undefined) {
        const existingForce = inFlightForce.get(key)
        if (existingForce && existingForce.epoch === epoch && existingForce.nsGen === namespaceGeneration) {
          return { value: await withAbortSignal(existingForce.promise, signal), source: 'loader' }
        }
      }

      const flightNsGen = namespaceGeneration
      const seq = options?.overrideSeq ?? allocateSeq()
      const cacheSeq = force || options?.overrideSeq !== undefined ? seq : 0
      const token: FlightToken = { seq, cacheSeq, invalidated: false }
      let flights = activeFlights.get(key)
      if (!flights) {
        flights = new Set()
        activeFlights.set(key, flights)
      }
      flights.add(token)

      const releaseToken = (): void => {
        const keyFlights = activeFlights.get(key)
        if (!keyFlights) return
        keyFlights.delete(token)
        if (keyFlights.size === 0) activeFlights.delete(key)
      }

      const isFlightCurrent = (): boolean =>
        isActive() && currentEpoch() === epoch && namespaceGeneration === flightNsGen && !token.invalidated

      const flight: PluginCacheFlightContext = {
        seq: token.seq,
        isCurrent: isFlightCurrent,
        invalidate: () => {
          token.invalidated = true
        }
      }

      let rawPending: Promise<T>
      try {
        // Shared in-flight reads isolate per-caller aborts via withAbortSignal; only
        // explicit uncoalesced overrideSeq calls forward a caller signal directly.
        rawPending = loader(force && options?.overrideSeq !== undefined ? signal : undefined, flight)
      } catch (error) {
        releaseToken()
        throw error
      }

      const pending = rawPending
        .then(
          (value) => {
            if (isFlightCurrent()) {
              const shouldCache = options?.shouldCache?.(value) ?? true
              // Commit side effects first so stale-identity rejection fences this flight before writes.
              options?.onCommit?.(value, flight)
              if (!isFlightCurrent()) {
                return value
              }
              if (shouldCache) {
                if (token.cacheSeq > 0) {
                  for (const other of activeFlights.get(key) ?? []) {
                    if (other.cacheSeq < token.cacheSeq) other.invalidated = true
                  }
                  const currentFlight = inFlight.get(key)
                  if (currentFlight && currentFlight.cacheSeq < token.cacheSeq) {
                    inFlight.delete(key)
                  }
                  const currentForce = inFlightForce.get(key)
                  if (currentForce && currentForce.cacheSeq < token.cacheSeq) {
                    inFlightForce.delete(key)
                  }
                }
                writeMemoryEntry(key, value, ttlMs)
                if (persistAllowed && (options?.shouldPersist?.(value) ?? true)) {
                  if (safeWrite(persistCache, resolvedPersistKey, value, persistTtlMs)) {
                    persistedKeys.add(resolvedPersistKey)
                  } else {
                    persistedKeys.delete(resolvedPersistKey)
                    safeDelete(persistCache, resolvedPersistKey)
                  }
                } else if (persistCache && persistedKeys.has(resolvedPersistKey)) {
                  persistedKeys.delete(resolvedPersistKey)
                  safeDelete(persistCache, resolvedPersistKey)
                }
              }
            }
            return value
          },
          (error) => {
            if (isFlightCurrent()) {
              options?.onError?.(error, flight)
            }
            throw error
          }
        )
        .finally(() => {
          releaseToken()
          if (inFlight.get(key)?.promise === pending) {
            inFlight.delete(key)
          }
          if (inFlightForce.get(key)?.promise === pending) {
            inFlightForce.delete(key)
          }
        })

      const entry: InFlightEntry = {
        promise: pending,
        seq: token.seq,
        cacheSeq: token.cacheSeq,
        epoch,
        nsGen: flightNsGen
      }
      if (force) {
        if (options?.overrideSeq === undefined) {
          inFlightForce.set(key, entry)
        }
      } else {
        inFlight.set(key, entry)
      }
      return { value: await withAbortSignal(pending, signal), source: 'loader' }
    }

    return {
      get: (key) => {
        syncEpoch()
        const fullKey = fullKeyOf(key)
        const boxed = memoryCache.get<{ readonly value: T }>(fullKey)
        if (!boxed) {
          keys.delete(fullKey)
          return undefined
        }
        keys.delete(fullKey)
        keys.add(fullKey)
        return boxed.value
      },
      set: setEntry,
      delete: deleteEntry,
      clear,
      clearPersist,
      read
    }
  }

  return {
    namespace: <T>(name: string, options?: PluginCacheNamespaceOptions): PluginCacheNamespace<T> => {
      const existing = namespaces.get(name)
      if (existing) return existing as PluginCacheNamespace<T>
      const created = createNamespace<T>(name, options)
      namespaces.set(name, created)
      return created
    },
    allocateSeq,
    invalidateBefore: (beforeSeq: number) => {
      syncEpoch()
      memoryCache.clear()
      for (const cleanup of [...namespaceBeforeCleanups]) cleanup(beforeSeq)
    },
    invalidateAll: (options?: { readonly persist?: boolean }) => {
      const clearPersistTier = options?.persist !== false
      localEpoch += 1
      syncEpoch(clearPersistTier)
      memoryCache.clear()
      if (clearPersistTier && persistCache) {
        try {
          persistCache.clear()
        } catch {
          // Best-effort persist clear.
        }
      }
    },
    getEpoch: () => syncEpoch()
  }
}
