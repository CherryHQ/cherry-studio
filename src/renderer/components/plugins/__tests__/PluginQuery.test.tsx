import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import useSWR, { mutate as globalSwrMutate } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defineEvent } from '@cherrystudio/plugin-sdk'
import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { usePluginEvent, usePluginQuery } from '@cherrystudio/plugin-sdk/ui'
import { installCacheApiMock } from '@renderer/data/hooks/__tests__/testUtils'
import { PartitionedPluginSwrCache, PluginQueryHostManager } from '@renderer/services/plugins/pluginUiQuery'
import { clearPluginUiCaches, UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

import { CherryPluginUiHostProvider } from '../CherryPluginUiHostProvider'

vi.unmock('@data/CacheService')
vi.unmock('@data/hooks/useCache')
vi.mock('@renderer/services/plugins/registerBuiltinUiPlugins', () => ({
  getBuiltinUiPlugins: vi.fn(() => [])
}))

const pluginId = 'fixture.query'

function installHostIpc() {
  installCacheApiMock()
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  Object.assign(window.api as Record<string, unknown>, {
    ipcApi: {
      request: vi.fn(async () => []),
      on: vi.fn((channel: string, cb: (payload: unknown) => void) => {
        const set = listeners.get(channel) ?? new Set()
        set.add(cb)
        listeners.set(channel, set)
        return () => set.delete(cb)
      })
    }
  })
  return {
    emitEvent: (event: string, payload: unknown) => {
      for (const cb of listeners.get('plugin.event') ?? []) {
        cb({ pluginId, event, visibility: 'private', payload })
      }
    }
  }
}

describe('host-bridged usePluginQuery (SWR + bounded LRU + host barrier)', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('coalesces shared keys, resolves read-event races during in-flight fetches, and supports forced refresh', async () => {
    const { emitEvent } = installHostIpc()
    const registry = new UiPluginRegistry()
    const changed = defineEvent<{ v: number }>(pluginId, 'changed')

    let callCount = 0
    const resolvers: Array<(v: string) => void> = []
    const rejecters: Array<(err: Error) => void> = []
    const fetcher = vi.fn(({ force }: { signal: AbortSignal; force: boolean }) => {
      callCount += 1
      if (force) return Promise.resolve('forced-result')
      return new Promise<string>((resolve, reject) => {
        resolvers.push(resolve)
        rejecters.push(reject)
      })
    })

    function Probe({ id }: { readonly id: string }) {
      const q = usePluginQuery({
        key: 'shared-pr',
        fetcher,
        events: [changed],
        staleTimeMs: 60_000
      })
      return (
        <div>
          <output data-testid={`val-${id}`}>{q.data ?? 'empty'}</output>
          <output data-testid={`err-${id}`}>{q.error ? String(q.error) : 'none'}</output>
          <button type="button" onClick={() => void q.refresh({ force: true })}>
            refresh-{id}
          </button>
        </div>
      )
    }

    render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <Probe id="1" />
          <Probe id="2" />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // Both consumers share one single-flight initial request.
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))

    // Semantic event arrives WHILE request #1 is still in flight -> starts request #2.
    act(() => emitEvent('changed', { v: 2 }))
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))

    // Resolve request #2 first (post-event fresh data), then resolve stale request #1 late.
    act(() => resolvers[1]('fresh-v2'))
    await waitFor(() => expect(screen.getByTestId('val-1').textContent).toBe('fresh-v2'))

    act(() => resolvers[0]('stale-v1'))
    await act(async () => {
      await Promise.resolve()
    })
    // Stale pre-event response MUST NOT overwrite fresh post-event state.
    expect(screen.getByTestId('val-1').textContent).toBe('fresh-v2')
    expect(screen.getByTestId('val-2').textContent).toBe('fresh-v2')

    // Late rejection from an older superseded flight MUST NOT overwrite newer successful state.
    act(() => emitEvent('changed', { v: 3 }))
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3))
    act(() => emitEvent('changed', { v: 4 }))
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(4))

    act(() => resolvers[3]('fresh-v4'))
    await waitFor(() => expect(screen.getByTestId('val-1').textContent).toBe('fresh-v4'))

    act(() => rejecters[2](new Error('stale-v3-failure')))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId('val-1').textContent).toBe('fresh-v4')
    expect(screen.getByTestId('err-1').textContent).toBe('none')
    expect(screen.getByTestId('err-2').textContent).toBe('none')

    // Manual refresh forwards `force: true`.
    fireEvent.click(screen.getByRole('button', { name: 'refresh-1' }))
    await waitFor(() => expect(screen.getByTestId('val-1').textContent).toBe('forced-result'))
    expect(fetcher).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }))
    expect(callCount).toBe(5)
  })

  it('restores polling on fresh remount, handles falsy results, recovers from sync throws, and aborts on Clear Cache', async () => {
    installHostIpc()
    const registry = new UiPluginRegistry()
    let calls = 0
    let lastSignal: AbortSignal | undefined
    let shouldSyncThrow = false

    const fetcher = vi.fn(({ signal }: { signal: AbortSignal; force: boolean }) => {
      lastSignal = signal
      calls += 1
      if (shouldSyncThrow) {
        shouldSyncThrow = false
        throw new Error('sync validation failure')
      }
      if (calls === 1) return Promise.resolve(0)
      return Promise.resolve(calls)
    })

    function FalsyProbe({ queryKey }: { readonly queryKey: string }) {
      const q = usePluginQuery<number>({
        key: queryKey,
        fetcher,
        staleTimeMs: 60_000,
        poll: 80,
        jitterRatio: 0
      })
      return (
        <div>
          <output data-testid="val">{q.data === undefined ? 'undef' : String(q.data)}</output>
          <output data-testid="loading">{q.isLoading ? 'yes' : 'no'}</output>
          <output data-testid="err">{q.error ? 'err' : 'ok'}</output>
          <button type="button" onClick={() => void q.refresh()}>
            retry
          </button>
        </div>
      )
    }

    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <FalsyProbe queryKey="falsy-poll" />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // Valid falsy result `0` must NOT be reported as loading.
    await waitFor(() => expect(screen.getByTestId('val').textContent).toBe('0'))
    expect(screen.getByTestId('loading').textContent).toBe('no')

    // Unmount and remount while cached data is fresh — polling MUST resume.
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <div />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    const callsBeforeRemount = calls
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <FalsyProbe queryKey="falsy-poll" />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    await waitFor(() => expect(calls).toBeGreaterThan(callsBeforeRemount), { timeout: 2000 })

    // Synchronous fetcher throw transitions cleanly and recovers on retry.
    shouldSyncThrow = true
    fireEvent.click(screen.getByRole('button', { name: 'retry' }))
    await waitFor(() => expect(screen.getByTestId('err').textContent).toBe('err'))
    fireEvent.click(screen.getByRole('button', { name: 'retry' }))
    await waitFor(() => expect(screen.getByTestId('err').textContent).toBe('ok'))

    // Clear Cache barrier aborts active fetch and clears cached snapshot.
    const hangingFetcher = vi.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<number>((_resolve, reject) => {
          lastSignal = signal
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        })
    )
    function HangingProbe() {
      usePluginQuery({ key: 'hang', fetcher: hangingFetcher })
      return null
    }
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <HangingProbe />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    await waitFor(() => expect(hangingFetcher).toHaveBeenCalledTimes(1))
    const preClearSignal = lastSignal
    expect(preClearSignal?.aborted).toBe(false)

    act(() => clearPluginUiCaches(pluginId, 'cache', registry))
    expect(preClearSignal?.aborted).toBe(true)
    await waitFor(() => expect(hangingFetcher).toHaveBeenCalledTimes(2))
  })

  it('bounds inactive query entries per plugin via LRUCache while pinning active keys', () => {
    const cache = new PartitionedPluginSwrCache(2)
    const releaseActive = cache.acquire('p1\u00001\u00000\u0000pinned')
    cache.set('p1\u00001\u00000\u0000pinned', { data: 'stay' })
    cache.set('p1\u00001\u00000\u0000old-1', { data: 1 })
    cache.set('p1\u00001\u00000\u0000old-2', { data: 2 })
    cache.set('p1\u00001\u00000\u0000old-3', { data: 3 })

    // Active key stays pinned; oldest inactive key evicted by LRU cap of 2.
    expect(cache.get('p1\u00001\u00000\u0000pinned')).toEqual({ data: 'stay' })
    expect(cache.get('p1\u00001\u00000\u0000old-1')).toBeUndefined()
    expect(cache.get('p1\u00001\u00000\u0000old-2')).toEqual({ data: 2 })
    expect(cache.get('p1\u00001\u00000\u0000old-3')).toEqual({ data: 3 })
    releaseActive()
  })

  it('keeps polling active when a passive consumer shares the same key', async () => {
    installHostIpc()
    const registry = new UiPluginRegistry()
    let calls = 0
    const fetcher = vi.fn(async () => {
      calls += 1
      return calls
    })

    function ActivePoller() {
      const q = usePluginQuery({ key: 'mixed-poll', fetcher, poll: 60, jitterRatio: 0, staleTimeMs: 60_000 })
      return <output data-testid="active">{q.data ?? 'none'}</output>
    }

    function PassiveConsumer() {
      const q = usePluginQuery({ key: 'mixed-poll', fetcher, staleTimeMs: 60_000 })
      return <output data-testid="passive">{q.data ?? 'none'}</output>
    }

    render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <ActivePoller />
          <PassiveConsumer />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    await waitFor(() => expect(screen.getByTestId('passive').textContent).toBe('1'))
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2), { timeout: 2000 })
    expect(Number(screen.getByTestId('passive').textContent)).toBeGreaterThanOrEqual(2)
  })

  it('evicts updatedAt metadata with inactive LRU entries so remounting passive queries refetch', () => {
    const registry = new UiPluginRegistry()
    const manager = new PluginQueryHostManager(registry, 1)
    const key1 = `${pluginId}\0 1\0 0\0k1`
    const key2 = `${pluginId}\0 1\0 0\0k2`

    manager.cache.set(key1, { data: 'v1' })
    manager.recordSuccess(key1)
    expect(manager.hasCachedData(key1)).toBe(true)
    expect(manager.getUpdatedAt(key1)).toBeDefined()

    // Adding a second inactive entry evicts key1 from the 1-entry LRU AND drops its updatedAt.
    manager.cache.set(key2, { data: 'v2' })
    manager.recordSuccess(key2)
    expect(manager.hasCachedData(key1)).toBe(false)
    expect(manager.getUpdatedAt(key1)).toBeUndefined()
    manager.dispose()
  })

  it('starts dynamic polling when poll transitions from false before initial load to an active interval', async () => {
    installHostIpc()
    const registry = new UiPluginRegistry()
    let calls = 0
    const fetcher = vi.fn(async () => {
      calls += 1
      return { checksPending: calls < 2, calls }
    })

    function DynamicPollProbe() {
      const q = usePluginQuery({
        key: 'dynamic-poll',
        fetcher,
        staleTimeMs: 60_000,
        jitterRatio: 0,
        poll: ({ data }) => (data?.checksPending ? 40 : false)
      })
      return <output data-testid="calls">{q.data?.calls ?? 0}</output>
    }

    render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <DynamicPollProbe />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // Initial load returns checksPending=true -> dynamic poll transitions false -> 40ms and fetches #2.
    await waitFor(() => expect(screen.getByTestId('calls').textContent).toBe('2'), { timeout: 2000 })
    // Call #2 returned checksPending=false -> polling stops.
    const settled = calls
    await new Promise((r) => setTimeout(r, 120))
    expect(calls).toBe(settled)
  })

  it('preserves newer epoch controller tracking when an aborted earlier epoch settles late', () => {
    const registry = new UiPluginRegistry()
    const manager = new PluginQueryHostManager(registry)
    const controllerA = new AbortController()
    const controllerB = new AbortController()

    const untrackA = manager.trackController(pluginId, `${pluginId}\0 1\0 0\0k`, controllerA)
    manager.resetPlugin(pluginId)
    expect(controllerA.signal.aborted).toBe(true)

    const untrackB = manager.trackController(pluginId, `${pluginId}\0 1\0 1\0k`, controllerB)
    // Delayed cleanup from A must NOT delete B's controller set.
    untrackA()

    manager.resetPlugin(pluginId)
    expect(controllerB.signal.aborted).toBe(true)
    untrackB()
    manager.dispose()
  })

  it('isolates throwing event subscribers so later query invalidators still run', async () => {
    const { emitEvent } = installHostIpc()
    const registry = new UiPluginRegistry()
    const changed = defineEvent<{ v: number }>(pluginId, 'changed')
    let calls = 0
    const fetcher = vi.fn(async () => {
      calls += 1
      return `v${calls}`
    })

    function BadSubscriber() {
      usePluginEvent(changed, () => {
        throw new Error('broken subscriber')
      })
      return null
    }

    function QueryObserver() {
      const q = usePluginQuery({ key: 'isolated-sub', fetcher, events: [changed], staleTimeMs: 60_000 })
      return <output data-testid="val">{q.data ?? 'none'}</output>
    }

    render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <BadSubscriber />
          <QueryObserver />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    await waitFor(() => expect(screen.getByTestId('val').textContent).toBe('v1'))
    act(() => emitEvent('changed', { v: 2 }))
    await waitFor(() => expect(screen.getByTestId('val').textContent).toBe('v2'))
  })

  it('keeps host useSWR on SWR default cache while sharing plugin cache across independent plugin scopes', async () => {
    installHostIpc()
    const registry = new UiPluginRegistry()
    let hostCount = 0
    const hostKey = `host-data-api-${Date.now()}`

    function HostConsumer() {
      const { data } = useSWR(hostKey, async () => {
        hostCount += 1
        return `host-${hostCount}`
      })
      return <output data-testid="host-val">{data ?? 'empty'}</output>
    }

    let pluginCalls = 0
    const pluginFetcher = vi.fn(async () => {
      pluginCalls += 1
      return `plugin-${pluginCalls}`
    })

    function PluginSlot({ id }: { readonly id: string }) {
      const q = usePluginQuery({ key: 'cross-slot', fetcher: pluginFetcher, staleTimeMs: 60_000 })
      return <output data-testid={`slot-${id}`}>{q.data ?? 'empty'}</output>
    }

    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <HostConsumer />
        <PluginScopeProvider pluginId={pluginId}>
          <PluginSlot id="1" />
        </PluginScopeProvider>
        <PluginScopeProvider pluginId={pluginId}>
          <PluginSlot id="2" />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    await waitFor(() => expect(screen.getByTestId('host-val').textContent).toBe('host-1'))
    await waitFor(() => expect(screen.getByTestId('slot-1').textContent).toBe('plugin-1'))
    expect(screen.getByTestId('slot-2').textContent).toBe('plugin-1')
    expect(pluginCalls).toBe(1)

    // Default global SWR mutate MUST reach HostConsumer (proving CherryPluginUiHostProvider did not hijack host SWR).
    await act(async () => {
      await globalSwrMutate(hostKey)
    })
    await waitFor(() => expect(screen.getByTestId('host-val').textContent).toBe('host-2'))

    // Unmounting the first PluginScopeProvider MUST NOT tear down SWRGlobalState for the remaining PluginScopeProvider.
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <HostConsumer />
        <PluginScopeProvider pluginId={pluginId}>
          <PluginSlot id="2" />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    expect(screen.getByTestId('slot-2').textContent).toBe('plugin-1')
  })

  it('evicts inactive cached queries when a subscribed event arrives while unmounted', async () => {
    const { emitEvent } = installHostIpc()
    const registry = new UiPluginRegistry()
    const authChanged = defineEvent<{ user: string }>(pluginId, 'auth.changed')
    let activeUser = 'alice'
    const fetcher = vi.fn(async () => `${activeUser}-private-pr`)

    function PrivatePrPanel() {
      const q = usePluginQuery({
        key: 'private-pr-detail',
        fetcher,
        events: [authChanged],
        staleTimeMs: 60_000
      })
      return <output data-testid="pr-title">{q.data ?? 'loading'}</output>
    }

    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <PrivatePrPanel />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    await waitFor(() => expect(screen.getByTestId('pr-title').textContent).toBe('alice-private-pr'))

    // Close panel -> query entry moves to inactive LRU.
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <div />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // Switch account to Bob while panel is closed -> `auth.changed` MUST evict Alice's inactive entry.
    activeUser = 'bob'
    act(() => emitEvent('auth.changed', { user: 'bob' }))

    // Reopen panel within 60s staleTimeMs -> MUST NOT show Alice's retained private PR and MUST refetch as Bob.
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <PrivatePrPanel />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    expect(screen.getByTestId('pr-title').textContent).not.toBe('alice-private-pr')
    await waitFor(() => expect(screen.getByTestId('pr-title').textContent).toBe('bob-private-pr'))
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('revalidates on remount when an invalidating event arrived while an unmounted request was still pending', async () => {
    const { emitEvent } = installHostIpc()
    const registry = new UiPluginRegistry()
    const authChanged = defineEvent<{ user: string }>(pluginId, 'auth.changed')
    const firstRequest = Promise.withResolvers<string>()
    let callCount = 0
    const fetcher = vi.fn(async () => {
      callCount += 1
      if (callCount === 1) return firstRequest.promise
      return 'bob-fresh-pr'
    })

    function Panel() {
      const q = usePluginQuery({
        key: 'pending-then-event',
        fetcher,
        events: [authChanged],
        staleTimeMs: 60_000
      })
      return <output data-testid="pending-pr">{q.data ?? 'loading'}</output>
    }

    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <Panel />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))

    // Unmount while Request A is STILL pending (ignoring AbortSignal).
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <div />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // Invalidating event arrives while Request A is still in flight.
    act(() => emitEvent('auth.changed', { user: 'bob' }))

    // Remount passive observer BEFORE Request A settles -> MUST start Request B instead of sticking blank.
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <Panel />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByTestId('pending-pr').textContent).toBe('bob-fresh-pr'))

    // Late resolution of stale Request A MUST be discarded.
    await act(async () => {
      firstRequest.resolve('alice-stale-pr')
      await Promise.resolve()
    })
    expect(screen.getByTestId('pending-pr').textContent).toBe('bob-fresh-pr')
  })

  it('reconciles changing event subscriptions so obsolete events do not evict fresh cached data after unmount', async () => {
    const { emitEvent } = installHostIpc()
    const registry = new UiPluginRegistry()
    const evtA = defineEvent<{ v: number }>(pluginId, 'evt.a')
    const evtB = defineEvent<{ v: number }>(pluginId, 'evt.b')
    let version = 1
    const fetcher = vi.fn(async () => `data-v${version}`)

    function DynamicEventsPanel({ useB }: { readonly useB: boolean }) {
      const q = usePluginQuery({
        key: 'dynamic-events-key',
        fetcher,
        events: [useB ? evtB : evtA],
        staleTimeMs: 60_000
      })
      return <output data-testid="dyn-val">{q.data ?? 'loading'}</output>
    }

    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <DynamicEventsPanel useB={false} />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    await waitFor(() => expect(screen.getByTestId('dyn-val').textContent).toBe('data-v1'))

    // Switch subscription from evtA -> evtB while keeping the same key, then unmount.
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <DynamicEventsPanel useB />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <div />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // Obsolete evtA fires -> MUST NOT evict the cached value.
    version = 2
    act(() => emitEvent('evt.a', { v: 2 }))
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <DynamicEventsPanel useB />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    expect(screen.getByTestId('dyn-val').textContent).toBe('data-v1')
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Unmount again, then current evtB fires -> MUST evict and refetch on remount.
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <div />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    act(() => emitEvent('evt.b', { v: 2 }))
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <DynamicEventsPanel useB />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    await waitFor(() => expect(screen.getByTestId('dyn-val').textContent).toBe('data-v2'))
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('recovers when a passive observer remounts after stale settlement but before SWR macrotask FETCH cleanup runs', async () => {
    vi.useFakeTimers()
    try {
      const { emitEvent } = installHostIpc()
      const registry = new UiPluginRegistry()
      const authChanged = defineEvent<{ user: string }>(pluginId, 'auth.changed')
      const firstRequest = Promise.withResolvers<string>()
      let callCount = 0
      const fetcher = vi.fn(async () => {
        callCount += 1
        if (callCount === 1) return firstRequest.promise
        return 'fresh-after-macrotask-gap'
      })

      function Panel() {
        const q = usePluginQuery({
          key: 'settle-before-timer',
          fetcher,
          events: [authChanged],
          staleTimeMs: 60_000
        })
        return <output data-testid="timer-gap-val">{q.data ?? 'loading'}</output>
      }

      const view = render(
        <CherryPluginUiHostProvider registry={registry}>
          <PluginScopeProvider pluginId={pluginId}>
            <Panel />
          </PluginScopeProvider>
        </CherryPluginUiHostProvider>
      )

      expect(fetcher).toHaveBeenCalledTimes(1)

      // Unmount while Request A is pending, invalidate via event, then settle A WITHOUT advancing macrotask timers.
      view.rerender(
        <CherryPluginUiHostProvider registry={registry}>
          <PluginScopeProvider pluginId={pluginId}>
            <div />
          </PluginScopeProvider>
        </CherryPluginUiHostProvider>
      )
      act(() => emitEvent('auth.changed', { user: 'bob' }))
      await act(async () => {
        firstRequest.resolve('stale-a')
        await Promise.resolve()
        await Promise.resolve()
      })

      // Remount BEFORE SWR's setTimeout(..., 0) clears FETCH[key] -> MUST still trigger fresh Request B.
      await act(async () => {
        view.rerender(
          <CherryPluginUiHostProvider registry={registry}>
            <PluginScopeProvider pluginId={pluginId}>
              <Panel />
            </PluginScopeProvider>
          </CherryPluginUiHostProvider>
        )
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(screen.getByTestId('timer-gap-val').textContent).toBe('fresh-after-macrotask-gap')
    } finally {
      vi.useRealTimers()
    }
  })

  it('supports forced and predicate-matched event rules across both active and inactive queries', async () => {
    const { emitEvent } = installHostIpc()
    const registry = new UiPluginRegistry()
    const targetChanged = defineEvent<{ workspacePath: string; target: string }>(pluginId, 'vcs.target_changed')
    let serverTarget = 'main'
    const fetcher = vi.fn(async ({ force }: { readonly force: boolean }) => (force ? serverTarget : 'stale-main'))

    function WorkspacePanel() {
      const q = usePluginQuery({
        key: 'ws:/repo-a',
        fetcher,
        events: [
          {
            token: targetChanged,
            force: true,
            match: (payload) => payload.workspacePath === '/repo-a'
          }
        ],
        staleTimeMs: 60_000
      })
      return <output data-testid="ws-target">{q.data ?? 'loading'}</output>
    }

    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <WorkspacePanel />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    await waitFor(() => expect(screen.getByTestId('ws-target').textContent).toBe('stale-main'))

    // Non-matching workspace event is ignored.
    serverTarget = 'release'
    act(() => emitEvent('vcs.target_changed', { workspacePath: '/repo-other', target: 'release' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Matching workspace event triggers ONE forced refresh.
    act(() => emitEvent('vcs.target_changed', { workspacePath: '/repo-a', target: 'release' }))
    await waitFor(() => expect(screen.getByTestId('ws-target').textContent).toBe('release'))
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }))

    // Unmount panel, fire matching forced event -> inactive entry MUST be evicted AND remount MUST preserve force: true.
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <div />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    serverTarget = 'next'
    act(() => emitEvent('vcs.target_changed', { workspacePath: '/repo-a', target: 'next' }))
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <WorkspacePanel />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3))
    expect(fetcher).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }))
    await waitFor(() => expect(screen.getByTestId('ws-target').textContent).toBe('next'))
  })

  it('recovers when settlement precedes unmount and inactive invalidation before SWR macrotask cleanup runs', async () => {
    vi.useFakeTimers()
    try {
      const { emitEvent } = installHostIpc()
      const registry = new UiPluginRegistry()
      const authChanged = defineEvent<{ user: string }>(pluginId, 'auth.changed')
      const firstRequest = Promise.withResolvers<string>()
      let callCount = 0
      const fetcher = vi.fn(async () => {
        callCount += 1
        if (callCount === 1) return firstRequest.promise
        return 'fresh-after-post-settle-event'
      })

      function Panel() {
        const q = usePluginQuery({
          key: 'settle-then-unmount-then-event',
          fetcher,
          events: [authChanged],
          staleTimeMs: 60_000
        })
        return <output data-testid="post-settle-val">{q.data ?? 'loading'}</output>
      }

      const view = render(
        <CherryPluginUiHostProvider registry={registry}>
          <PluginScopeProvider pluginId={pluginId}>
            <Panel />
          </PluginScopeProvider>
        </CherryPluginUiHostProvider>
      )

      expect(fetcher).toHaveBeenCalledTimes(1)

      // 1. Request A settles FIRST (without advancing macrotask timers so SWR's FETCH[key] still exists).
      await act(async () => {
        firstRequest.resolve('stale-a')
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByTestId('post-settle-val').textContent).toBe('stale-a')

      // 2. Observer unmounts, then invalidating event arrives BEFORE SWR's setTimeout(..., 0) runs.
      view.rerender(
        <CherryPluginUiHostProvider registry={registry}>
          <PluginScopeProvider pluginId={pluginId}>
            <div />
          </PluginScopeProvider>
        </CherryPluginUiHostProvider>
      )
      act(() => emitEvent('auth.changed', { user: 'bob' }))

      // 3. Observer remounts BEFORE SWR's setTimeout(..., 0) runs -> MUST still trigger fresh Request B!
      await act(async () => {
        view.rerender(
          <CherryPluginUiHostProvider registry={registry}>
            <PluginScopeProvider pluginId={pluginId}>
              <Panel />
            </PluginScopeProvider>
          </CherryPluginUiHostProvider>
        )
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(screen.getByTestId('post-settle-val').textContent).toBe('fresh-after-post-settle-event')
    } finally {
      vi.useRealTimers()
    }
  })

  it('validates inactive event payloads against token schemas before invoking plugin match predicates', async () => {
    const { emitEvent } = installHostIpc()
    const registry = new UiPluginRegistry()
    const typedEvent = defineEvent<{ readonly workspacePath: string }>(pluginId, 'typed.pr', {
      schema: {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate(value) {
            if (
              value &&
              typeof value === 'object' &&
              typeof (value as { workspacePath?: unknown }).workspacePath === 'string'
            ) {
              return { value: value as { readonly workspacePath: string } }
            }
            return { issues: [{ message: 'expected { workspacePath: string }' }] }
          }
        }
      }
    })
    const matcher = vi.fn((payload: { readonly workspacePath: string }) => payload.workspacePath.startsWith('/repo'))
    let version = 1
    const fetcher = vi.fn(async () => `v${version}`)

    function Panel() {
      const q = usePluginQuery({
        key: 'typed-inactive-schema',
        fetcher,
        events: [{ token: typedEvent, match: matcher }],
        staleTimeMs: 60_000
      })
      return <output data-testid="typed-val">{q.data ?? 'loading'}</output>
    }

    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <Panel />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    await waitFor(() => expect(screen.getByTestId('typed-val').textContent).toBe('v1'))

    // Unmount so query stays retained inactive.
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <div />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // Emit malformed payload (would throw TypeError in matcher if unvalidated) -> MUST drop before invoking matcher.
    version = 2
    act(() => emitEvent('typed.pr', { workspacePath: 42 }))
    expect(matcher).not.toHaveBeenCalled()

    // Remount -> cached v1 MUST still be intact (not evicted by malformed event).
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <Panel />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    expect(screen.getByTestId('typed-val').textContent).toBe('v1')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('uses updated match predicates when observer options change without changing event tokens', async () => {
    const { emitEvent } = installHostIpc()
    const registry = new UiPluginRegistry()
    const prUpdated = defineEvent<{ readonly number: number }>(pluginId, 'pr.updated')
    let version = 1
    const fetcher = vi.fn(async () => `pr-v${version}`)

    function Panel({ prNumber }: { readonly prNumber: number }) {
      const q = usePluginQuery({
        key: 'dynamic-predicate-key',
        fetcher,
        events: [{ token: prUpdated, match: (payload) => payload.number === prNumber }],
        staleTimeMs: 60_000
      })
      return <output data-testid="pred-val">{q.data ?? 'loading'}</output>
    }

    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <Panel prNumber={1} />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    await waitFor(() => expect(screen.getByTestId('pred-val').textContent).toBe('pr-v1'))

    // Rerender with updated predicate (prNumber=2) while keeping same key and event token.
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <Panel prNumber={2} />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    // Old predicate target (1) is ignored; new predicate target (2) triggers refresh.
    version = 2
    act(() => emitEvent('pr.updated', { number: 1 }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(fetcher).toHaveBeenCalledTimes(1)

    act(() => emitEvent('pr.updated', { number: 2 }))
    await waitFor(() => expect(screen.getByTestId('pred-val').textContent).toBe('pr-v2'))
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('freezes prior key inactive predicates when a mounted observer switches keys and preserves forced rules after ordinary events', async () => {
    const { emitEvent } = installHostIpc()
    const registry = new UiPluginRegistry()
    const prUpdated = defineEvent<{ readonly workspacePath: string }>(pluginId, 'pr.updated')
    const targetChanged = defineEvent<{ readonly workspacePath: string; readonly target: string }>(
      pluginId,
      'vcs.target_changed'
    )
    const serverState: Record<string, string> = { '/ws-a': 'main-a', '/ws-b': 'main-b' }
    const fetcher = vi.fn(async (ws: string, { force }: { readonly force: boolean }) =>
      force ? serverState[ws] : `cached-${ws}`
    )

    function WorkspacePanel({ ws }: { readonly ws: string }) {
      const q = usePluginQuery({
        key: `ws:${ws}`,
        fetcher: (ctx) => fetcher(ws, ctx),
        events: [
          { token: prUpdated, match: (p) => p.workspacePath === ws },
          { token: targetChanged, force: true, match: (p) => p.workspacePath === ws }
        ],
        staleTimeMs: 60_000
      })
      return <output data-testid="switch-val">{q.data ?? 'loading'}</output>
    }

    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <WorkspacePanel ws="/ws-a" />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    await waitFor(() => expect(screen.getByTestId('switch-val').textContent).toBe('cached-/ws-a'))

    // Switch the SAME mounted observer from /ws-a to /ws-b -> /ws-a moves to inactive cache with FROZEN /ws-a predicates.
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <WorkspacePanel ws="/ws-b" />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    await waitFor(() => expect(screen.getByTestId('switch-val').textContent).toBe('cached-/ws-b'))

    // 1. Ordinary event for /ws-a fires while /ws-a is inactive (evicts /ws-a cache, MUST retain forced rule for /ws-a).
    serverState['/ws-a'] = 'release-a'
    act(() => emitEvent('pr.updated', { workspacePath: '/ws-a' }))

    // 2. Forced target-branch event for /ws-a fires AFTER the ordinary event -> MUST still match /ws-a's frozen predicate & markForce!
    act(() => emitEvent('vcs.target_changed', { workspacePath: '/ws-a', target: 'release-a' }))

    // 3. Switch back to /ws-a within 60s staleTimeMs -> MUST NOT reuse cached-/ws-a and MUST call fetcher with force: true!
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={pluginId}>
          <WorkspacePanel ws="/ws-a" />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    await waitFor(() => expect(screen.getByTestId('switch-val').textContent).toBe('release-a'))
    expect(fetcher).toHaveBeenLastCalledWith('/ws-a', expect.objectContaining({ force: true }))
  })
})
