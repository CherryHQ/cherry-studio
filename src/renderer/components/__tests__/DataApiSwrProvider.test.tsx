import { act, render, waitFor } from '@testing-library/react'
import { useEffect, useState } from 'react'
import useSWR, { unstable_serialize, useSWRConfig } from 'swr'
import useSWRInfinite, { unstable_serialize as unstable_serialize_infinite } from 'swr/infinite'
import { describe, expect, it, vi } from 'vitest'

import type { BoundedSwrCache } from '@data/BoundedSwrCache'
import { invalidateDataApiCache } from '@data/hooks/useDataApi'

import { DataApiSwrProvider } from '../DataApiSwrProvider'

vi.unmock('@data/hooks/useDataApi')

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

  it('pins real useSWRInfinite aggregate and page records beyond the inactive cap and avoids redundant refetches (F3)', async () => {
    const fetchPage = vi.fn(async ([, pageIndex]: readonly [string, number]) => ({
      items: [`item-${pageIndex}`],
      nextCursor: `cursor-${pageIndex + 1}`
    }))
    let observedCache: BoundedSwrCache | undefined
    let setSizeRef: ((size: number) => Promise<unknown>) | undefined

    function InfiniteProbe() {
      const { cache } = useSWRConfig()
      observedCache = cache as BoundedSwrCache
      const getKey = (index: number, prev: { nextCursor?: string } | null) =>
        index === 0 || prev?.nextCursor ? (['cursor-feed', index] as const) : null
      const { data, size, setSize } = useSWRInfinite(getKey, fetchPage, {
        revalidateFirstPage: false,
        revalidateIfStale: false,
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
        dedupingInterval: 0
      })
      setSizeRef = setSize
      return (
        <div>
          <span data-testid="size">{size}</span>
          <span data-testid="count">{data?.length ?? 0}</span>
        </div>
      )
    }

    function Harness() {
      const [mounted, setMounted] = useState(true)
      return (
        <DataApiSwrProvider maxInactiveEntries={2}>
          <button type="button" onClick={() => setMounted(false)}>
            unmount
          </button>
          {mounted && <InfiniteProbe />}
        </DataApiSwrProvider>
      )
    }

    const view = render(<Harness />)
    await waitFor(() => {
      expect(view.getByTestId('count').textContent).toBe('1')
    })

    // Expand to 5 pages (> maxInactiveEntries=2) so earlier pages would be evicted if unpinned.
    await act(async () => {
      await setSizeRef?.(5)
    })
    await waitFor(() => {
      expect(view.getByTestId('size').textContent).toBe('5')
      expect(view.getByTestId('count').textContent).toBe('5')
    })
    expect(fetchPage).toHaveBeenCalledTimes(5)

    // Inject unrelated inactive churn well past maxInactiveEntries=2.
    act(() => {
      for (let i = 0; i < 10; i += 1) {
        observedCache?.set(`unrelated-${i}`, { data: i })
      }
    })

    const infiniteKey = unstable_serialize_infinite(() => ['cursor-feed', 0])
    expect((observedCache?.peek(infiniteKey) as { _l?: number } | undefined)?._l).toBe(5)
    for (let i = 0; i < 5; i += 1) {
      expect(observedCache?.peek(unstable_serialize(['cursor-feed', i]))?.data).toEqual({
        items: [`item-${i}`],
        nextCursor: `cursor-${i + 1}`
      })
    }

    // Loading page 6 must fetch ONLY page 5 (never refetching pinned pages 0..4).
    await act(async () => {
      await setSizeRef?.(6)
    })
    await waitFor(() => {
      expect(view.getByTestId('size').textContent).toBe('6')
      expect(view.getByTestId('count').textContent).toBe('6')
    })
    expect(fetchPage).toHaveBeenCalledTimes(6)

    // Unmounting releases the aggregate and all 6 page keys back into the bounded inactive pool.
    await act(async () => {
      view.getByText('unmount').click()
    })
    expect(observedCache?.activeSize).toBe(0)
    expect(observedCache?.inactiveSize).toBeLessThanOrEqual(2)
  })

  it('keeps pending pages with their original list when the query changes', async () => {
    const pending = Promise.withResolvers<string>()
    const fetchPage = vi.fn(async ([list, previous]: readonly [string, string | null]) => list + (previous ? '2' : '1'))
    let cache!: BoundedSwrCache
    let loadMore!: () => Promise<unknown>

    function List({ name }: { name: string }) {
      cache = useSWRConfig().cache as BoundedSwrCache
      const { data, setSize } = useSWRInfinite((_, previous: string | null) => [name, previous] as const, fetchPage)
      loadMore = () => setSize(2)
      return <div>{data?.join(',')}</div>
    }

    const app = (name: string) => (
      <DataApiSwrProvider>
        <List name={name} />
      </DataApiSwrProvider>
    )
    const view = render(app('A'))
    await view.findByText('A1')

    // Loading the next page revalidates the first one before deriving the next key.
    fetchPage.mockReturnValueOnce(pending.promise)
    let loading!: Promise<unknown>
    act(() => {
      loading = loadMore()
    })
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2))
    view.rerender(app('B'))
    await view.findByText('B1')
    await act(async () => {
      pending.resolve('A1')
      await loading
    })

    expect(fetchPage).toHaveBeenLastCalledWith(['A', 'A1'])
    expect(cache.activeSize).toBe(2) // Only B's aggregate and first page remain mounted.
    view.rerender(app('A'))
    expect(view.container.textContent).toBe('A1,A2')
  })

  it('pins useFileHydration-style batch loaders whose getKey returns null when called without index (F3)', async () => {
    const fetchBatch = vi.fn(async ([, ids]: readonly [string, readonly string[]]) =>
      Object.fromEntries(ids.map((id) => [id, `meta:${id}`]))
    )
    let observedCache: BoundedSwrCache | undefined

    function BatchProbe({ batches }: { batches: string[][] }) {
      const { cache } = useSWRConfig()
      observedCache = cache as BoundedSwrCache
      // Mirrors useFileHydration: calling getKey() with undefined index returns null.
      const getKey = (index: number) => (batches[index] ? (['files-hydration', batches[index]] as const) : null)
      const { data, isValidating, size, setSize } = useSWRInfinite(getKey, fetchBatch, {
        revalidateFirstPage: false,
        revalidateIfStale: false,
        revalidateOnMount: true,
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
        dedupingInterval: 0
      })

      useEffect(() => {
        if (!isValidating && size !== batches.length) void setSize(batches.length)
      }, [batches.length, isValidating, setSize, size])

      return <div data-testid="batch-count">{data?.length ?? 0}</div>
    }

    function Harness() {
      const [batchCount, setBatchCount] = useState(5)
      const batches = Array.from({ length: batchCount }, (_, i) => [`file-${i}`])
      return (
        <DataApiSwrProvider maxInactiveEntries={2}>
          <button type="button" onClick={() => setBatchCount(6)}>
            add-batch
          </button>
          <BatchProbe batches={batches} />
        </DataApiSwrProvider>
      )
    }

    const view = render(<Harness />)
    await waitFor(() => {
      expect(view.getByTestId('batch-count').textContent).toBe('5')
    })
    expect(fetchBatch).toHaveBeenCalledTimes(5)

    // Unrelated churn cannot evict any of the 5 mounted hydration batches.
    act(() => {
      for (let i = 0; i < 8; i += 1) {
        observedCache?.set(`churn-${i}`, { data: i })
      }
    })

    // Adding a 6th batch must fetch ONLY batch 5 (0 redundant IPC calls for batches 0..4).
    await act(async () => {
      view.getByText('add-batch').click()
    })
    await waitFor(() => {
      expect(view.getByTestId('batch-count').textContent).toBe('6')
    })
    expect(fetchBatch).toHaveBeenCalledTimes(6)
  })
})
