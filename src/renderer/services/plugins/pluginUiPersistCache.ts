import { isEqual } from 'es-toolkit/compat'

import { assertPluginValueCloneable, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { cacheService } from '@data/CacheService'
import { loggerService } from '@logger'

import { encodePluginCacheSegment } from './pluginUiSharedCache'

const logger = loggerService.withContext('PluginUiPersistCache')
const STORAGE_PREFIX = 'cherry.plugin.ui_persist_cache.'
const META_PREFIX = 'cherry.plugin.ui_persist_meta.'
const LEGACY_CACHE_KEY = 'plugin.ui_persist_cache'
const TOMBSTONE_JSON = JSON.stringify({ d: 1 })
const MAX_PERSIST_DEPTH = 32

interface PluginPersistMeta {
  readonly e: number
  readonly r?: 1
  readonly b?: string
  readonly c?: number
}

interface PluginUiPersistState {
  readonly storageKey: string
  readonly metaKey: string
  meta: PluginPersistMeta
  readonly entries: Map<string, unknown>
  readonly tombstones: Set<string>
  readonly listeners: Set<() => void>
}

export interface ClearPluginUiPersistCacheOptions {
  readonly broadcast?: boolean
  readonly clearToken?: {
    readonly bootId?: string
    readonly cacheEpoch?: number
  }
}

const states = new Map<string, PluginUiPersistState>()
let syncListenerInstalled = false

/** Bijective UTF-16 hex encoding preserves BOMs (`\uFEFF`), surrogates, and special keys losslessly. */
function encodePersistEntrySegment(value: string): string {
  if (value.length === 0) return '_'
  let encoded = ''
  for (let i = 0; i < value.length; i += 1) {
    encoded += value.charCodeAt(i).toString(16).padStart(4, '0')
  }
  return encoded
}

function decodePersistEntrySegment(encoded: string): string | null {
  if (encoded === '_') return ''
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !/^[0-9a-f]+$/i.test(encoded)) return null
  let decoded = ''
  for (let i = 0; i < encoded.length; i += 4) {
    decoded += String.fromCharCode(Number.parseInt(encoded.slice(i, i + 4), 16))
  }
  return decoded
}

export function pluginUiPersistCacheStorageKey(pluginId: string): string {
  return `${STORAGE_PREFIX}${encodePluginCacheSegment(pluginId)}`
}

export function pluginUiPersistCacheMetaStorageKey(pluginId: string): string {
  return `${META_PREFIX}${encodePluginCacheSegment(pluginId)}`
}

function entryStorageKeyFromPrefix(storageKey: string, epoch: number, entryKey: string): string {
  return `${storageKey}.e${epoch}.${encodePersistEntrySegment(entryKey)}`
}

export function pluginUiPersistCacheEntryStorageKey(pluginId: string, entryKey: string, epoch?: number): string {
  const resolvedEpoch = epoch ?? readCurrentMetaEpoch(pluginId)
  return entryStorageKeyFromPrefix(pluginUiPersistCacheStorageKey(pluginId), resolvedEpoch, entryKey)
}

function parseEntrySuffix(suffix: string): { readonly epoch: number; readonly entryKey: string } | null {
  const epochMatch = /^e(\d+)\.([0-9a-f]+|_)$/i.exec(suffix)
  if (epochMatch) {
    const epoch = Number.parseInt(epochMatch[1], 10)
    const entryKey = decodePersistEntrySegment(epochMatch[2])
    if (!Number.isSafeInteger(epoch) || epoch < 0 || entryKey === null) return null
    return { epoch, entryKey }
  }
  const legacyKey = decodePersistEntrySegment(suffix)
  if (legacyKey !== null) {
    return { epoch: -1, entryKey: legacyKey }
  }
  return null
}

