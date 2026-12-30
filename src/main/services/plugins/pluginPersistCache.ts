import fs from 'node:fs'
import path from 'node:path'

import { loggerService } from '@logger'

const logger = loggerService.withContext('PluginPersistCache')

export const PLUGIN_PERSIST_CACHE_MAX_BYTES = 1024 * 1024 * 1024 // 1 GiB per-plugin disk safety ceiling
export const PLUGIN_PERSIST_CACHE_FILE = 'persist-cache.json'

interface SerializedPersistEntry {
  readonly value: unknown
  readonly expiresAt?: number
}

interface StoredPersistEntry {
  readonly encodedEntry: string
  readonly encodedMember: string
  readonly expiresAt?: number
  readonly memberBytes: number
}

interface PluginPersistCacheState {
  readonly entries: Map<string, StoredPersistEntry>
  /** Sum of UTF-8 byte lengths of `"<jsonKey>":<jsonEntry>` across all entries. */
  totalMemberBytes: number
}

interface EncodedPersistMember {
  readonly encodedEntry: string
  readonly encodedMember: string
  readonly memberBytes: number
}

function encodePersistMember(key: string, entry: SerializedPersistEntry): EncodedPersistMember | null {
  try {
    const encodedKey = JSON.stringify(key)
    const encodedEntry = JSON.stringify(entry)
    // JSON can silently omit a value, leaving an entry that a cold restart would discard.
    if (!Object.hasOwn(JSON.parse(encodedEntry), 'value')) return null
    const encodedMember = `${encodedKey}:${encodedEntry}`
    return {
      encodedEntry,
      encodedMember,
      memberBytes: Buffer.byteLength(encodedMember, 'utf8')
    }
  } catch {
    return null
  }
}

/**
 * Computes the exact UTF-8 byte length of a single JSON object member
 * (`"key":value`) or returns `null` if the value is not JSON-serializable.
 */
export function getSerializedMemberByteLength(key: string, entry: SerializedPersistEntry): number | null {
  return encodePersistMember(key, entry)?.memberBytes ?? null
}

/** Exact UTF-8 byte size of `{...}` when serialized by `JSON.stringify`. */
export function computeSerializedObjectBytes(entryCount: number, totalMemberBytes: number): number {
  if (entryCount <= 0) return 0
  // 2 bytes for `{` and `}`, plus (entryCount - 1) comma separators.
  return 2 + totalMemberBytes + (entryCount - 1)
}

/**
 * Manages isolated, per-plugin disposable JSON persist cache files under
 * `{cacheDir}/persist-cache.json` with immutable detached snapshots and exact serialized byte-ceiling accounting.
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
    // Parse from immutable serialized JSON so caller mutations never alter cached snapshots or disk byte size.
    const parsed = JSON.parse(entry.encodedEntry) as SerializedPersistEntry
    return parsed.value as T
  }

  set(
    pluginId: string,
    key: string,
    value: unknown,
    opts?: { ttlMs?: number; maxEntries?: number; prefix?: string }
  ): boolean {
    if (value === undefined) return false
    if (opts?.ttlMs === 0) return this.delete(pluginId, key)
    const now = Date.now()
    const expiresAt = opts?.ttlMs !== undefined ? now + opts.ttlMs : undefined
    const serialized: SerializedPersistEntry = {
      value,
      ...(expiresAt !== undefined ? { expiresAt } : {})
    }
    const encoded = encodePersistMember(key, serialized)
    if (encoded === null) {
      logger.warn(`Skipped non-serializable plugin persist cache write for "${pluginId}" key "${key}"`)
      return false
    }

    const state = this.ensureState(pluginId)
    const siblings: string[] = []
    for (const [id, entry] of state.entries) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        state.entries.delete(id)
        state.totalMemberBytes -= entry.memberBytes
      } else if (
        id !== key &&
        opts?.prefix !== undefined &&
        opts.maxEntries !== undefined &&
        id.startsWith(opts.prefix)
      ) {
        siblings.push(id)
      }
    }
    const existing = state.entries.get(key)
    const discard =
      opts?.maxEntries === undefined ? [] : siblings.slice(0, Math.max(0, siblings.length + 1 - opts.maxEntries))
    const nextCount = state.entries.size + (existing ? 0 : 1) - discard.length
    const nextTotalMemberBytes =
      state.totalMemberBytes -
      (existing?.memberBytes ?? 0) +
      encoded.memberBytes -
      discard.reduce((sum, id) => sum + state.entries.get(id)!.memberBytes, 0)
    const nextFileBytes = computeSerializedObjectBytes(nextCount, nextTotalMemberBytes)
    if (nextFileBytes > this.maxBytes) {
      logger.warn(`Plugin persist cache for "${pluginId}" exceeded the ${this.maxBytes}-byte limit`)
      return false
    }

    for (const id of discard) state.entries.delete(id)
    state.entries.delete(key)
    state.entries.set(key, {
      encodedEntry: encoded.encodedEntry,
      encodedMember: encoded.encodedMember,
      memberBytes: encoded.memberBytes,
      ...(expiresAt !== undefined ? { expiresAt } : {})
    })
    state.totalMemberBytes = nextTotalMemberBytes
    if (this.writeState(pluginId, state)) return true
    this.states.delete(pluginId)
    return false
  }

  delete(pluginId: string, key: string): boolean {
    const state = this.ensureState(pluginId)
    const existing = state.entries.get(key)
    if (!existing) return true
    state.entries.delete(key)
    state.totalMemberBytes -= existing.memberBytes
    return this.commitRemoval(pluginId, state)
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
    if (changed) this.commitRemoval(pluginId, state)
  }

  private commitRemoval(pluginId: string, state: PluginPersistCacheState) {
    if (this.writeState(pluginId, state)) return true
    // If an atomic rewrite failed, discard this plugin's disposable file rather than restoring deleted rows at restart.
    this.clear(pluginId)
    return false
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
        const encoded = encodePersistMember(key, entry)
        if (encoded === null) continue
        const nextCount = state.entries.size + 1
        const nextTotalMemberBytes = state.totalMemberBytes + encoded.memberBytes
        if (computeSerializedObjectBytes(nextCount, nextTotalMemberBytes) > this.maxBytes) break
        state.entries.set(key, {
          encodedEntry: encoded.encodedEntry,
          encodedMember: encoded.encodedMember,
          memberBytes: encoded.memberBytes,
          ...(expiresAt !== undefined ? { expiresAt } : {})
        })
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

  private writeState(pluginId: string, state: PluginPersistCacheState): boolean {
    const file = this.resolveFilePath(pluginId)
    try {
      if (state.entries.size === 0) {
        fs.rmSync(file, { force: true })
        return true
      }
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const members: string[] = []
      for (const entry of state.entries.values()) {
        members.push(entry.encodedMember)
      }
      const payload = `{${members.join(',')}}`
      const tempFile = `${file}.tmp`
      fs.writeFileSync(tempFile, payload, 'utf8')
      fs.renameSync(tempFile, file)
      return true
    } catch (error) {
      logger.warn(`Failed to save plugin persist cache for "${pluginId}"`, error as Error)
      return false
    }
  }
}
