/**
 * DataApiService data change fan-out tests (real implementation).
 *
 * Verifies the renderer subscription facility's frozen semantics: single
 * construction-time attach of the fixed IPC channel, exact endpoint routing,
 * one merged callback per notification per listener, array-only callback
 * payloads, unsubscribe behavior, and per-listener error isolation.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { DataApiDataChangeEffect, GetMethodApiPaths } from '@shared/data/api/types'

// The global renderer setup replaces this module with a mock for consuming
// components; these tests exercise the real implementation.
vi.unmock('@data/DataApiService')

import { DataApiService } from '@data/DataApiService'

/** Captures the channel callback that the service attaches via preload. */
let channelCallback: ((effects: DataApiDataChangeEffect[]) => void) | undefined
const onDataChangedBridge = vi.fn((callback: (effects: DataApiDataChangeEffect[]) => void) => {
  channelCallback = callback
  return () => {
    channelCallback = undefined
  }
})

function emit(effects: DataApiDataChangeEffect[]): void {
  expect(channelCallback, 'channel listener must be attached before emitting').toBeDefined()
  channelCallback!(effects)
}

describe('DataApiService.onDataChanged', () => {
  let service: DataApiService

  beforeEach(() => {
    channelCallback = undefined
    onDataChangedBridge.mockClear()
    vi.stubGlobal('api', { dataApi: { onDataChanged: onDataChangedBridge } })
    service = new DataApiService()
  })

  it('attaches the underlying fixed channel once, at construction', () => {
    expect(onDataChangedBridge).toHaveBeenCalledTimes(1)

    service.onDataChanged('/agent-sessions', vi.fn())
    service.onDataChanged('/tags', vi.fn())

    expect(onDataChangedBridge).toHaveBeenCalledTimes(1)
  })

  it('routes by exact endpoint match and always delivers an array', () => {
    const sessionsListener = vi.fn()
    const tagsListener = vi.fn()
    service.onDataChanged('/agent-sessions', sessionsListener)
    service.onDataChanged('/tags', tagsListener)

    const effect: DataApiDataChangeEffect = { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['s1'] }
    emit([effect])

    expect(sessionsListener).toHaveBeenCalledExactlyOnceWith([effect])
    expect(tagsListener).not.toHaveBeenCalled()
  })

  it('merges all matching entries of one notification into a single callback', () => {
    const listener = vi.fn()
    service.onDataChanged(['/agent-sessions', '/agent-sessions/latest'], listener)

    const membership: DataApiDataChangeEffect = {
      endpoint: '/agent-sessions',
      kind: 'membership',
      entityIds: ['s1']
    }
    const order: DataApiDataChangeEffect = {
      endpoint: '/agent-sessions',
      kind: 'order',
      dimension: 'lastActivityAt'
    }
    const latest: DataApiDataChangeEffect = { endpoint: '/agent-sessions/latest' }
    const unrelated: DataApiDataChangeEffect = { endpoint: '/tags', kind: 'projection' }
    emit([membership, order, latest, unrelated])

    expect(listener).toHaveBeenCalledExactlyOnceWith([membership, order, latest])
  })

  it('does not aggregate across notifications', () => {
    const listener = vi.fn()
    service.onDataChanged('/agent-sessions', listener)

    const first: DataApiDataChangeEffect = { endpoint: '/agent-sessions', kind: 'projection' }
    const second: DataApiDataChangeEffect = { endpoint: '/agent-sessions', kind: 'membership' }
    emit([first])
    emit([second])

    expect(listener).toHaveBeenCalledTimes(2)
    expect(listener).toHaveBeenNthCalledWith(1, [first])
    expect(listener).toHaveBeenNthCalledWith(2, [second])
  })

  it('accepts a single endpoint and an endpoint array equivalently', () => {
    const single = vi.fn()
    const asArray = vi.fn()
    service.onDataChanged('/agent-sessions', single)
    service.onDataChanged(['/agent-sessions'], asArray)

    const effect: DataApiDataChangeEffect = { endpoint: '/agent-sessions', kind: 'projection' }
    emit([effect])

    expect(single).toHaveBeenCalledExactlyOnceWith([effect])
    expect(asArray).toHaveBeenCalledExactlyOnceWith([effect])
  })

  it('does not double-deliver for a duplicated endpoint within one subscription', () => {
    const listener = vi.fn()
    service.onDataChanged(['/agent-sessions', '/agent-sessions'], listener)

    const effect: DataApiDataChangeEffect = { endpoint: '/agent-sessions', kind: 'projection' }
    emit([effect])

    expect(listener).toHaveBeenCalledExactlyOnceWith([effect])
  })

  it('keeps registrations of the same listener function independent', () => {
    const listener = vi.fn()
    const unsubscribeFirst = service.onDataChanged('/agent-sessions', listener)
    service.onDataChanged('/agent-sessions', listener)

    unsubscribeFirst()
    const effect: DataApiDataChangeEffect = { endpoint: '/agent-sessions', kind: 'projection' }
    emit([effect])

    // The second registration must survive the first registration's unsubscribe.
    expect(listener).toHaveBeenCalledExactlyOnceWith([effect])
  })

  it('is not affected by the caller mutating its endpoints array after subscribing', () => {
    const listener = vi.fn()
    const endpoints: GetMethodApiPaths[] = ['/agent-sessions']
    const unsubscribe = service.onDataChanged(endpoints, listener)
    endpoints.length = 0

    unsubscribe()
    emit([{ endpoint: '/agent-sessions', kind: 'projection' }])

    expect(listener).not.toHaveBeenCalled()
  })

  it('stops delivering after unsubscribe without affecting other subscribers', () => {
    const unsubscribed = vi.fn()
    const remaining = vi.fn()
    const unsubscribe = service.onDataChanged('/agent-sessions', unsubscribed)
    service.onDataChanged('/agent-sessions', remaining)

    unsubscribe()
    const effect: DataApiDataChangeEffect = { endpoint: '/agent-sessions', kind: 'projection' }
    emit([effect])

    expect(unsubscribed).not.toHaveBeenCalled()
    expect(remaining).toHaveBeenCalledExactlyOnceWith([effect])
  })

  it('isolates a throwing listener so other listeners still run', () => {
    const bad = vi.fn(() => {
      throw new Error('bad consumer')
    })
    const good = vi.fn()
    service.onDataChanged('/agent-sessions', bad)
    service.onDataChanged('/agent-sessions', good)

    const effect: DataApiDataChangeEffect = { endpoint: '/agent-sessions', kind: 'projection' }
    expect(() => emit([effect])).not.toThrow()

    expect(good).toHaveBeenCalledExactlyOnceWith([effect])
  })
})