function getStorageWithStatus(): { readonly storage: Storage | null; readonly blocked: boolean } {
  if (typeof window === 'undefined') return { storage: null, blocked: false }
  try {
    return { storage: window.localStorage ?? null, blocked: false }
  } catch {
    return { storage: null, blocked: true }
  }
}

function getStorage(): Storage | null {
  return getStorageWithStatus().storage
}

function readPlainRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function readPluginMeta(storage: Storage | null, metaKey: string): PluginPersistMeta {
  if (!storage) return { e: 0 }
  try {
    const raw = storage.getItem(metaKey)
    if (!raw) return { e: 0 }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { e: 0 }
    const rec = parsed as Record<string, unknown>
    const e = typeof rec.e === 'number' && Number.isSafeInteger(rec.e) && rec.e >= 0 ? rec.e : 0
    const r = rec.r === 1 ? (1 as const) : undefined
    const b = typeof rec.b === 'string' && rec.b.length > 0 ? rec.b : undefined
    const c = typeof rec.c === 'number' && Number.isSafeInteger(rec.c) && rec.c >= 0 ? rec.c : undefined
    return {
      e,
      ...(r !== undefined ? { r } : {}),
      ...(b !== undefined ? { b } : {}),
      ...(c !== undefined ? { c } : {})
    }
  } catch {
    return { e: 0 }
  }
}

function readCurrentMetaEpoch(pluginId: string): number {
  const existing = states.get(pluginId)
  if (existing) return existing.meta.e
  return readPluginMeta(getStorage(), pluginUiPersistCacheMetaStorageKey(pluginId)).e
}

function notifyState(state: PluginUiPersistState): void {
  for (const listener of [...state.listeners]) {
    try {
      listener()
    } catch (error) {
      logger.warn('Plugin UI persist cache subscriber failed', error as Error)
    }
  }
}

function listPluginEntryStorageKeys(storage: Storage, storageKey: string): string[] {
  const prefix = `${storageKey}.`
  const matched: string[] = []
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i)
      if (key?.startsWith(prefix)) matched.push(key)
    }
  } catch {
    return matched
  }
  return matched
}

function savePluginMeta(
  storage: Storage | null,
  storageKey: string,
  metaKey: string,
  meta: PluginPersistMeta,
  evictUpToEpoch?: number,
  storageBlocked = false
): boolean {
  if (!storage) {
    if (storageBlocked) {
      logger.warn('Failed to persist plugin UI persist cache metadata: storage access is blocked')
      return false
    }
    return true
  }
  const encoded = JSON.stringify(meta)
  try {
    storage.setItem(metaKey, encoded)
    return true
  } catch (error) {
    // Under quota exhaustion during clear, reclaim strictly older entries (<= prevEpoch) before retrying meta.
    if (evictUpToEpoch !== undefined) {
      const prefix = `${storageKey}.`
      for (const itemKey of listPluginEntryStorageKeys(storage, storageKey)) {
        const parsed = parseEntrySuffix(itemKey.slice(prefix.length))
        if (!parsed || parsed.epoch > evictUpToEpoch) continue
        try {
          storage.removeItem(itemKey)
        } catch {
          continue
        }
        try {
          storage.setItem(metaKey, encoded)
          return true
        } catch {
          // Keep reclaiming older entries until meta fits.
        }
      }
    }
    logger.warn('Failed to persist plugin UI persist cache metadata', error as Error)
    return false
  }
}

/** Deletes only entries strictly older than `currentEpoch` (plus unversioned legacy entries), never newer-epoch writes. */
function gcOlderEpochEntries(storage: Storage | null, storageKey: string, currentEpoch: number): void {
  if (!storage) return
  const prefix = `${storageKey}.`
  for (const itemKey of listPluginEntryStorageKeys(storage, storageKey)) {
    const parsed = parseEntrySuffix(itemKey.slice(prefix.length))
    if (!parsed || parsed.epoch >= currentEpoch) continue
    try {
      storage.removeItem(itemKey)
    } catch {
      // Ignore blocked storage.
    }
  }
  if (currentEpoch > 0) {
    try {
      storage.removeItem(storageKey)
    } catch {
      // Ignore blocked storage.
    }
  }
}

