import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CacheService } from '../CacheService'

vi.unmock('@data/CacheService')

beforeEach(() => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      cache: {
        broadcastSync: vi.fn(),
        onSync: vi.fn(),
        getAllShared: vi.fn(async () => ({}))
      }
    }
  })
})

describe('CacheService memory LRU cap', () => {
  const services: CacheService[] = []

  afterEach(() => {
    vi.useRealTimers()
    for (const service of services.splice(0)) {
      service.cleanup()
    }
  })

  it('evicts least-recently-used inactive memory entries while preserving hook-, subscriber-, and retain-pinned keys', () => {
    const service = new CacheService({ maxInactiveMemoryEntries: 2 })
    services.push(service)

    service.registerHook('pinned.hook')
    service.setCasual('pinned.hook', 'hook-value')

    const listener = vi.fn()
    const unsubscribe = service.subscribe('pinned.sub', listener)
    service.setCasual('pinned.sub', 'sub-value')

    const releaseRetain = service.retainCasual('pinned.retain')
    service.setCasual('pinned.retain', 'retain-value')

    service.setCasual('casual.1', 1)
    service.setCasual('casual.2', 2)

    // Reading casual.1 refreshes its recency so casual.2 is evicted next.
    expect(service.getCasual('casual.1')).toBe(1)

    service.setCasual('casual.3', 3)

    expect(service.getCasual('pinned.hook')).toBe('hook-value')
    expect(service.getCasual('pinned.sub')).toBe('sub-value')
    expect(service.getCasual('pinned.retain')).toBe('retain-value')
    expect(service.getCasual('casual.1')).toBe(1)
    expect(service.getCasual('casual.2')).toBeUndefined()
    expect(service.getCasual('casual.3')).toBe(3)

    // Releasing each consumer puts its key into the inactive pool and enforces the cap.
    service.unregisterHook('pinned.hook')
    expect(service.getCasual('pinned.hook')).toBe('hook-value')
    expect(service.getCasual('casual.1')).toBeUndefined()

    unsubscribe()
    expect(service.getCasual('pinned.sub')).toBe('sub-value')
    expect(service.getCasual('casual.3')).toBeUndefined()

    releaseRetain()
    expect(service.getCasual('pinned.retain')).toBe('retain-value')
    expect(service.getCasual('pinned.hook')).toBeUndefined()
  })

  it('does not prematurely LRU-evict entries with an active explicit TTL and sweeps them once expired', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-30T00:00:00Z'))

    const service = new CacheService({ maxInactiveMemoryEntries: 2 })
    services.push(service)

    service.setCasual('ttl.entry', 'protected-by-ttl', 60_000)
    service.setCasual('casual.1', 1)
    service.setCasual('casual.2', 2)
    service.setCasual('casual.3', 3)

    expect(service.getCasual('ttl.entry')).toBe('protected-by-ttl')
    expect(service.getCasual('casual.1')).toBeUndefined()
    expect(service.getCasual('casual.2')).toBe(2)
    expect(service.getCasual('casual.3')).toBe(3)

    vi.advanceTimersByTime(61_000)
    service.setCasual('casual.4', 4)

    expect(service.getCasual('ttl.entry')).toBeUndefined()
    expect(service.getCasual('casual.2')).toBeUndefined()
    expect(service.getCasual('casual.3')).toBe(3)
    expect(service.getCasual('casual.4')).toBe(4)
  })
})
