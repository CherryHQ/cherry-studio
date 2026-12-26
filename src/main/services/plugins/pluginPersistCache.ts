import fs from 'node:fs'
import path from 'node:path'

import { loggerService } from '@logger'

const logger = loggerService.withContext('PluginPersistCache')

export const PLUGIN_MEMORY_CACHE_MAX_ENTRIES = 500
export const PLUGIN_PERSIST_CACHE_MAX_BYTES = 1024 * 1024 * 1024 // 1 GiB per-plugin disk safety ceiling
export const PLUGIN_PERSIST_CACHE_FILE = 'persist-cache.json'

interface SerializedPersistEntry {
  readonly value: unknown
  readonly expiresAt?: number
}

interface StoredPersistEntry extends SerializedPersistEntry {
  readonly memberBytes: number
}

interface PluginPersistCacheState {
  readonly entries: Map<string, StoredPersistEntry>
  /** Sum of UTF-8 byte lengths of `"<jsonKey>":<jsonEntry>` across all entries. */
  totalMemberBytes: number
}

/**
 * Computes the exact UTF-8 byte length of a single JSON object member
 * (`"key":value`) or returns `null` if the value is not JSON-serializable.
 */
export function getSerializedMemberByteLength(key: string, entry: SerializedPersistEntry): number | null {
  try {
    const encodedKey = JSON.stringify(key)
    const encodedValue = JSON.stringify(entry)
    if (encodedKey === undefined || encodedValue === undefined) return null
    return Buffer.byteLength(`${encodedKey}:${encodedValue}`, 'utf8')
  } catch {
    return null
  }
}

/** Exact UTF-8 byte size of `{...}` when serialized by `JSON.stringify`. */
export function computeSerializedObjectBytes(entryCount: number, totalMemberBytes: number): number {
  if (entryCount <= 0) return 0
  // 2 bytes for `{` and `}`, plus (entryCount - 1) comma separators.
  return 2 + totalMemberBytes + (entryCount - 1)
}

/**
 * Manages isolated, per-plugin disposable JSON persist cache files under
 * `{cacheDir}/persist-cache.json` with exact serialized byte-ceiling accounting.
 */
export class PluginPersistCacheStore {
  private readonly states = new Map<string, PluginPersistCacheState>()

  constructor(
    private readonly resolveFilePath: (pluginId: string) => string,
    private readonly maxBytes: number = PLUGIN_PERSIST_CACHE_MAX_BYTES
  ) {}

  clearAllMemoryMirrors(): void {
    this.states.clear()
  }

