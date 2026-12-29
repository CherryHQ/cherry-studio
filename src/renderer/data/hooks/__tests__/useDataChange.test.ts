/**
 * useDataChange hook tests (real hook implementation).
 *
 * The hook is a thin lifecycle binding over DataApiService.onDataChanged; the
 * globally mocked '@data/DataApiService' provides a functional fan-out with
 * production batch semantics, so these tests drive it via
 * `_emitDataChange(...)` and verify subscribe/unsubscribe lifetime, stable
 * resubscription behavior, and latest-listener delivery.
 */
import { act, render, renderHook } from '@testing-library/react'
import { Activity, createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'

// Tests exercise the real hook; the global renderer setup otherwise replaces
// the useDataApi module with a mock for consuming components.
vi.unmock('@data/hooks/useDataApi')

import { useDataChange } from '../useDataApi'

const mockService = dataApiService as unknown as {
  onDataChanged: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  _emitDataChange: (effects: DataApiDataChangeEffect[]) => void
  _resetMockState: () => void
}

describe('useDataChange', () => {
  beforeEach(() => {
    mockService._resetMockState()
    mockService.onDataChanged.mockClear()
  })

  it('subscribes on mount and delivers matching effects', () => {
    const listener = vi.fn()
    renderHook(() => useDataChange('/topics', listener))

    const effect: DataApiDataChangeEffect = { endpoint: '/topics', kind: 'membership', entityIds: ['t1'] }
    mockService._emitDataChange([effect])

    expect(listener).toHaveBeenCalledExactlyOnceWith([effect])
  })

  it('unsubscribes on unmount', () => {
    const listener = vi.fn()
    const { unmount } = renderHook(() => useDataChange('/topics', listener))

    unmount()
    mockService._emitDataChange([{ endpoint: '/topics', kind: 'projection' }])

    expect(listener).not.toHaveBeenCalled()
  })

  it('subscribes to nothing for an empty endpoints array', () => {
    renderHook(() => useDataChange([], vi.fn()))

    expect(mockService.onDataChanged).not.toHaveBeenCalled()
  })

  it('invokes the latest listener without resubscribing', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = renderHook(({ listener }) => useDataChange('/topics', listener), {
      initialProps: { listener: first }
    })

    rerender({ listener: second })
    const effect: DataApiDataChangeEffect = { endpoint: '/topics', kind: 'projection' }
    mockService._emitDataChange([effect])

    expect(mockService.onDataChanged).toHaveBeenCalledTimes(1)
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledExactlyOnceWith([effect])
  })

  it('delivers only effects matching the subscribed route parameters', () => {
    const listener = vi.fn()
    renderHook(() => useDataChange('/topics/:id', listener, { routeParams: { id: 't1' } }))

    const matching: DataApiDataChangeEffect = {
      endpoint: '/topics/:id',
      routeParams: { id: 't1' },
      entityIds: ['t1']
    }
    const unscoped: DataApiDataChangeEffect = { endpoint: '/topics/:id', entityIds: ['t1'] }
    mockService._emitDataChange([
      matching,
      { endpoint: '/topics/:id', routeParams: { id: 't2' }, entityIds: ['t2'] },
      unscoped
    ])

    expect(listener).toHaveBeenCalledExactlyOnceWith([matching, unscoped])
  })

  it('uses the latest route parameters without resubscribing', () => {
    const listener = vi.fn()
    const { rerender } = renderHook(({ id }) => useDataChange('/topics/:id', listener, { routeParams: { id } }), {
      initialProps: { id: 't1' }
    })

    rerender({ id: 't2' })
    const effect: DataApiDataChangeEffect = {
      endpoint: '/topics/:id',
      routeParams: { id: 't2' },
      entityIds: ['t2']
    }
    mockService._emitDataChange([effect])

    expect(mockService.onDataChanged).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledExactlyOnceWith([effect])
  })

  it('catches up matching effects missed while hidden under React <Activity>', () => {
    const listener = vi.fn()
    function Subscriber({ sessionId }: { sessionId: string }) {
      useDataChange('/agent-sessions/:sessionId/messages', listener, { routeParams: { sessionId } })
      return null
    }
    const renderActivity = (mode: 'visible' | 'hidden', sessionId: string) =>
      createElement(Activity, { mode, children: createElement(Subscriber, { sessionId }) })

    const { rerender } = render(renderActivity('visible', 's1'))

    rerender(renderActivity('hidden', 's1'))

    const missedForSession: DataApiDataChangeEffect = {
      endpoint: '/agent-sessions/:sessionId/messages',
      routeParams: { sessionId: 's1' },
      kind: 'membership',
      entityIds: ['msg-new']
    }
    const otherSession: DataApiDataChangeEffect = {
      endpoint: '/agent-sessions/:sessionId/messages',
      routeParams: { sessionId: 's2' },
      kind: 'membership',
      entityIds: ['msg-other']
    }
    act(() => {
      mockService._emitDataChange([missedForSession, otherSession])
    })
    expect(listener).not.toHaveBeenCalled()

    rerender(renderActivity('visible', 's1'))
    expect(listener).toHaveBeenCalledExactlyOnceWith([missedForSession])

    // Re-hiding and re-showing with no intervening changes does not replay again.
    listener.mockClear()
    rerender(renderActivity('hidden', 's1'))
    rerender(renderActivity('visible', 's1'))
    expect(listener).not.toHaveBeenCalled()
  })

  it('does not replay missed effects when routeParams changed while hidden under <Activity>', () => {
    const listener = vi.fn()
    function Subscriber({ sessionId }: { sessionId: string }) {
      useDataChange('/agent-sessions/:sessionId/messages', listener, { routeParams: { sessionId } })
      return null
    }
    const renderActivity = (mode: 'visible' | 'hidden', sessionId: string) =>
      createElement(Activity, { mode, children: createElement(Subscriber, { sessionId }) })

    const { rerender } = render(renderActivity('visible', 's1'))

    rerender(renderActivity('hidden', 's1'))

    act(() => {
      mockService._emitDataChange([
        {
          endpoint: '/agent-sessions/:sessionId/messages',
          routeParams: { sessionId: 's2' },
          kind: 'membership',
          entityIds: ['msg-s2']
        }
      ])
    })

    rerender(renderActivity('visible', 's2'))
    expect(listener).not.toHaveBeenCalled()
  })
})
