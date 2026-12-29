import { act, render, waitFor } from '@testing-library/react'
import { useState } from 'react'
import useSWR, { unstable_serialize, useSWRConfig } from 'swr'
import { describe, expect, it, vi } from 'vitest'

import { BoundedSwrCache } from '../BoundedSwrCache'
import { DataApiSwrProvider } from '../DataApiSwrProvider'
import { invalidateDataApiCache } from '../hooks/useDataApi'

vi.unmock('@data/hooks/useDataApi')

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

  it('protects SWR infinite companion keys ($len$, $ctx$) while their $inf$ owner is active', () => {
    const cache = new BoundedSwrCache({ maxInactiveEntries: 1 })
    const releaseInf = cache.acquire('$inf$topics')

    cache.set('$inf$topics', { data: [['p1']] })
    cache.set('$len$topics', { data: 1 })
    cache.set('$ctx$topics', { data: {} })
    cache.set('other-1', { data: 1 })
    cache.set('other-2', { data: 2 })

    expect(cache.get('$inf$topics')).toEqual({ data: [['p1']] })
    expect(cache.get('$len$topics')).toEqual({ data: 1 })
    expect(cache.get('$ctx$topics')).toEqual({ data: {} })
    expect(cache.get('other-1')).toBeUndefined()
    expect(cache.get('other-2')).toEqual({ data: 2 })

    releaseInf()
    expect(cache.inactiveSize).toBe(1)
  })
})

describe('DataApiSwrProvider', () => {
  it('pins mounted keys, bounds inactive keys across unmounts, and bridges invalidateDataApiCache', async () => {
    const fetchers = {
      '/items/1': vi.fn(async () => 'v1'),
      '/items/2': vi.fn(async () => 'v2'),
      '/items/3': vi.fn(async () => 'v3')
    }
    let observedCache: BoundedSwrCache | undefined

    function Probe({ activeKey }: { activeKey: keyof typeof fetchers }) {
      const { cache } = useSWRConfig()
      observedCache = cache as BoundedSwrCache
      const { data } = useSWR([activeKey], () => fetchers[activeKey](), { dedupingInterval: 0 })
      return <div data-testid="value">{data ?? 'loading'}</div>
    }

    function Harness() {
      const [key, setKey] = useState<keyof typeof fetchers>('/items/1')
      return (
        <DataApiSwrProvider maxInactiveEntries={1}>
          <button type="button" onClick={() => setKey('/items/2')}>
            to-2
          </button>
          <button type="button" onClick={() => setKey('/items/3')}>
            to-3
          </button>
          <Probe activeKey={key} />
        </DataApiSwrProvider>
      )
    }

    const view = render(<Harness />)

    await waitFor(() => {
      expect(view.getByTestId('value').textContent).toBe('v1')
    })

    // Non-React invalidateDataApiCache must revalidate the active DataApiSwrProvider cache.
    fetchers['/items/1'].mockResolvedValueOnce('v1-refreshed')
    await act(async () => {
      await invalidateDataApiCache('/items/1')
    })
    await waitFor(() => {
      expect(view.getByTestId('value').textContent).toBe('v1-refreshed')
    })

    // Switch through /items/2 -> /items/3 with maxInactiveEntries=1: /items/1 must be evicted.
    await act(async () => {
      view.getByText('to-2').click()
    })
    await waitFor(() => {
      expect(view.getByTestId('value').textContent).toBe('v2')
    })

    await act(async () => {
      view.getByText('to-3').click()
    })
    await waitFor(() => {
      expect(view.getByTestId('value').textContent).toBe('v3')
    })

    expect(observedCache?.get(unstable_serialize(['/items/3']))?.data).toBe('v3')
    expect(observedCache?.get(unstable_serialize(['/items/2']))?.data).toBe('v2')
    expect(observedCache?.get(unstable_serialize(['/items/1']))).toBeUndefined()
  })
})
