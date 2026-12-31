/**
 * useDataChange hook tests (real hook implementation).
 *
 * The hook is a thin lifecycle binding over DataApiService.onDataChanged; the
 * globally mocked '@data/DataApiService' provides a functional fan-out with
 * production batch semantics, so these tests drive it via
 * `_emitDataChange(...)` and verify subscribe/unsubscribe lifetime, stable
 * resubscription behavior, and latest-listener delivery.
 */
import { renderHook } from '@testing-library/react'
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
    renderHook(() => useDataChange('/agent-sessions', listener))

    const effect: DataApiDataChangeEffect = { endpoint: '/agent-sessions', kind: 'membership', entityIds: ['s1'] }
    mockService._emitDataChange([effect])

    expect(listener).toHaveBeenCalledExactlyOnceWith([effect])
  })

  it('unsubscribes on unmount', () => {
    const listener = vi.fn()
    const { unmount } = renderHook(() => useDataChange('/agent-sessions', listener))

    unmount()
    mockService._emitDataChange([{ endpoint: '/agent-sessions', kind: 'projection' }])

    expect(listener).not.toHaveBeenCalled()
  })

  it('subscribes to nothing for an empty endpoints array', () => {
    renderHook(() => useDataChange([], vi.fn()))

    expect(mockService.onDataChanged).not.toHaveBeenCalled()
  })

  it('invokes the latest listener without resubscribing', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = renderHook(({ listener }) => useDataChange('/agent-sessions', listener), {
      initialProps: { listener: first }
    })

    rerender({ listener: second })
    const effect: DataApiDataChangeEffect = { endpoint: '/agent-sessions', kind: 'projection' }
    mockService._emitDataChange([effect])

    expect(mockService.onDataChanged).toHaveBeenCalledTimes(1)
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledExactlyOnceWith([effect])
  })

  it('delivers only effects matching the subscribed route parameters', () => {
    const listener = vi.fn()
    renderHook(() => useDataChange('/agent-sessions/:sessionId', listener, { routeParams: { sessionId: 's1' } }))

    const matching: DataApiDataChangeEffect = {
      endpoint: '/agent-sessions/:sessionId',
      routeParams: { sessionId: 's1' },
      entityIds: ['s1']
    }
    const unscoped: DataApiDataChangeEffect = { endpoint: '/agent-sessions/:sessionId', entityIds: ['s1'] }
    mockService._emitDataChange([
      matching,
      { endpoint: '/agent-sessions/:sessionId', routeParams: { sessionId: 's2' }, entityIds: ['s2'] },
      unscoped
    ])

    expect(listener).toHaveBeenCalledExactlyOnceWith([matching, unscoped])
  })

  it('uses the latest route parameters without resubscribing', () => {
    const listener = vi.fn()
    const { rerender } = renderHook(
      ({ sessionId }) => useDataChange('/agent-sessions/:sessionId', listener, { routeParams: { sessionId } }),
      {
        initialProps: { sessionId: 's1' }
      }
    )

    rerender({ sessionId: 's2' })
    const effect: DataApiDataChangeEffect = {
      endpoint: '/agent-sessions/:sessionId',
      routeParams: { sessionId: 's2' },
      entityIds: ['s2']
    }
    mockService._emitDataChange([effect])

    expect(mockService.onDataChanged).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledExactlyOnceWith([effect])
  })
})
