import { isDeepStrictEqual } from 'node:util'

import { createResourcePool } from '@cherrystudio/agent-runtime'

export interface DesktopRuntimePoolOptions {
  /**
   * Optional grace window (ms) to keep an idle shared process alive after its
   * last active session releases, avoiding cold restarts on quick session switches.
   */
  lingerMs?: number
}

export interface DesktopRuntimePoolHandle<T> {
  (
    scope: object,
    start: (retire: () => void) => Promise<{ resource: T; close(): Promise<void> }>
  ): Promise<{
    resource: T
    release(): Promise<void>
  }>
  /** Immediately drains and closes lingering idle entries (e.g. on shutdown or settings change). */
  closeIdle(): Promise<void>
  /** Immediately retires lingering idle entries whose scope matches `predicate`. */
  retireIdle(predicate: (scope: object) => boolean): Promise<void>
  /** Number of currently tracked pool entries (for diagnostics/tests). */
  size(): number
}

type PoolEntry<T> = {
  scope: object
  pool: ReturnType<typeof createResourcePool<T>>
  activeCount: number
  retired: boolean
  lingerTimer?: ReturnType<typeof setTimeout>
  lingerLease?: { release(): Promise<void> }
}

/** Keep launch credentials only while a matching process is live. */
export function desktopRuntimePool<T>(options: DesktopRuntimePoolOptions = {}): DesktopRuntimePoolHandle<T> {
  const lingerMs = options.lingerMs ?? 0
  const entries = new Map<object, PoolEntry<T>>()

  const clearLinger = (entry: PoolEntry<T>) => {
    if (entry.lingerTimer) {
      clearTimeout(entry.lingerTimer)
      entry.lingerTimer = undefined
    }
  }

  const releaseLingerNow = async (entry: PoolEntry<T>) => {
    clearLinger(entry)
    const lingerLease = entry.lingerLease
    entry.lingerLease = undefined
    if (lingerLease) await lingerLease.release().catch(() => {})
  }

  const acquire = async (
    scope: object,
    start: (retire: () => void) => Promise<{ resource: T; close(): Promise<void> }>
  ) => {
    let entry: PoolEntry<T> | undefined
    for (const [key, candidate] of entries) {
      if (isDeepStrictEqual(key, scope)) {
        entry = candidate
        break
      }
    }
    if (!entry) {
      const retire = () => {
        if (!entry || entry.retired) return
        entry.retired = true
        if (entries.get(scope) === entry) entries.delete(scope)
        void releaseLingerNow(entry)
      }
      const pool = createResourcePool<T>('shared', 'shared', {
        shared: async () => {
          try {
            const value = await start(retire)
            return {
              ownership: 'owned',
              resource: value.resource,
              close: () => {
                retire()
                return value.close()
              }
            }
          } catch (error) {
            retire()
            throw error
          }
        }
      })
      entry = { scope, pool, activeCount: 0, retired: false }
      entries.set(scope, entry)
    }

    const currentEntry = entry
    currentEntry.activeCount += 1
    clearLinger(currentEntry)
    let lease: { resource: T; release(): Promise<void> }
    try {
      lease = await currentEntry.pool.acquire()
    } catch (error) {
      currentEntry.activeCount = Math.max(0, currentEntry.activeCount - 1)
      throw error
    }
    // Release any previous linger hold now that a real caller holds a live lease.
    const previousLinger = currentEntry.lingerLease
    currentEntry.lingerLease = undefined
    if (previousLinger) void previousLinger.release().catch(() => {})

    let released = false
    return {
      resource: lease.resource,
      async release() {
        if (released) return
        released = true
        currentEntry.activeCount = Math.max(0, currentEntry.activeCount - 1)
        if (lingerMs > 0 && currentEntry.activeCount === 0 && !currentEntry.retired) {
          // Retain the last lease during the linger grace window so the shared process stays warm.
          currentEntry.lingerLease = lease
          currentEntry.lingerTimer = setTimeout(() => {
            if (currentEntry.activeCount === 0 && currentEntry.lingerLease === lease) {
              void releaseLingerNow(currentEntry)
            }
          }, lingerMs)
          currentEntry.lingerTimer.unref?.()
          return
        }
        await lease.release()
      }
    }
  }

  const handle = acquire as DesktopRuntimePoolHandle<T>
  handle.closeIdle = async () => {
    await Promise.all([...entries.values()].filter((entry) => entry.activeCount === 0).map(releaseLingerNow))
  }
  handle.retireIdle = async (predicate) => {
    await Promise.all(
      [...entries.values()].filter((entry) => entry.activeCount === 0 && predicate(entry.scope)).map(releaseLingerNow)
    )
  }
  handle.size = () => entries.size
  return handle
}
