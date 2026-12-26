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

function serializeEntries(state: PluginUiPersistState): string {
  // Null-prototype object ensures keys like `__proto__` serialize as own JSON properties.
  const bucket: Record<string, unknown> = Object.create(null)
  for (const [key, value] of state.entries) {
    bucket[key] = value
  }
  return JSON.stringify(bucket)
}

function populateEntries(state: PluginUiPersistState, rawBucket: unknown): void {
  state.entries.clear()
  for (const [key, value] of Object.entries(readPlainRecord(rawBucket))) {
    state.entries.set(key, value)
  }
}

function saveState(state: PluginUiPersistState): boolean {
  const storage = getStorage()
  if (!storage) return false
  try {
    if (state.entries.size === 0) {
      storage.removeItem(state.storageKey)
    } else {
      storage.setItem(state.storageKey, serializeEntries(state))
    }
    return true
  } catch (error) {
    logger.warn('Failed to save plugin UI persist cache', error as Error)
    return false
  }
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
      try {
        getStorage()?.removeItem(message.key)
      } catch {
        // Ignore blocked storage.
      }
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
  let raw: unknown
  try {
    const stored = storage?.getItem(state.storageKey)
    if (stored !== null && stored !== undefined) raw = JSON.parse(stored)
  } catch {
    raw = undefined
  }
  if (raw !== undefined && raw !== null) {
    populateEntries(state, raw)
    return state
  }
  // Write-before-delete migration: retire the legacy bucket only after destination save succeeds.
  const legacyBucket = readLegacyPluginBucket(pluginId)
  if (legacyBucket !== null) {
    populateEntries(state, legacyBucket)
    if (saveState(state)) {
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
  saveState(state)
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
  try {
    getStorage()?.removeItem(storageKey)
  } catch {
    // Ignore blocked storage.
  }
  if (options?.broadcast !== false) {
    broadcastClearSync(pluginId)
  }
}

/** Resets in-memory state and sync registration for test isolation. */
export function resetPluginUiPersistCacheForTests(): void {
  states.clear()
  syncListenerInstalled = false
}
