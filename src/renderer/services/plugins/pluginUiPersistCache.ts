import { cacheService } from '@data/CacheService'
import { loggerService } from '@logger'

import { encodePluginUiSharedCacheSegment, readPluginUiCacheBucket } from './pluginUiSharedCache'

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
  return `${STORAGE_PREFIX}${encodePluginUiSharedCacheSegment(pluginId)}`
}

function getStorage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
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

function toBucket(state: PluginUiPersistState): Record<string, unknown> {
  const bucket: Record<string, unknown> = {}
  for (const [key, value] of state.entries) bucket[key] = value
  return bucket
}

function replaceEntries(state: PluginUiPersistState, rawBucket: unknown): void {
  state.entries.clear()
  for (const [key, value] of Object.entries(readPluginUiCacheBucket(rawBucket))) {
    state.entries.set(key, value)
  }
}

function saveState(state: PluginUiPersistState): void {
  const storage = getStorage()
  if (!storage) return
  try {
    if (state.entries.size === 0) {
      storage.removeItem(state.storageKey)
    } else {
      storage.setItem(state.storageKey, JSON.stringify(toBucket(state)))
    }
  } catch (error) {
    logger.warn('Failed to save plugin UI persist cache', error as Error)
  }
}

function broadcastState(pluginId: string, value: unknown): void {
  try {
    window.api?.cache?.broadcastSync({
      type: 'plugin-persist',
      key: pluginUiPersistCacheStorageKey(pluginId),
      value
    })
  } catch {
    // Cross-window sync is best-effort.
  }
}

function consumeLegacyPluginBucket(pluginId: string): Record<string, unknown> | null {
  try {
    const legacy = cacheService.getPersist(LEGACY_CACHE_KEY)
    if (!legacy || typeof legacy !== 'object' || !Object.prototype.hasOwnProperty.call(legacy, pluginId)) return null
    const bucket = readPluginUiCacheBucket(legacy[pluginId])
    const next = { ...legacy }
    delete next[pluginId]
    cacheService.setPersist(LEGACY_CACHE_KEY, next)
    return bucket
  } catch {
    return null
  }
}

function installSyncListener(): void {
  if (syncListenerInstalled || typeof window === 'undefined') return
  const onSync = window.api?.cache?.onSync
  if (!onSync) return
  syncListenerInstalled = true
  onSync((message) => {
    if (message.type !== 'plugin-persist') return
    if (message.value === undefined) {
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
    for (const state of states.values()) {
      if (state.storageKey !== message.key) continue
      replaceEntries(state, message.value)
      notifyState(state)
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
  const migrated = raw === undefined ? consumeLegacyPluginBucket(pluginId) : null
  const source = raw ?? migrated
  if (source !== undefined && source !== null) {
    replaceEntries(state, source)
    if (migrated !== null) saveState(state)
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
  state.entries.set(key, value)
  saveState(state)
  broadcastState(pluginId, toBucket(state))
  notifyState(state)
}

export function clearPluginUiPersistCache(pluginId: string): void {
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
  broadcastState(pluginId, undefined)
}
