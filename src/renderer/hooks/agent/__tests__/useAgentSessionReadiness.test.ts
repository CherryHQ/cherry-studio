import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'

import { AGENT_SESSION_READINESS_CACHE_KEY } from '@shared/ai/agentSessionReadiness'

import { useAgentSessionReadiness } from '../useAgentSessionReadiness'

describe('useAgentSessionReadiness', () => {
  beforeEach(() => {
    MockUseCacheUtils.resetMocks()
  })

  it('returns idle when sessionId is missing or uncached', () => {
    const missing = renderHook(() => useAgentSessionReadiness(undefined))
    expect(missing.result.current).toEqual({ busy: false })

    const uncached = renderHook(() => useAgentSessionReadiness('session-1'))
    expect(uncached.result.current).toEqual({ busy: false })
  })

  it('returns the published main-owned readiness snapshot', () => {
    MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_READINESS_CACHE_KEY('session-1'), {
      busy: true,
      reason: 'pending_approval'
    })

    const { result } = renderHook(() => useAgentSessionReadiness('session-1'))
    expect(result.current).toEqual({ busy: true, reason: 'pending_approval' })
  })

  it('falls back to idle for malformed cache entries', () => {
    MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_READINESS_CACHE_KEY('session-1'), {
      busy: true,
      reason: 'not_a_real_reason'
    } as never)

    const { result } = renderHook(() => useAgentSessionReadiness('session-1'))
    expect(result.current).toEqual({ busy: false })
  })
})
