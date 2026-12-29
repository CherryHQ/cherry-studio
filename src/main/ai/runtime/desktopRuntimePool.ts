import { isDeepStrictEqual } from 'node:util'

import { createResourcePool } from '@cherrystudio/agent-runtime'

export interface DesktopRuntimePoolOptions {
  /**
   * Optional grace window (ms) to keep an idle shared process alive after its
   * last active session releases, avoiding cold restarts on quick session switches.
   */
  lingerMs?: number
  /** Maximum number of lingering idle entries kept across the whole pool. */
  maxIdle?: number
  /** Maximum number of lingering idle entries kept per `idleGroupKey(scope)` group. */
  maxIdlePerGroup?: number
  /** Extracts a grouping key (e.g. `agentId`) used to enforce `maxIdlePerGroup`. */
  idleGroupKey?: (scope: object) => string | undefined
}

export interface DesktopRuntimePoolHandle<T> {
  (
    scope: object,
    start: (retire: () => void) => Promise<{ resource: T; close(): Promise<void> }>
  ): Promise<{
    resource: T
    release(options?: { closeIfSole?: boolean }): Promise<void>
  }>
  /** Immediately drains and closes lingering idle entries (e.g. on shutdown or settings change). */
  closeIdle(): Promise<void>
  /** Immediately retires lingering idle entries whose scope matches `predicate`. */
  retireIdle(predicate: (scope: object) => boolean, options?: { throwOnError?: boolean }): Promise<void>
  /** Number of currently tracked pool entries (for diagnostics/tests). */
  size(): number
}

type PoolEntry<T> = {
  scope: object
  pool: ReturnType<typeof createResourcePool<T>>
  activeCount: number
  retired: boolean
  idleSince?: number
  lingerTimer?: ReturnType<typeof setTimeout>
  lingerLease?: { release(): Promise<void> }
  inFlightClose?: Promise<void>
}

/** Keep launch credentials only while a matching process is live. */
export function desktopRuntimePool<T>(options: DesktopRuntimePoolOptions = {}): DesktopRuntimePoolHandle<T> {
  const lingerMs = options.lingerMs ?? 0
  const maxIdle = options.maxIdle
  const maxIdlePerGroup = options.maxIdlePerGroup
  const idleGroupKey = options.idleGroupKey
  const entries = new Map<object, PoolEntry<T>>()

  const closingEntries = new Set<PoolEntry<T>>()

  const clearLinger = (entry: PoolEntry<T>) => {
    if (entry.lingerTimer) {
      clearTimeout(entry.lingerTimer)
      entry.lingerTimer = undefined
    }
    entry.idleSince = undefined
  }

  const releaseLingerNow = (entry: PoolEntry<T>, throwOnError = false): Promise<void> => {
    clearLinger(entry)
    const lingerLease = entry.lingerLease
    entry.lingerLease = undefined
    if (lingerLease) {
      closingEntries.add(entry)
      const closing = lingerLease.release().finally(() => {
        if (entry.inFlightClose === closing) entry.inFlightClose = undefined
        closingEntries.delete(entry)
      })
      entry.inFlightClose = closing
      return throwOnError ? closing : closing.catch(() => {})
    }
    if (entry.inFlightClose) {
      return throwOnError ? entry.inFlightClose : entry.inFlightClose.catch(() => {})
    }
    return Promise.resolve()
  }

  const evictExcessIdle = (newest: PoolEntry<T>) => {
    const idleEntries = [...entries.values()].filter(
      (candidate) => candidate.activeCount === 0 && !candidate.retired && candidate.lingerLease !== undefined
    )
    const toEvict = new Set<PoolEntry<T>>()
    if (maxIdlePerGroup !== undefined && maxIdlePerGroup >= 0 && idleGroupKey) {
      const group = idleGroupKey(newest.scope)
      if (group !== undefined) {
        const sameGroup = idleEntries
          .filter((candidate) => idleGroupKey(candidate.scope) === group)
          .sort((a, b) => (a.idleSince ?? 0) - (b.idleSince ?? 0))
        while (sameGroup.length > maxIdlePerGroup) {
          const victim = sameGroup.shift()
          if (victim) toEvict.add(victim)
        }
      }
    }
    if (maxIdle !== undefined && maxIdle >= 0) {
      const remaining = idleEntries
        .filter((candidate) => !toEvict.has(candidate))
        .sort((a, b) => (a.idleSince ?? 0) - (b.idleSince ?? 0))
      while (remaining.length > maxIdle) {
        const victim = remaining.shift()
        if (victim) toEvict.add(victim)
      }
    }
    for (const victim of toEvict) void releaseLingerNow(victim)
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
      async release(releaseOptions?: { closeIfSole?: boolean }) {
        if (released) return
        released = true
        currentEntry.activeCount = Math.max(0, currentEntry.activeCount - 1)
        if (lingerMs > 0 && !releaseOptions?.closeIfSole && currentEntry.activeCount === 0 && !currentEntry.retired) {
          // Retain the last lease during the linger grace window so the shared process stays warm.
          currentEntry.lingerLease = lease
          currentEntry.idleSince = Date.now()
          currentEntry.lingerTimer = setTimeout(() => {
            if (currentEntry.activeCount === 0 && currentEntry.lingerLease === lease) {
              void releaseLingerNow(currentEntry)
            }
          }, lingerMs)
          currentEntry.lingerTimer.unref?.()
          evictExcessIdle(currentEntry)
          return
        }
        await lease.release()
      }
    }
  }

  const handle = acquire as DesktopRuntimePoolHandle<T>
  handle.closeIdle = async () => {
    const candidates = new Set([...entries.values(), ...closingEntries])
    await Promise.all(
      [...candidates].filter((entry) => entry.activeCount === 0).map((entry) => releaseLingerNow(entry))
    )
  }
  handle.retireIdle = async (predicate, retireOptions) => {
    const candidates = new Set([...entries.values(), ...closingEntries])
    await Promise.all(
      [...candidates]
        .filter((entry) => entry.activeCount === 0 && predicate(entry.scope))
        .map((entry) => releaseLingerNow(entry, retireOptions?.throwOnError === true))
    )
  }
  handle.size = () => entries.size
  return handle
}
