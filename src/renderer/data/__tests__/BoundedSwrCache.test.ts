import { describe, expect, it } from 'vitest'

import { BoundedSwrCache } from '../BoundedSwrCache'

describe('BoundedSwrCache', () => {
  it('evicts the least-recently-used inactive entries while keeping active keys pinned', () => {
    const cache = new BoundedSwrCache({ maxInactiveEntries: 2 })
    const releasePinned = cache.acquire('pinned')

    cache.set('pinned', { data: 'keep' })
    cache.set('k1', { data: 1 })
    cache.set('k2', { data: 2 })

    // Touch k1 so k2 becomes the least-recently-used inactive entry.
    expect(cache.get('k1')).toEqual({ data: 1 })

    cache.set('k3', { data: 3 })

    expect(cache.get('pinned')).toEqual({ data: 'keep' })
    expect(cache.get('k1')).toEqual({ data: 1 })
    expect(cache.get('k2')).toBeUndefined()
    expect(cache.get('k3')).toEqual({ data: 3 })
    expect(cache.inactiveSize).toBe(2)

    // Releasing the pinned key moves it into the inactive pool and evicts the oldest inactive entry (k1).
    releasePinned()
    expect(cache.get('pinned')).toEqual({ data: 'keep' })
    expect(cache.get('k1')).toBeUndefined()
    expect(cache.get('k3')).toEqual({ data: 3 })
    expect(cache.inactiveSize).toBe(2)
  })

  it('reads entries via peek without mutating inactive LRU recency', () => {
    const cache = new BoundedSwrCache({ maxInactiveEntries: 2 })
    cache.set('k1', { data: 1 })
    cache.set('k2', { data: 2 })

    expect(cache.peek('k1')).toEqual({ data: 1 })

    cache.set('k3', { data: 3 })

    expect(cache.peek('k1')).toBeUndefined()
    expect(cache.peek('k2')).toEqual({ data: 2 })
    expect(cache.peek('k3')).toEqual({ data: 3 })
  })
})
