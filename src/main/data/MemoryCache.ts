import type { CacheEntry } from '@shared/data/cache/cacheTypes'

/** Process-local storage for CacheService. Scopes never participate in IPC or notifications. */
export class MemoryCache {
  private readonly entries = new Map<string, CacheEntry<unknown>>()

  constructor(
    private readonly expiry: 'at' | 'after' = 'at',
    private readonly capacity = Infinity
  ) {}

  private expired(entry: CacheEntry<unknown>, now: number) {
    return entry.expireAt !== undefined && (this.expiry === 'at' ? now >= entry.expireAt : now > entry.expireAt)
  }

  private lookup(key: string, removeExpired: boolean) {
    const entry = this.entries.get(key)
    if (!entry || !this.expired(entry, Date.now())) return entry
    if (removeExpired) this.entries.delete(key)
    return undefined
  }

  peek(key: string) {
    return this.lookup(key, false)?.value
  }

  get<T>(key: string) {
    return this.lookup(key, true)?.value as T | undefined
  }

  has(key: string) {
    return this.lookup(key, true) !== undefined
  }

  set(key: string, value: unknown, ttlMs?: number, limit?: { prefix: string; maxEntries?: number }) {
    const now = Date.now()
    if (this.entries.size >= this.capacity || limit?.maxEntries !== undefined) this.sweep(now)
    this.entries.delete(key)
    if (ttlMs === 0) return
    if (limit?.maxEntries !== undefined) {
      const keys = [...this.entries.keys()].filter((id) => id.startsWith(limit.prefix))
      for (const id of keys.slice(0, Math.max(0, keys.length + 1 - limit.maxEntries))) this.entries.delete(id)
    }
    if (this.entries.size >= this.capacity) this.entries.delete(this.entries.keys().next().value!)
    this.entries.set(key, { value, expireAt: ttlMs === undefined ? undefined : now + ttlMs })
  }

  delete(key: string) {
    return this.entries.delete(key)
  }

  clear(prefix?: string) {
    if (prefix === undefined) return this.entries.clear()
    for (const key of this.entries.keys()) if (key.startsWith(prefix)) this.entries.delete(key)
  }

  sweep(now: number) {
    const before = this.entries.size
    for (const [key, entry] of this.entries) if (this.expired(entry, now)) this.entries.delete(key)
    return before - this.entries.size
  }
}