  get<T>(pluginId: string, key: string): T | undefined {
    const state = this.ensureState(pluginId)
    const entry = state.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      state.entries.delete(key)
      state.totalMemberBytes -= entry.memberBytes
      this.writeState(pluginId, state)
      return undefined
    }
    return entry.value as T
  }

  set(pluginId: string, key: string, value: unknown, opts?: { ttlMs?: number }): boolean {
    const expiresAt = opts?.ttlMs !== undefined ? Date.now() + opts.ttlMs : undefined
    const serialized: SerializedPersistEntry = {
      value,
      ...(expiresAt !== undefined ? { expiresAt } : {})
    }
    const memberBytes = getSerializedMemberByteLength(key, serialized)
    if (memberBytes === null) {
      logger.warn(`Skipped non-serializable plugin persist cache write for "${pluginId}" key "${key}"`)
      return false
    }

    const state = this.ensureState(pluginId)
    const existing = state.entries.get(key)
    const nextCount = existing ? state.entries.size : state.entries.size + 1
    const nextTotalMemberBytes = state.totalMemberBytes - (existing?.memberBytes ?? 0) + memberBytes
    const nextFileBytes = computeSerializedObjectBytes(nextCount, nextTotalMemberBytes)
    if (nextFileBytes > this.maxBytes) {
      logger.warn(`Plugin persist cache for "${pluginId}" exceeded the ${this.maxBytes}-byte limit`)
      return false
    }

    if (existing) {
      state.entries.delete(key)
      state.totalMemberBytes -= existing.memberBytes
    }
    state.entries.set(key, { ...serialized, memberBytes })
    state.totalMemberBytes = nextTotalMemberBytes
    this.writeState(pluginId, state)
    return true
  }

  delete(pluginId: string, key: string): void {
    const state = this.ensureState(pluginId)
    const existing = state.entries.get(key)
    if (!existing) return
    state.entries.delete(key)
    state.totalMemberBytes -= existing.memberBytes
    this.writeState(pluginId, state)
  }

  deletePrefix(pluginId: string, prefix: string): void {
    const state = this.ensureState(pluginId)
    let changed = false
    for (const key of [...state.entries.keys()]) {
      if (!key.startsWith(prefix)) continue
      const entry = state.entries.get(key)
      state.entries.delete(key)
      if (entry) state.totalMemberBytes -= entry.memberBytes
      changed = true
    }
    if (changed) this.writeState(pluginId, state)
  }

  clear(pluginId: string): void {
    this.states.delete(pluginId)
    try {
      fs.rmSync(this.resolveFilePath(pluginId), { force: true })
    } catch (error) {
      logger.warn(`Failed to clear plugin persist cache for "${pluginId}"`, error as Error)
    }
  }

  /** Exposed for tests verifying cold reload from disk. */
  dropMemoryMirror(pluginId: string): void {
    this.states.delete(pluginId)
  }

  private ensureState(pluginId: string): PluginPersistCacheState {
    const existing = this.states.get(pluginId)
    if (existing) return existing
    const state: PluginPersistCacheState = { entries: new Map(), totalMemberBytes: 0 }
    this.states.set(pluginId, state)
    this.loadState(pluginId, state)
    return state
  }

  private loadState(pluginId: string, state: PluginPersistCacheState): void {
    const file = this.resolveFilePath(pluginId)
    try {
      if (!fs.existsSync(file)) return
      if (fs.statSync(file).size > this.maxBytes) {
        logger.warn(`Ignored oversized plugin persist cache file for "${pluginId}"`)
        fs.rmSync(file, { force: true })
        return
      }
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      const now = Date.now()
      for (const [key, raw] of Object.entries(parsed)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
        const record = raw as { value?: unknown; expiresAt?: unknown }
        if (!Object.prototype.hasOwnProperty.call(record, 'value')) continue
        const expiresAt =
          typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt) ? record.expiresAt : undefined
        if (expiresAt !== undefined && expiresAt <= now) continue
        const entry: SerializedPersistEntry = {
          value: record.value,
          ...(expiresAt !== undefined ? { expiresAt } : {})
        }
        const memberBytes = getSerializedMemberByteLength(key, entry)
        if (memberBytes === null) continue
        const nextCount = state.entries.size + 1
        const nextTotalMemberBytes = state.totalMemberBytes + memberBytes
        if (computeSerializedObjectBytes(nextCount, nextTotalMemberBytes) > this.maxBytes) break
        state.entries.set(key, { ...entry, memberBytes })
        state.totalMemberBytes = nextTotalMemberBytes
      }
    } catch (error) {
      logger.warn(`Failed to load plugin persist cache for "${pluginId}"`, error as Error)
      try {
        fs.rmSync(file, { force: true })
      } catch {
        // Best-effort cleanup of corrupt disposable cache file.
      }
    }
  }

  private writeState(pluginId: string, state: PluginPersistCacheState): void {
    const file = this.resolveFilePath(pluginId)
    try {
      if (state.entries.size === 0) {
        fs.rmSync(file, { force: true })
        return
      }
      fs.mkdirSync(path.dirname(file), { recursive: true })
      // Null-prototype object ensures `__proto__` keys serialize as own JSON properties.
      const bucket: Record<string, SerializedPersistEntry> = Object.create(null)
      for (const [key, entry] of state.entries) {
        bucket[key] = {
          value: entry.value,
          ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {})
        }
      }
      const tempFile = `${file}.tmp`
      fs.writeFileSync(tempFile, JSON.stringify(bucket), 'utf8')
      fs.renameSync(tempFile, file)
    } catch (error) {
      logger.warn(`Failed to save plugin persist cache for "${pluginId}"`, error as Error)
    }
  }
}
