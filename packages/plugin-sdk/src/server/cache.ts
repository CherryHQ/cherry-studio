export interface PluginCacheHandle {
  get<T>(key: string): T | undefined
  set<T>(key: string, value: T, opts?: { ttlMs?: number }): void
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
  set(key: string, value: T, options?: { readonly ttlMs?: number }): void
  delete(
    key: string,
    options?: { readonly beforeSeq?: number; readonly persist?: boolean; readonly persistKey?: string }
  ): void
  clear(): void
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
}

export interface PluginCacheHandles {
  readonly memoryCache: PluginCacheHandle
  readonly persistCache?: PluginCacheHandle
  readonly allocateSeq?: () => number
}

const CACHE_EPOCH_KEY = '__plugin_cache_epoch__'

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

function safeWrite<T>(cache: PluginCacheHandle | undefined, key: string, value: T, ttlMs: number | undefined): void {
  if (!cache) return
  try {
    cache.set(key, value, ttlMs !== undefined ? { ttlMs } : undefined)
  } catch {
    // Cache writes are best-effort.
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

/**
 * Creates a plugin-scoped cache factory that combines a fast memory tier with an
 * optional disposable disk tier. Namespaces provide TTLs, single-flight reads,
 * forced refresh ordering, epoch fencing after host cache clears, and optional
 * persisted fallbacks.
 */
export function createPluginCache(handles: PluginCacheHandles): PluginCacheFactory {
  const { memoryCache, persistCache } = handles
  let cacheEpochSeq = 0
  let activeEpoch: string | null = null
  let localFlightSeq = 0
  const allocateSeq =
    handles.allocateSeq ??
    (() => {
      localFlightSeq += 1
      return localFlightSeq
    })
  const namespaceCleanups = new Set<() => void>()
  const namespaceBeforeCleanups = new Set<(beforeSeq: number) => void>()

  const clearLocalState = (): void => {
    for (const cleanup of [...namespaceCleanups]) cleanup()
  }

  const getCacheEpoch = (): string => {
    const existing = memoryCache.get<string>(CACHE_EPOCH_KEY)
    if (existing) {
      if (activeEpoch !== null && existing !== activeEpoch) {
        activeEpoch = existing
        clearLocalState()
      } else if (activeEpoch === null) {
        activeEpoch = existing
      }
      return existing
    }
    if (activeEpoch !== null) {
      clearLocalState()
    }
    cacheEpochSeq += 1
    const next = `epoch-${cacheEpochSeq}`
    activeEpoch = next
    memoryCache.set(CACHE_EPOCH_KEY, next)
    return next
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

    const cleanup = (): void => {
      namespaceGeneration += 1
      invalidateAllFlights()
      for (const fullKey of keys) {
        memoryCache.delete(fullKey)
      }
      keys.clear()
      inFlight.clear()
    }
    namespaceCleanups.add(cleanup)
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
    })

    const writeEntry = (key: string, value: T, ttlMs: number | undefined): void => {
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

    const setEntry = (key: string, value: T, ttlMs: number | undefined): void => {
      invalidateKeyFlights(key)
      inFlight.delete(key)
      writeEntry(key, value, ttlMs)
    }

    const deleteEntry = (
      key: string,
      options?: { readonly beforeSeq?: number; readonly persist?: boolean; readonly persistKey?: string }
    ): void => {
      const fullKey = fullKeyOf(key)
      keys.delete(fullKey)
      memoryCache.delete(fullKey)
      const currentFlight = inFlight.get(key)
      if (currentFlight && (options?.beforeSeq === undefined || currentFlight.seq < options.beforeSeq)) {
        inFlight.delete(key)
      }
      invalidateKeyFlights(key, options?.beforeSeq)
      if (options?.persist) {
        const resolvedPersistKey = options.persistKey ?? persistKeyOf(key)
        persistedKeys.delete(resolvedPersistKey)
        safeDelete(persistCache, resolvedPersistKey)
      }
    }

    const clear = (): void => {
      namespaceGeneration += 1
      invalidateAllFlights()
      for (const fullKey of keys) {
        memoryCache.delete(fullKey)
      }
      keys.clear()
      inFlight.clear()
    }

    const clearPersist = (): void => {
      if (!persistCache) return
      if (persistCache.deletePrefix) {
        try {
          persistCache.deletePrefix(persistKeyPrefix)
        } catch {
          // Ignore persist clear failures.
        }
        persistedKeys.clear()
        return
      }
      for (const persistKey of [...persistedKeys]) {
        safeDelete(persistCache, persistKey)
      }
      persistedKeys.clear()
    }

    const read = async (
      key: string,
      loader: (loadSignal: AbortSignal | undefined, flight: PluginCacheFlightContext) => Promise<T>,
      options?: PluginCacheReadOptions<T>
    ): Promise<PluginCacheReadResult<T>> => {
      const signal = options?.signal
      if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
      const epoch = getCacheEpoch()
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
              return { value, source: 'persist' }
            }
          }
        }

        const existingFlight = inFlight.get(key)
        if (existingFlight) {
          return { value: await withAbortSignal(existingFlight.promise, signal), source: 'loader' }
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
        memoryCache.get<string>(CACHE_EPOCH_KEY) === epoch && namespaceGeneration === flightNsGen && !token.invalidated

      const flight: PluginCacheFlightContext = {
        seq: token.seq,
        isCurrent: isFlightCurrent,
        invalidate: () => {
          token.invalidated = true
        }
      }

      let rawPending: Promise<T>
      try {
        rawPending = loader(force ? signal : undefined, flight)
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
                }
                writeEntry(key, value, ttlMs)
              }
              if (shouldCache && persistAllowed && (options?.shouldPersist?.(value) ?? true)) {
                safeWrite(persistCache, resolvedPersistKey, value, persistTtlMs)
                persistedKeys.add(resolvedPersistKey)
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
        })

      if (!force) {
        inFlight.set(key, { promise: pending, seq: token.seq, cacheSeq: token.cacheSeq })
      }
      return { value: await withAbortSignal(pending, signal), source: 'loader' }
    }

    return {
      get: (key) => {
        getCacheEpoch()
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
      set: (key, value, options) => setEntry(key, value, options?.ttlMs ?? defaultTtlMs),
      delete: deleteEntry,
      clear,
      clearPersist,
      read
    }
  }

  return {
    namespace: <T>(name: string, options?: PluginCacheNamespaceOptions) => createNamespace<T>(name, options),
    allocateSeq,
    invalidateBefore: (beforeSeq: number) => {
      const epoch = getCacheEpoch()
      memoryCache.clear()
      memoryCache.set(CACHE_EPOCH_KEY, epoch)
      for (const cleanup of [...namespaceBeforeCleanups]) cleanup(beforeSeq)
    }
  }
}
