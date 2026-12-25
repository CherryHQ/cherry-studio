import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defineEvent, type PluginEventToken } from '@cherrystudio/plugin-sdk'
import { type PluginUiHostBridge, PluginScopeProvider, PluginUiHostProvider } from '@cherrystudio/plugin-sdk/host'
import { usePluginQuery } from '@cherrystudio/plugin-sdk/ui'

const pluginId = 'fixture.query'

function createBridge() {
  const eventListeners = new Map<
    string,
    Set<(payload: unknown, scope?: Record<string, string>, meta?: unknown) => void>
  >()
  const bridge: PluginUiHostBridge = {
    invokeRpc: vi.fn(async () => undefined),
    subscribeEvent: (targetPluginId, event, listener) => {
      const key = `${targetPluginId}:${event}`
      const bucket = eventListeners.get(key) ?? new Set()
      bucket.add(listener as (payload: unknown, scope?: Record<string, string>, meta?: unknown) => void)
      eventListeners.set(key, bucket)
      return () => {
        bucket.delete(listener as (payload: unknown, scope?: Record<string, string>, meta?: unknown) => void)
      }
    },
    usePersistCache: (_pluginId, _key, initialValue) => [initialValue, () => {}] as const,
    useSharedCache: (_pluginId, _key, initialValue) => [initialValue, () => {}] as const,
    useContextKey: () => {},
    useTranslation: () => ({ t: (key) => key })
  }
  const emit = (event: string, payload: unknown) => {
    for (const listener of eventListeners.get(`${pluginId}:${event}`) ?? []) {
      listener(payload, undefined, undefined)
    }
  }
  return { bridge, emit }
}

function QueryProbe({
  fetcher,
  events,
  queryKey = 'shared'
}: {
  readonly fetcher: (context: { signal: AbortSignal; force: boolean }) => Promise<string>
  readonly events?: readonly PluginEventToken<unknown>[]
  readonly queryKey?: string
}) {
  const query = usePluginQuery({
    key: queryKey,
    fetcher,
    events,
    staleTimeMs: 60_000,
    poll: 1_000,
    jitterRatio: 0
  })
  return (
    <div>
      <output data-testid="value">{query.data ?? 'empty'}</output>
      <output data-testid="fetching">{query.isFetching ? 'yes' : 'no'}</output>
      <button type="button" onClick={() => void query.refresh()}>
        refresh
      </button>
    </div>
  )
}

describe('usePluginQuery', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('shares a single-flight query across consumers and refreshes on events and manual refresh', async () => {
    const { bridge, emit } = createBridge()
    const changed = defineEvent<{ value: string }>(pluginId, 'changed')
    let calls = 0
    let resolveFirst!: (value: string) => void
    const fetcher = vi.fn(({ force }: { signal: AbortSignal; force: boolean }) => {
      calls += 1
      if (calls === 1) {
        return new Promise<string>((resolve) => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve(force ? 'forced' : `value-${calls}`)
    })

    const view = render(
      <PluginUiHostProvider bridge={bridge}>
        <PluginScopeProvider pluginId={pluginId}>
          <QueryProbe fetcher={fetcher} events={[changed]} />
          <QueryProbe fetcher={fetcher} events={[changed]} />
        </PluginScopeProvider>
      </PluginUiHostProvider>
    )
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
    expect(screen.getAllByTestId('value').map((node) => node.textContent)).toEqual(['empty', 'empty'])
    act(() => resolveFirst('first'))
    await waitFor(() =>
      expect(screen.getAllByTestId('value').map((node) => node.textContent)).toEqual(['first', 'first'])
    )

    act(() => emit('changed', { value: 'from-event' }))
    await waitFor(() =>
      expect(screen.getAllByTestId('value').map((node) => node.textContent)).toEqual(['value-2', 'value-2'])
    )

    fireEvent.click(screen.getAllByRole('button', { name: 'refresh' })[0])
    await waitFor(() =>
      expect(screen.getAllByTestId('value').map((node) => node.textContent)).toEqual(['forced', 'forced'])
    )
    expect(fetcher).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }))
    view.unmount()
  })

  it('polls only while mounted and refreshes after the interval', async () => {
    vi.useFakeTimers()
    const { bridge } = createBridge()
    let calls = 0
    const fetcher = vi.fn(async () => `value-${++calls}`)

    const view = render(
      <PluginUiHostProvider bridge={bridge}>
        <PluginScopeProvider pluginId={pluginId}>
          <QueryProbe fetcher={fetcher} queryKey="polling" />
        </PluginScopeProvider>
      </PluginUiHostProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('value').textContent).toBe('value-1')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('value').textContent).toBe('value-2')

    view.unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
})
