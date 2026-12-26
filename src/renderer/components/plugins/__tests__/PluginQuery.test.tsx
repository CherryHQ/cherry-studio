import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defineEvent } from '@cherrystudio/plugin-sdk'
import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { usePluginQuery } from '@cherrystudio/plugin-sdk/ui'
import { installCacheApiMock } from '@renderer/data/hooks/__tests__/testUtils'
import { PartitionedPluginSwrCache } from '@renderer/services/plugins/pluginUiQuery'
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
})
