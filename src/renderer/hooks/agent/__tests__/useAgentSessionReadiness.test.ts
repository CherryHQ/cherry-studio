import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'

import {
  AGENT_SESSION_READINESS_CACHE_KEY,
  isAgentSessionReadinessBlockingScope,
  isPendingApprovalReadiness
} from '@shared/ai/agentSessionReadiness'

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

  it('recognizes only pending_approval readiness as awaiting approval', () => {
    expect(isPendingApprovalReadiness({ busy: true, reason: 'pending_approval' })).toBe(true)
    expect(isPendingApprovalReadiness({ busy: true, reason: 'foreground_busy' })).toBe(false)
    expect(isPendingApprovalReadiness({ busy: false })).toBe(false)
    expect(isPendingApprovalReadiness(undefined)).toBe(false)
    expect(isPendingApprovalReadiness({ busy: true, reason: 'unknown' })).toBe(false)
  })
})

describe('isAgentSessionReadinessBlockingScope', () => {
  it('never blocks when snapshot is idle', () => {
    expect(isAgentSessionReadinessBlockingScope({ busy: false }, 'foreground')).toBe(false)
    expect(isAgentSessionReadinessBlockingScope({ busy: false }, 'runtime')).toBe(false)
    expect(isAgentSessionReadinessBlockingScope({ busy: false }, 'idle')).toBe(false)
  })

  it('narrows foreground and runtime scopes accurately from idle snapshots', () => {
    expect(isAgentSessionReadinessBlockingScope({ busy: true, reason: 'foreground_busy' }, 'foreground')).toBe(true)
    expect(isAgentSessionReadinessBlockingScope({ busy: true, reason: 'closing' }, 'foreground')).toBe(true)
    expect(isAgentSessionReadinessBlockingScope({ busy: true, reason: 'background_work' }, 'foreground')).toBe(false)
    expect(isAgentSessionReadinessBlockingScope({ busy: true, reason: 'background_work' }, 'runtime')).toBe(true)
    expect(isAgentSessionReadinessBlockingScope({ busy: true, reason: 'background_work' }, 'idle')).toBe(true)
    expect(isAgentSessionReadinessBlockingScope({ busy: true, reason: 'queued_followups' }, 'foreground')).toBe(false)
    expect(isAgentSessionReadinessBlockingScope({ busy: true, reason: 'queued_followups' }, 'runtime')).toBe(false)
    expect(isAgentSessionReadinessBlockingScope({ busy: true, reason: 'queued_followups' }, 'idle')).toBe(true)
    expect(isAgentSessionReadinessBlockingScope({ busy: true, reason: 'pending_approval' }, 'foreground')).toBe(false)
    expect(isAgentSessionReadinessBlockingScope({ busy: true, reason: 'pending_approval' }, 'runtime')).toBe(false)
    expect(isAgentSessionReadinessBlockingScope({ busy: true, reason: 'pending_approval' }, 'idle')).toBe(true)
  })
})
