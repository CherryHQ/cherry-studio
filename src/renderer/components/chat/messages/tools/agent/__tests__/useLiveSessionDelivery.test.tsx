import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { DataApiDataChangeEffect } from '@shared/data/api/types'

const transport = vi.hoisted(() => ({
  data: undefined as unknown,
  refetch: vi.fn(),
  listener: null as ((effects: DataApiDataChangeEffect[]) => void) | null
}))

vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useQuery: () => ({ data: transport.data, error: undefined, refetch: transport.refetch }),
  useDataChange: (_endpoint: unknown, listener: (effects: DataApiDataChangeEffect[]) => void) => {
    transport.listener = listener
  }
}))

import { useLiveSessionDelivery } from '../useLiveSessionDelivery'

function snapshot(delivery: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'request-1',
    originSessionId: 'origin',
    sessionId: 'target',
    terminal: delivery.status === 'consumed' || delivery.status === 'failed',
    delivery: {
      version: 1,
      sender: { agentId: 'a', sessionId: 'origin' },
      receiver: { agentId: 'b', sessionId: 'target' },
      replyPolicy: 'none' as const,
      sourceMessageId: null,
      outcome: null,
      error: null,
      statusAt: new Date().toISOString(),
      inReplyTo: null,
      turnRef: null,
      ...delivery
    },
    ...overrides
  }
}

function effect(sessionId: string, entityIds?: string[]): DataApiDataChangeEffect {
  return {
    endpoint: '/agent-sessions/:sessionId/messages',
    kind: 'projection',
    routeParams: { sessionId },
    entityIds
  }
}

function notify(effects: DataApiDataChangeEffect[]) {
  act(() => transport.listener?.(effects))
}

describe('useLiveSessionDelivery data-change filtering', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    transport.listener = null
    transport.data = snapshot({ status: 'delivering' })
  })

  it('refetches when an effect names this delivery in the target session', () => {
    renderHook(() => useLiveSessionDelivery('origin', 'request-1'))
    notify([effect('target', ['request-1'])])
    expect(transport.refetch).toHaveBeenCalledTimes(1)
  })

  it('ignores effects naming a different message in the same sessions', () => {
    renderHook(() => useLiveSessionDelivery('origin', 'request-1'))
    notify([effect('target', ['someone-else']), effect('origin', ['another'])])
    expect(transport.refetch).not.toHaveBeenCalled()
  })

  it('refetches for the resolved follow-up request id after a retry', () => {
    transport.data = snapshot(
      { status: 'failed', error: { code: 'TARGET_UNAVAILABLE', message: 'x' } },
      {
        requestId: 'request-2'
      }
    )
    renderHook(() => useLiveSessionDelivery('origin', 'request-1'))
    notify([effect('target', ['request-2'])])
    expect(transport.refetch).toHaveBeenCalledTimes(1)
  })

  it('does not refetch a consumed receipt on matching effects', () => {
    transport.data = snapshot({ status: 'consumed', outcome: 'success' })
    renderHook(() => useLiveSessionDelivery('origin', 'request-1'))
    notify([effect('target', ['request-1'])])
    expect(transport.refetch).not.toHaveBeenCalled()
  })

  it('does not refetch a deleted row', () => {
    transport.data = null
    const { result } = renderHook(() => useLiveSessionDelivery('origin', 'request-1'))
    expect(result.current.live).toBeNull()
    notify([effect('target', ['request-1'])])
    expect(transport.refetch).not.toHaveBeenCalled()
  })
})
