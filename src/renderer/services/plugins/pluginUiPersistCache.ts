import { isEqual } from 'es-toolkit/compat'

import { cacheService } from '@data/CacheService'
import { loggerService } from '@logger'

import { encodePluginCacheSegment } from './pluginUiSharedCache'

const logger = loggerService.withContext('PluginUiPersistCache')
const STORAGE_PREFIX = 'cherry.plugin.ui_persist_cache.'
const LEGACY_CACHE_KEY = 'plugin.ui_persist_cache'

interface PluginUiPersistState {
  readonly storageKey: string
  readonly entries: Map<string, unknown>
  readonly listeners: Set<() => void>
}

const states = new Map<string, PluginUiPersistState>()
let syncListenerInstalled = false

export function pluginUiPersistCacheStorageKey(pluginId: string): string {
  return `${STORAGE_PREFIX}${encodePluginCacheSegment(pluginId)}`
}

export function pluginUiPersistCacheEntryStorageKey(pluginId: string, entryKey: string): string {
  return `${pluginUiPersistCacheStorageKey(pluginId)}.${encodePluginCacheSegment(entryKey)}`
}

function entryStorageKeyFromPrefix(storageKey: string, entryKey: string): string {
  return `${storageKey}.${encodePluginCacheSegment(entryKey)}`
}

function decodePluginCacheSegment(encoded: string): string | null {
  if (encoded === '_') return ''
  if (encoded.length === 0 || encoded.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(encoded)) return null
  const bytes = new Uint8Array(encoded.length / 2)
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(encoded.slice(i * 2, i * 2 + 2), 16)
  }
  try {
    return new TextDecoder().decode(bytes)
  } catch {
    return null
  }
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

function saveEntry(storageKey: string, entryKey: string, value: unknown): boolean {
  const storage = getStorage()
  if (!storage) return false
  const itemKey = entryStorageKeyFromPrefix(storageKey, entryKey)
  try {
    if (value === undefined) {
      storage.removeItem(itemKey)
    } else {
      storage.setItem(itemKey, JSON.stringify(value))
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
    const itemKey = entryStorageKeyFromPrefix(storageKey, entryKey)
    try {
      if (value === undefined) continue
      storage.setItem(itemKey, JSON.stringify(value))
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
    if (state.entries.has(key)) continue
    state.entries.set(key, value)
    missing.push([key, value])
  }
  return missing
}

function broadcastKeySync(pluginId: string, entryKey: string, value: unknown): void {
  try {
    window.api?.cache?.broadcastSync({
      type: 'plugin-persist',
      key: pluginUiPersistCacheStorageKey(pluginId),
      entryKey,
      value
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
    listeners: new Set()
  }
  states.set(pluginId, state)
  const storage = getStorage()
  if (storage) {
    const prefix = `${state.storageKey}.`
    const perKeyStorageKeys = listPluginEntryStorageKeys(storage, state.storageKey)
    for (const itemKey of perKeyStorageKeys) {
      const entryKey = decodePluginCacheSegment(itemKey.slice(prefix.length))
      if (entryKey === null) continue
      try {
        const stored = storage.getItem(itemKey)
        if (stored !== null && stored !== undefined) {
          state.entries.set(entryKey, JSON.parse(stored))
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
      }
    }
  }

  // Write-before-delete migration: always merge missing legacy keys even when newer per-key entries already exist.
  const legacyBucket = readLegacyPluginBucket(pluginId)
  if (legacyBucket !== null) {
    const missing = mergeMissingLegacyEntries(state, legacyBucket)
    if (migrateEntriesAtomically(state.storageKey, missing)) {
      retireLegacyPluginBucket(pluginId)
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

export function setPluginUiPersistCacheValue(pluginId: string, key: string, value: unknown): void {
  const state = ensureState(pluginId)
  if (state.entries.has(key) && isEqual(state.entries.get(key), value)) {
    return
  }
  state.entries.set(key, value)
  saveEntry(state.storageKey, key, value)
  broadcastKeySync(pluginId, key, value)
  notifyState(state)
}

export function clearPluginUiPersistCache(pluginId: string, options?: { readonly broadcast?: boolean }): void {
  const storageKey = pluginUiPersistCacheStorageKey(pluginId)
  const state = states.get(pluginId)
  if (state) {
    state.entries.clear()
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
