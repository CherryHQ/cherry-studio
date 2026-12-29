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

function makeAbortError(): Error {
  return typeof DOMException !== 'undefined'
    ? new DOMException('Aborted', 'AbortError')
    : Object.assign(new Error('Aborted'), { name: 'AbortError' })
}

interface PendingEntry<T> {
  version: DiffCacheVersion
  controller: AbortController
  promise: Promise<T>
  waiters: number
}

export class DiffFileCache<T extends Result> {
  private readonly ready: LRUCache<string, { version: DiffCacheVersion; value: T }>
  private readonly pending = new Map<string, PendingEntry<T>>()
  constructor(maxSize = 4 * 1024 * 1024, max = 32) {
    this.ready = new LRUCache({ max, maxSize, sizeCalculation: (entry) => cost(entry.value) })
  }
  get(key: string, version: DiffCacheVersion) {
    const hit = this.ready.get(key)
    return hit?.version === version ? hit.value : undefined
  }
  load(
    key: string,
    version: DiffCacheVersion,
    read: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal
  ): Promise<T> {
    if (callerSignal?.aborted) return Promise.reject(makeAbortError())
    const hit = this.get(key, version)
    if (hit !== undefined) return Promise.resolve(hit)

    let entry = this.pending.get(key)
    if (!entry || entry.version !== version) {
      entry?.controller.abort()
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
      entry = { version, controller, promise, waiters: 0 }
      this.pending.set(key, entry)
    }

    const activeEntry = entry
    activeEntry.waiters += 1
    if (!callerSignal) return activeEntry.promise

    // Propagate caller cancellation to the shared fetch only once every active waiter has aborted.
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1)
        if (activeEntry.waiters === 0) {
          if (this.pending.get(key) === activeEntry) this.pending.delete(key)
          activeEntry.controller.abort()
        }
        reject(makeAbortError())
      }
      callerSignal.addEventListener('abort', onAbort, { once: true })
      activeEntry.promise.then(
        (value) => {
          if (settled) return
          settled = true
          callerSignal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error) => {
          if (settled) return
          settled = true
          callerSignal.removeEventListener('abort', onAbort)
          reject(error)
        }
      )
    })
  }
  clearPrefix(prefix: string) {
    for (const [key, item] of this.pending.entries()) {
      if (!key.startsWith(prefix)) continue
      item.controller.abort()
      this.pending.delete(key)
    }
    for (const key of this.ready.keys()) {
      if (key.startsWith(prefix)) this.ready.delete(key)
    }
  }
  clear() {
    for (const item of this.pending.values()) item.controller.abort()
    this.pending.clear()
    this.ready.clear()
  }
}