function visitJsonSafeValue(
  value: unknown,
  visiting: WeakSet<object>,
  visited: WeakSet<object>,
  depth: number,
  allowUndefined: boolean
): void {
  if (value === null) return
  if (value === undefined) {
    if (allowUndefined) return
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      'Plugin persist cache arrays cannot contain undefined elements',
      { outcome: 'not-dispatched' }
    )
  }
  const type = typeof value
  if (type === 'string' || type === 'boolean') return
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin persist cache values must be finite numbers', {
        outcome: 'not-dispatched'
      })
    }
    return
  }
  if (type !== 'object') {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Plugin persist cache value contains non-JSON ${type}`, {
      outcome: 'not-dispatched'
    })
  }
  if (depth > MAX_PERSIST_DEPTH) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      `Plugin persist cache value exceeds max nesting depth (${MAX_PERSIST_DEPTH})`,
      { outcome: 'not-dispatched' }
    )
  }
  const obj = value
  if (visiting.has(obj)) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      'Plugin persist cache value contains a circular reference',
      {
        outcome: 'not-dispatched'
      }
    )
  }
  if (visited.has(obj)) return

  visiting.add(obj)
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) {
      visitJsonSafeValue(obj[i], visiting, visited, depth + 1, false)
    }
  } else {
    const proto = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) {
      const name = obj.constructor?.name ?? 'object'
      throw new PluginError(
        PluginErrorCode.INVALID_ARGUMENT,
        `Plugin persist cache only supports JSON-safe plain objects and primitives (received ${name})`,
        { outcome: 'not-dispatched' }
      )
    }
    if (Object.getOwnPropertySymbols(obj).length > 0) {
      throw new PluginError(
        PluginErrorCode.INVALID_ARGUMENT,
        'Plugin persist cache value contains non-JSON symbol keys',
        { outcome: 'not-dispatched' }
      )
    }
    for (const item of Object.values(obj as Record<string, unknown>)) {
      visitJsonSafeValue(item, visiting, visited, depth + 1, true)
    }
  }
  visiting.delete(obj)
  visited.add(obj)
}

function serializePersistEnvelope(value: unknown): { readonly json: string; readonly detached: unknown } {
  // Reject non-JSON types (Date, RegExp, Map, Set, BigInt, NaN, custom classes) AND Proxies before mutating state.
  visitJsonSafeValue(value, new WeakSet(), new WeakSet(), 0, false)
  assertPluginValueCloneable(value, 'Plugin persist cache value')
  let json: string | undefined
  try {
    json = JSON.stringify({ v: value })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      `Plugin persist cache value is not JSON-serializable: ${detail}`,
      { outcome: 'not-dispatched' }
    )
  }
  if (json === undefined) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin persist cache value is not JSON-serializable', {
      outcome: 'not-dispatched'
    })
  }
  const detached = (JSON.parse(json) as { readonly v?: unknown }).v
  return { json, detached }
}

function parseStoredEntry(
  raw: string
): { readonly kind: 'tombstone' } | { readonly kind: 'value'; readonly value: unknown } {
  const parsed: unknown = JSON.parse(raw)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>
    if (Object.keys(record).length === 1 && record.d === 1) {
      return { kind: 'tombstone' }
    }
    if (Object.keys(record).length === 1 && Object.prototype.hasOwnProperty.call(record, 'v')) {
      return { kind: 'value', value: record.v }
    }
  }
  return { kind: 'value', value: parsed }
}

function saveSerializedEntry(
  storageKey: string,
  epoch: number,
  entryKey: string,
  serializedJson: string | null
): boolean {
  const storage = getStorage()
  if (!storage) return true
  const itemKey = entryStorageKeyFromPrefix(storageKey, epoch, entryKey)
  try {
    if (serializedJson === null) {
      storage.removeItem(itemKey)
    } else {
      storage.setItem(itemKey, serializedJson)
    }
    return true
  } catch (error) {
    logger.warn('Failed to save plugin UI persist cache entry', error as Error)
    return false
  }
}

function migrateEntriesAtomically(
  storageKey: string,
  epoch: number,
  entries: ReadonlyArray<readonly [string, unknown]>
): boolean {
  const storage = getStorage()
  if (!storage) return false
  const writtenKeys: string[] = []
  for (const [entryKey, value] of entries) {
    if (value === undefined) continue
    const itemKey = entryStorageKeyFromPrefix(storageKey, epoch, entryKey)
    try {
      const encoded = JSON.stringify({ v: value })
      if (encoded === undefined) continue
      storage.setItem(itemKey, encoded)
      writtenKeys.push(itemKey)
    } catch (error) {
      logger.warn('Failed to migrate plugin UI persist cache entry; rolling back', error as Error)
      for (const written of writtenKeys) {
        try {
          storage.removeItem(written)
        } catch {
          // Best-effort rollback.
        }
      }
      return false
    }
  }
  return true
}

function mergeMissingLegacyEntries(state: PluginUiPersistState, rawBucket: unknown): Array<readonly [string, unknown]> {
  const missing: Array<readonly [string, unknown]> = []
  for (const [key, value] of Object.entries(readPlainRecord(rawBucket))) {
    if (state.entries.has(key) || state.tombstones.has(key)) continue
    state.entries.set(key, value)
    missing.push([key, value])
  }
  return missing
}

function cleanupTombstones(storage: Storage | null, state: PluginUiPersistState): void {
  if (state.tombstones.size === 0) return
  for (const entryKey of state.tombstones) {
    try {
      storage?.removeItem(entryStorageKeyFromPrefix(state.storageKey, state.meta.e, entryKey))
    } catch {
      // Best-effort tombstone cleanup after durable legacy retirement (`meta.r = 1`).
    }
  }
  state.tombstones.clear()
}

function broadcastKeySync(
  pluginId: string,
  entryKey: string,
  value: unknown,
  logicEpoch: number,
  deleted = false
): void {
  try {
    window.api?.cache?.broadcastSync({
      type: 'plugin-persist',
      key: pluginUiPersistCacheStorageKey(pluginId),
      entryKey,
      value,
      logicEpoch,
      ...(deleted ? { deleted: true } : {})
    })
  } catch {
    // Cross-window sync is best-effort.
  }
}

function broadcastClearSync(pluginId: string, logicEpoch: number): void {
  try {
    window.api?.cache?.broadcastSync({
      type: 'plugin-persist',
      key: pluginUiPersistCacheStorageKey(pluginId),
      value: undefined,
      logicEpoch
    })
  } catch {
    // Cross-window sync is best-effort.
  }
}

function readLegacyPluginBucket(pluginId: string): Record<string, unknown> | null {
  try {
    const legacy = cacheService.getPersist(LEGACY_CACHE_KEY)
    if (!legacy || typeof legacy !== 'object' || !Object.prototype.hasOwnProperty.call(legacy, pluginId)) return null
    return readPlainRecord(legacy[pluginId])
  } catch {
    return null
  }
}

function hasPendingLegacySource(pluginId: string, state: PluginUiPersistState): boolean {
  if (state.meta.e > 0 || state.meta.r === 1) return false
  if (readLegacyPluginBucket(pluginId) !== null) return true
  const storage = getStorage()
  if (!storage) return false
  try {
    const raw = storage.getItem(state.storageKey)
    if (raw !== null && raw !== undefined) return true
  } catch {
    return false
  }
  const prefix = `${state.storageKey}.`
  return listPluginEntryStorageKeys(storage, state.storageKey).some((itemKey) => {
    const parsed = parseEntrySuffix(itemKey.slice(prefix.length))
    return parsed !== null && parsed.epoch === -1
  })
}

const LEGACY_STORAGE_PERSIST_KEY = 'cs_cache_persist'

function removeLegacyBucketDirectlyFromStorage(storage: Storage | null, pluginId: string): void {
  if (!storage) return
  try {
    const raw = storage.getItem(LEGACY_STORAGE_PERSIST_KEY)
    if (!raw) return
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const root = parsed as Record<string, unknown>
    const legacyBucket = root[LEGACY_CACHE_KEY]
    if (!legacyBucket || typeof legacyBucket !== 'object' || Array.isArray(legacyBucket)) return
    if (!Object.prototype.hasOwnProperty.call(legacyBucket, pluginId)) return
    const nextLegacy = { ...(legacyBucket as Record<string, unknown>) }
    delete nextLegacy[pluginId]
    // Strictly shrinks the already-persisted cs_cache_persist JSON without flushing unrelated pending writes.
    storage.setItem(LEGACY_STORAGE_PERSIST_KEY, JSON.stringify({ ...root, [LEGACY_CACHE_KEY]: nextLegacy }))
  } catch {
    // Best-effort direct disk shrink when storage is corrupt or blocked.
  }
}

function retireLegacyPluginBucket(pluginId: string, options?: { readonly syncFlush?: boolean }): void {
  try {
    cacheService.setPersist(LEGACY_CACHE_KEY, (prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, pluginId)) return prev
      const next = { ...prev }
      delete next[pluginId]
      return next
    })
  } catch {
    // Best-effort legacy bucket cleanup in CacheService.
  }
  if (!options?.syncFlush) return
  // Directly shrink the persisted cs_cache_persist JSON without flushing unrelated pending CacheService writes
  // so clear metadata retains maximum remaining storage quota.
  removeLegacyBucketDirectlyFromStorage(getStorage(), pluginId)
}

function hydrateStateForCurrentEpoch(
  storage: Storage | null,
  state: PluginUiPersistState,
  meta: PluginPersistMeta
): void {
  state.meta = meta
  state.entries.clear()
  state.tombstones.clear()
  if (!storage) return
  const prefix = `${state.storageKey}.`
  for (const itemKey of listPluginEntryStorageKeys(storage, state.storageKey)) {
    const parsedSuffix = parseEntrySuffix(itemKey.slice(prefix.length))
    if (!parsedSuffix || parsedSuffix.epoch !== meta.e) continue
    try {
      const stored = storage.getItem(itemKey)
      if (stored !== null && stored !== undefined) {
        const parsed = parseStoredEntry(stored)
        if (parsed.kind === 'tombstone') {
          state.tombstones.add(parsedSuffix.entryKey)
        } else {
          state.entries.set(parsedSuffix.entryKey, parsed.value)
        }
      }
    } catch {
      // Ignore corrupt per-key entry.
    }
  }
}

function syncMetaIfAdvanced(storage: Storage | null, state: PluginUiPersistState): boolean {
  if (!storage) return false
  const diskMeta = readPluginMeta(storage, state.metaKey)
  if (diskMeta.e > state.meta.e) {
    hydrateStateForCurrentEpoch(storage, state, diskMeta)
    return true
  }
  if (diskMeta.e === state.meta.e) {
    state.meta = diskMeta
  }
  return false
}

function installSyncListener(): void {
  if (syncListenerInstalled || typeof window === 'undefined') return
  const onSync = window.api?.cache?.onSync
  if (!onSync) return
  syncListenerInstalled = true
  onSync((message) => {
    if (message.type !== 'plugin-persist') return
    const storage = getStorage()
    if (message.entryKey === undefined && message.value === undefined) {
      for (const state of states.values()) {
        if (state.storageKey !== message.key) continue
        const diskMeta = readPluginMeta(storage, state.metaKey)
        // Preserve the last known logical epoch when storage is unavailable so delayed broadcasts cannot downgrade state.
        const effectiveMeta = storage && diskMeta.e >= state.meta.e ? diskMeta : state.meta
        if (message.logicEpoch !== undefined && effectiveMeta.e > message.logicEpoch) {
          // A newer epoch is already active; only GC entries strictly older than effectiveMeta.e.
          gcOlderEpochEntries(storage, state.storageKey, effectiveMeta.e)
          if (state.meta.e < effectiveMeta.e) {
            hydrateStateForCurrentEpoch(storage, state, effectiveMeta)
            notifyState(state)
          }
          continue
        }
        const targetEpoch = Math.max(effectiveMeta.e, message.logicEpoch ?? effectiveMeta.e)
        gcOlderEpochEntries(storage, state.storageKey, targetEpoch)
        hydrateStateForCurrentEpoch(storage, state, { ...effectiveMeta, e: targetEpoch, r: 1 })
        notifyState(state)
      }
      return
    }
    if (message.entryKey !== undefined) {
      for (const state of states.values()) {
        if (state.storageKey !== message.key) continue
        syncMetaIfAdvanced(storage, state)
        if (message.logicEpoch !== undefined && message.logicEpoch < state.meta.e) {
          // Ignore delayed cross-window write notifications from a superseded logical epoch.
          continue
        }
        if (message.deleted) {
          state.entries.delete(message.entryKey)
        } else {
          state.tombstones.delete(message.entryKey)
          state.entries.set(message.entryKey, message.value)
        }
        notifyState(state)
      }
    }
  })
}

function ensureState(pluginId: string): PluginUiPersistState {
  const existing = states.get(pluginId)
  if (existing) {
    syncMetaIfAdvanced(getStorage(), existing)
    return existing
  }
  installSyncListener()
  const storage = getStorage()
  const storageKey = pluginUiPersistCacheStorageKey(pluginId)
  const metaKey = pluginUiPersistCacheMetaStorageKey(pluginId)
  const meta = readPluginMeta(storage, metaKey)
  const state: PluginUiPersistState = {
    storageKey,
    metaKey,
    meta,
    entries: new Map(),
    tombstones: new Set(),
    listeners: new Set()
  }
  states.set(pluginId, state)

  hydrateStateForCurrentEpoch(storage, state, meta)

  // Legacy sources are only eligible while on initial epoch 0 and before durable `meta.r = 1`.
  if (state.meta.e === 0 && state.meta.r !== 1) {
    let sawLegacySource = false
    let migrationFailed = false
    const unversionedKeysToDelete: string[] = []

    if (storage) {
      // 1. Upgrade any pre-epoch per-key entries (`<storageKey>.<hexKey>` without `.e<n>.`).
      const prefix = `${state.storageKey}.`
      const unversionedMissing: Array<readonly [string, unknown]> = []
      for (const itemKey of listPluginEntryStorageKeys(storage, state.storageKey)) {
        const parsedSuffix = parseEntrySuffix(itemKey.slice(prefix.length))
        if (!parsedSuffix || parsedSuffix.epoch !== -1) continue
        sawLegacySource = true
        unversionedKeysToDelete.push(itemKey)
        if (state.entries.has(parsedSuffix.entryKey) || state.tombstones.has(parsedSuffix.entryKey)) continue
        try {
          const stored = storage.getItem(itemKey)
          if (stored !== null && stored !== undefined) {
            const parsed = parseStoredEntry(stored)
            if (parsed.kind === 'tombstone') {
              state.tombstones.add(parsedSuffix.entryKey)
            } else {
              state.entries.set(parsedSuffix.entryKey, parsed.value)
              unversionedMissing.push([parsedSuffix.entryKey, parsed.value])
            }
          }
        } catch {
          // Ignore corrupt pre-epoch entry.
        }
      }
      if (unversionedMissing.length > 0 && !migrateEntriesAtomically(state.storageKey, 0, unversionedMissing)) {
        migrationFailed = true
      }

      // 2. Upgrade any earlier single-bucket per-plugin localStorage item without overwriting newer entries.
      let rawSingleBucket: unknown
      try {
        const stored = storage.getItem(state.storageKey)
        if (stored !== null && stored !== undefined) {
          sawLegacySource = true
          rawSingleBucket = JSON.parse(stored)
        }
      } catch {
        rawSingleBucket = undefined
      }
      if (!migrationFailed && rawSingleBucket !== undefined && rawSingleBucket !== null) {
        const missing = mergeMissingLegacyEntries(state, rawSingleBucket)
        if (!migrateEntriesAtomically(state.storageKey, 0, missing)) {
          migrationFailed = true
        }
      }
    }

    // 3. Write-before-delete migration from legacy `plugin.ui_persist_cache[pluginId]`.
    const legacyBucket = readLegacyPluginBucket(pluginId)
    if (legacyBucket !== null) {
      sawLegacySource = true
      const missing = mergeMissingLegacyEntries(state, legacyBucket)
      if (!migrationFailed && !migrateEntriesAtomically(state.storageKey, 0, missing)) {
        migrationFailed = true
      }
    }

    if (sawLegacySource && !migrationFailed) {
      // Durably commit `meta.r = 1` in localStorage BEFORE removing tombstones or relying on debounced CacheService.
      const retiredMeta: PluginPersistMeta = { ...state.meta, e: 0, r: 1 }
      if (savePluginMeta(storage, state.storageKey, state.metaKey, retiredMeta)) {
        state.meta = retiredMeta
        cleanupTombstones(storage, state)
        for (const oldKey of unversionedKeysToDelete) {
          try {
            storage?.removeItem(oldKey)
          } catch {
            // Best-effort cleanup of upgraded pre-epoch entry.
          }
        }
        try {
          storage?.removeItem(state.storageKey)
        } catch {
          // Best-effort cleanup of single-bucket item.
        }
        retireLegacyPluginBucket(pluginId)
      }
    }
  }

  return state
}

export function subscribePluginUiPersistCache(pluginId: string, listener: () => void): () => void {
  const state = ensureState(pluginId)
  state.listeners.add(listener)
  return () => {
    state.listeners.delete(listener)
  }
}

export function readPluginUiPersistCacheValue(pluginId: string, key: string): unknown {
  const state = ensureState(pluginId)
  return state.entries.has(key) ? state.entries.get(key) : undefined
}

export function readPluginUiPersistCacheEpoch(pluginId: string): number {
  return ensureState(pluginId).meta.e
}

export function setPluginUiPersistCacheValue(
  pluginId: string,
  key: string,
  value: unknown,
  options?: { readonly expectedEpoch?: number }
): void {
  const state = ensureState(pluginId)
  const storage = getStorage()
  const diskMeta = readPluginMeta(storage, state.metaKey)
  if (options?.expectedEpoch !== undefined && diskMeta.e > options.expectedEpoch) {
    // Fence stale async setters captured before another window advanced the persistent logical epoch.
    if (diskMeta.e > state.meta.e) {
      hydrateStateForCurrentEpoch(storage, state, diskMeta)
      notifyState(state)
    }
    return
  }
  syncMetaIfAdvanced(storage, state)

  if (value === undefined) {
    const hadValue = state.entries.has(key)
    const pendingLegacy = hasPendingLegacySource(pluginId, state)
    if (!hadValue && (!pendingLegacy || state.tombstones.has(key))) {
      return
    }
    if (pendingLegacy) {
      // Write-through: commit durable tombstone BEFORE mutating RAM or suppressing retries.
      if (!saveSerializedEntry(state.storageKey, state.meta.e, key, TOMBSTONE_JSON)) {
        return
      }
      state.entries.delete(key)
      state.tombstones.add(key)
    } else {
      saveSerializedEntry(state.storageKey, state.meta.e, key, null)
      state.entries.delete(key)
      state.tombstones.delete(key)
    }
    broadcastKeySync(pluginId, key, undefined, state.meta.e, true)
    notifyState(state)
    return
  }

  // Validate JSON-safe representation & transport cloneability BEFORE mutating local state or notifying.
  const { json, detached } = serializePersistEnvelope(value)
  if (state.entries.has(key) && isEqual(state.entries.get(key), detached)) {
    return
  }
  // Write-through: persist to storage before mutating in-memory state or notifying subscribers.
  if (!saveSerializedEntry(state.storageKey, state.meta.e, key, json)) {
    return
  }
  state.tombstones.delete(key)
  state.entries.set(key, detached)
  broadcastKeySync(pluginId, key, detached, state.meta.e)
  notifyState(state)
}

export function clearPluginUiPersistCache(pluginId: string, options?: ClearPluginUiPersistCacheOptions): void {
  const { storage, blocked } = getStorageWithStatus()
  const storageKey = pluginUiPersistCacheStorageKey(pluginId)
  const metaKey = pluginUiPersistCacheMetaStorageKey(pluginId)
  const existingState = states.get(pluginId)
  const diskMeta = readPluginMeta(storage, metaKey)
  // Keep the last committed in-memory epoch when storage is blocked so failed clears never downgrade state.meta.e.
  const currentMeta = existingState && (blocked || existingState.meta.e > diskMeta.e) ? existingState.meta : diskMeta
  const token = options?.clearToken

  // Idempotent clear: if another window already applied this (bootId, cacheEpoch) clear, never bump again or delete new-epoch writes.
  if (
    token?.bootId !== undefined &&
    token.cacheEpoch !== undefined &&
    currentMeta.b === token.bootId &&
    (currentMeta.c ?? -1) >= token.cacheEpoch
  ) {
    gcOlderEpochEntries(storage, storageKey, currentMeta.e)
    if (existingState && storage) {
      hydrateStateForCurrentEpoch(storage, existingState, currentMeta)
      notifyState(existingState)
    }
    return
  }

  const prevEpoch = currentMeta.e
  const nextEpoch = prevEpoch + 1
  const nextBootId = token?.bootId ?? currentMeta.b
  const nextCacheEpoch = token?.cacheEpoch ?? currentMeta.c
  const nextMeta: PluginPersistMeta = {
    e: nextEpoch,
    r: 1,
    ...(nextBootId !== undefined ? { b: nextBootId } : {}),
    ...(nextCacheEpoch !== undefined ? { c: nextCacheEpoch } : {})
  }

  // Directly shrink legacy cs_cache_persist and remove any legacy unsuffixed single-bucket entry
  // BEFORE writing meta so neither legacy format can resurrect under quota exhaustion and bytes are freed for meta.
  retireLegacyPluginBucket(pluginId, { syncFlush: true })
  if (storage) {
    try {
      storage.removeItem(storageKey)
    } catch {
      // Ignore blocked storage; savePluginMeta below will log and return false.
    }
  }

  const metaSaved = savePluginMeta(storage, storageKey, metaKey, nextMeta, prevEpoch, blocked)
  const effectiveEpoch = metaSaved ? nextEpoch : prevEpoch
  const state = states.get(pluginId)
  if (state) {
    state.meta = metaSaved ? nextMeta : currentMeta
    state.entries.clear()
    state.tombstones.clear()
    notifyState(state)
  }
  // Only GC entries strictly older than the committed epoch; never touch entries at `>= effectiveEpoch`.
  gcOlderEpochEntries(storage, storageKey, effectiveEpoch)
  if (options?.broadcast !== false) {
    broadcastClearSync(pluginId, effectiveEpoch)
  }
}

/** Resets in-memory state and sync registration for test isolation. */
export function resetPluginUiPersistCacheForTests(): void {
  states.clear()
  syncListenerInstalled = false
}
