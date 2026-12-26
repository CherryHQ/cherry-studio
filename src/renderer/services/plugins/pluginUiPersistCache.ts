import { isEqual } from 'es-toolkit/compat'

import { assertPluginValueCloneable, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { cacheService } from '@data/CacheService'
import { loggerService } from '@logger'

import { encodePluginCacheSegment } from './pluginUiSharedCache'

const logger = loggerService.withContext('PluginUiPersistCache')
const STORAGE_PREFIX = 'cherry.plugin.ui_persist_cache.'
const LEGACY_CACHE_KEY = 'plugin.ui_persist_cache'
const TOMBSTONE_JSON = JSON.stringify({ d: 1 })

interface PluginUiPersistState {
  readonly storageKey: string
  readonly entries: Map<string, unknown>
  readonly tombstones: Set<string>
  readonly listeners: Set<() => void>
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

export function pluginUiPersistCacheEntryStorageKey(pluginId: string, entryKey: string): string {
  return `${pluginUiPersistCacheStorageKey(pluginId)}.${encodePersistEntrySegment(entryKey)}`
}

function entryStorageKeyFromPrefix(storageKey: string, entryKey: string): string {
  return `${storageKey}.${encodePersistEntrySegment(entryKey)}`
}

function getStorage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function readPlainRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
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

function removeAllPluginStorageEntries(storage: Storage | null, storageKey: string): void {
  if (!storage) return
  const keys = listPluginEntryStorageKeys(storage, storageKey)
  for (const key of keys) {
    try {
      storage.removeItem(key)
    } catch {
      // Ignore blocked storage.
    }
  }
  try {
    storage.removeItem(storageKey)
  } catch {
    // Ignore blocked storage.
  }
}

function serializePersistEnvelope(value: unknown): { readonly json: string; readonly detached: unknown } {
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

function saveSerializedEntry(storageKey: string, entryKey: string, serializedJson: string | null): boolean {
  const storage = getStorage()
  if (!storage) return false
  const itemKey = entryStorageKeyFromPrefix(storageKey, entryKey)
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

function migrateEntriesAtomically(storageKey: string, entries: ReadonlyArray<readonly [string, unknown]>): boolean {
  const storage = getStorage()
  if (!storage) return false
  const writtenKeys: string[] = []
  for (const [entryKey, value] of entries) {
    if (value === undefined) continue
    const itemKey = entryStorageKeyFromPrefix(storageKey, entryKey)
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
      storage?.removeItem(entryStorageKeyFromPrefix(state.storageKey, entryKey))
    } catch {
      // Best-effort tombstone cleanup after legacy retirement.
    }
  }
  state.tombstones.clear()
}

function broadcastKeySync(pluginId: string, entryKey: string, value: unknown, deleted = false): void {
  try {
    window.api?.cache?.broadcastSync({
      type: 'plugin-persist',
      key: pluginUiPersistCacheStorageKey(pluginId),
      entryKey,
      value,
      ...(deleted ? { deleted: true } : {})
    })
  } catch {
    // Cross-window sync is best-effort.
  }
}

function broadcastClearSync(pluginId: string): void {
  try {
    window.api?.cache?.broadcastSync({
      type: 'plugin-persist',
      key: pluginUiPersistCacheStorageKey(pluginId),
      value: undefined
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

function hasPendingLegacySource(pluginId: string, storageKey: string): boolean {
  if (readLegacyPluginBucket(pluginId) !== null) return true
  try {
    const raw = getStorage()?.getItem(storageKey)
    return raw !== null && raw !== undefined
  } catch {
    return false
  }
}

function retireLegacyPluginBucket(pluginId: string): void {
  try {
    cacheService.setPersist(LEGACY_CACHE_KEY, (prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, pluginId)) return prev
      const next = { ...prev }
      delete next[pluginId]
      return next
    })
  } catch {
    // Best-effort legacy retirement after verified migration.
  }
}

function installSyncListener(): void {
  if (syncListenerInstalled || typeof window === 'undefined') return
  const onSync = window.api?.cache?.onSync
  if (!onSync) return
  syncListenerInstalled = true
  onSync((message) => {
    if (message.type !== 'plugin-persist') return
    if (message.entryKey === undefined && message.value === undefined) {
      removeAllPluginStorageEntries(getStorage(), message.key)
      for (const state of states.values()) {
        if (state.storageKey !== message.key) continue
        state.entries.clear()
        state.tombstones.clear()
        notifyState(state)
      }
      return
    }
    if (message.entryKey !== undefined) {
      for (const state of states.values()) {
        if (state.storageKey !== message.key) continue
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
  if (existing) return existing
  installSyncListener()
  const state: PluginUiPersistState = {
    storageKey: pluginUiPersistCacheStorageKey(pluginId),
    entries: new Map(),
    tombstones: new Set(),
    listeners: new Set()
  }
  states.set(pluginId, state)
  const storage = getStorage()
  let legacyStillPending = false

  if (storage) {
    const prefix = `${state.storageKey}.`
    const perKeyStorageKeys = listPluginEntryStorageKeys(storage, state.storageKey)
    for (const itemKey of perKeyStorageKeys) {
      const entryKey = decodePersistEntrySegment(itemKey.slice(prefix.length))
      if (entryKey === null) continue
      try {
        const stored = storage.getItem(itemKey)
        if (stored !== null && stored !== undefined) {
          const parsed = parseStoredEntry(stored)
          if (parsed.kind === 'tombstone') {
            state.tombstones.add(entryKey)
          } else {
            state.entries.set(entryKey, parsed.value)
          }
        }
      } catch {
        // Ignore corrupt per-key entry.
      }
    }

    // Upgrade any earlier single-bucket per-plugin localStorage item without overwriting newer per-key entries.
    let rawSingleBucket: unknown
    try {
      const stored = storage.getItem(state.storageKey)
      if (stored !== null && stored !== undefined) rawSingleBucket = JSON.parse(stored)
    } catch {
      rawSingleBucket = undefined
    }
    if (rawSingleBucket !== undefined && rawSingleBucket !== null) {
      const missing = mergeMissingLegacyEntries(state, rawSingleBucket)
      if (migrateEntriesAtomically(state.storageKey, missing)) {
        try {
          storage.removeItem(state.storageKey)
        } catch {
          // Best-effort cleanup of single-bucket item.
        }
      } else {
        legacyStillPending = true
      }
    }
  }

  // Write-before-delete migration: merge missing legacy keys even when newer per-key entries or tombstones exist.
  const legacyBucket = readLegacyPluginBucket(pluginId)
  if (legacyBucket !== null) {
    const missing = mergeMissingLegacyEntries(state, legacyBucket)
    if (migrateEntriesAtomically(state.storageKey, missing)) {
      retireLegacyPluginBucket(pluginId)
    } else {
      legacyStillPending = true
    }
  }

  if (!legacyStillPending) {
    cleanupTombstones(storage, state)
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

export function setPluginUiPersistCacheValue(pluginId: string, key: string, value: unknown): void {
  const state = ensureState(pluginId)
  if (value === undefined) {
    const hadValue = state.entries.has(key)
    const pendingLegacy = hasPendingLegacySource(pluginId, state.storageKey)
    if (!hadValue && (!pendingLegacy || state.tombstones.has(key))) {
      return
    }
    state.entries.delete(key)
    if (pendingLegacy) {
      state.tombstones.add(key)
      saveSerializedEntry(state.storageKey, key, TOMBSTONE_JSON)
    } else {
      state.tombstones.delete(key)
      saveSerializedEntry(state.storageKey, key, null)
    }
    broadcastKeySync(pluginId, key, undefined, true)
    notifyState(state)
    return
  }

  // Validate cloneability & JSON persistence representation BEFORE mutating local state or notifying.
  const { json, detached } = serializePersistEnvelope(value)
  if (state.entries.has(key) && isEqual(state.entries.get(key), detached)) {
    return
  }
  state.tombstones.delete(key)
  state.entries.set(key, detached)
  saveSerializedEntry(state.storageKey, key, json)
  broadcastKeySync(pluginId, key, detached)
  notifyState(state)
}

export function clearPluginUiPersistCache(pluginId: string, options?: { readonly broadcast?: boolean }): void {
  const storageKey = pluginUiPersistCacheStorageKey(pluginId)
  const state = states.get(pluginId)
  if (state) {
    state.entries.clear()
    state.tombstones.clear()
    notifyState(state)
  }
  removeAllPluginStorageEntries(getStorage(), storageKey)
  retireLegacyPluginBucket(pluginId)
  if (options?.broadcast !== false) {
    broadcastClearSync(pluginId)
  }
}

/** Resets in-memory state and sync registration for test isolation. */
export function resetPluginUiPersistCacheForTests(): void {
  states.clear()
  syncListenerInstalled = false
}
