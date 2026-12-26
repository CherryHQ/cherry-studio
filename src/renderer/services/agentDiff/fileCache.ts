import { LRUCache } from 'lru-cache'

import type { DiffFileContent, DiffFileFullContents } from '@cherrystudio/plugin-sdk/ui/agent'

type Result = DiffFileContent | DiffFileFullContents | null
function cost(value: Result) {
  if (!value) return 1
  if ('oldContents' in value) return 256 + 2 * (value.oldContents.length + value.newContents.length)
  if (value.format === 'patch') return 256 + 2 * value.patch.length
  return value.hunks.reduce((sum, h) => sum + 128 + 2 * ((h.oldString?.length ?? 0) + (h.newString?.length ?? 0)), 256)
}

// Keys identify a scope and path. Versions are content-sensitive digests or immutable timeline identities.
export type DiffCacheVersion = object | string

export class DiffFileCache<T extends Result> {
  private readonly ready: LRUCache<string, { version: DiffCacheVersion; value: T }>
  private readonly pending = new Map<
    string,
    { version: DiffCacheVersion; controller: AbortController; promise: Promise<T> }
  >()
  constructor(maxSize = 4 * 1024 * 1024) {
    this.ready = new LRUCache({ max: 32, maxSize, sizeCalculation: (entry) => cost(entry.value) })
  }
  get(key: string, version: DiffCacheVersion) {
    const hit = this.ready.get(key)
    return hit?.version === version ? hit.value : undefined
  }
  load(key: string, version: DiffCacheVersion, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const hit = this.get(key, version)
    if (hit !== undefined) return Promise.resolve(hit)
    const old = this.pending.get(key)
    if (old?.version === version) return old.promise
    old?.controller.abort()
    this.ready.delete(key)
    const controller = new AbortController()
    const promise = Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted()
        return read(controller.signal)
      })
      .then((value) => {
        controller.signal.throwIfAborted()
        if (value && (!('format' in value) || value.format !== 'hunks' || value.hunks.length))
          this.ready.set(key, { version, value })
        return value
      })
      .finally(() => {
        if (this.pending.get(key)?.controller === controller) this.pending.delete(key)
      })
    this.pending.set(key, { version, controller, promise })
    return promise
  }
  clear() {
    for (const item of this.pending.values()) item.controller.abort()
    this.pending.clear()
    this.ready.clear()
  }
}
