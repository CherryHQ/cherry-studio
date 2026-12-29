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
    for (const service of services.splice(0)) {
      service.cleanup()
    }
  })

  it('evicts least-recently-used inactive memory entries while preserving hook- and subscriber-pinned keys', () => {
    const service = new CacheService({ maxInactiveMemoryEntries: 2 })
    services.push(service)

    service.registerHook('pinned.hook')
    service.setCasual('pinned.hook', 'hook-value')

    const listener = vi.fn()
    const unsubscribe = service.subscribe('pinned.sub', listener)
    service.setCasual('pinned.sub', 'sub-value')

    service.setCasual('casual.1', 1)
    service.setCasual('casual.2', 2)

    // Reading casual.1 refreshes its recency so casual.2 is evicted next.
    expect(service.getCasual('casual.1')).toBe(1)

    service.setCasual('casual.3', 3)

    expect(service.getCasual('pinned.hook')).toBe('hook-value')
    expect(service.getCasual('pinned.sub')).toBe('sub-value')
    expect(service.getCasual('casual.1')).toBe(1)
    expect(service.getCasual('casual.2')).toBeUndefined()
    expect(service.getCasual('casual.3')).toBe(3)

    // Releasing the last consumer puts the key into the inactive pool and enforces the cap.
    service.unregisterHook('pinned.hook')
    expect(service.getCasual('pinned.hook')).toBe('hook-value')
    expect(service.getCasual('casual.1')).toBeUndefined()

    unsubscribe()
    expect(service.getCasual('pinned.sub')).toBe('sub-value')
    expect(service.getCasual('casual.3')).toBeUndefined()
  })
})
