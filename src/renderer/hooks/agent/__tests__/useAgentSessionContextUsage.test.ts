import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import { AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY } from '@shared/ai/agentSessionContextUsage'
import type { Model } from '@shared/data/types/model'

import { useAgentSessionContextUsage } from '../useAgentSessionContextUsage'

vi.unmock('@data/CacheService')
vi.unmock('@data/hooks/useCache')
vi.unmock('@data/hooks/useDataApi')

const SESSION_ID = 'session-context-usage-test'
const KEY = AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(SESSION_ID)

const model = (id: string, contextWindow: number): Model => ({ id, contextWindow }) as Model

beforeEach(() => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { cache: { broadcastSync: vi.fn(), onSync: vi.fn(), getAllShared: vi.fn(async () => ({})) } }
  })
  cacheService.deleteShared(KEY)
  MockDataApiUtils.resetMocks()
  MockDataApiUtils.setCustomResponse(`/agent-sessions/${SESSION_ID}/context-usage`, 'GET', null)
  cacheService.setShared(KEY, {
    modelId: 'openai::small-model',
    sessionId: SESSION_ID,
    result: {
      status: 'confirmed',
      value: {
        model: 'small-model',
        revision: 'r1',
        contextWindow: 250_000,
        used: { tokens: 200_000, precision: 'reported' },
        basis: 'current-context'
      }
    }
  })
})

afterEach(() => {
  cacheService.deleteShared(KEY)
  MockDataApiUtils.resetMocks()
  vi.restoreAllMocks()
})

describe('useAgentSessionContextUsage', () => {
  it('does not display a reading stamped for another session', () => {
    cacheService.setShared(KEY, {
      modelId: 'openai::small-model',
      sessionId: 'another-session',
      result: {
        status: 'confirmed',
        value: {
          model: 'small-model',
          revision: 'r1',
          contextWindow: 250_000,
          used: { tokens: 200_000, precision: 'reported' },
          basis: 'current-context'
        }
      }
    })

    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(
      () => useAgentSessionContextUsage(SESSION_ID, model('openai::small-model', 500_000)),
      {
        wrapper: Wrapper
      }
    )

    expect(result.current.usage).toBeNull()
    expect(result.current.percentage).toBeNull()
  })

  it('drops a reading published by a different model', () => {
    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(
      () => useAgentSessionContextUsage(SESSION_ID, model('openai::big-model', 1_000_000)),
      {
        wrapper: Wrapper
      }
    )

    // Keeping it would render 200,000 / 1,000,000 (20%) for a session that was at 80%.
    expect(result.current.usage).toBeNull()
    expect(result.current.percentage).toBeNull()
  })

  it('uses the harness window even when the catalog disagrees', () => {
    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(
      () => useAgentSessionContextUsage(SESSION_ID, model('openai::small-model', 1_000_000)),
      { wrapper: Wrapper }
    )
    expect(result.current.maxTokens).toBe(250_000)
    expect(result.current.percentage).toBe(80)
  })

  it('preserves unknown occupancy instead of showing zero', () => {
    cacheService.setShared(KEY, {
      modelId: 'openai::small-model',
      sessionId: SESSION_ID,
      result: {
        status: 'confirmed',
        value: { model: 'small-model', revision: 'after-compact', contextWindow: 250_000, basis: 'current-context' }
      }
    })
    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(
      () => useAgentSessionContextUsage(SESSION_ID, model('openai::small-model', 250_000)),
      {
        wrapper: Wrapper
      }
    )
    expect(result.current.percentage).toBeNull()
    expect(result.current.maxTokens).toBe(250_000)
  })

  it('hides an unavailable native reading', () => {
    cacheService.setShared(KEY, {
      modelId: 'openai::small-model',
      sessionId: SESSION_ID,
      result: {
        status: 'unsupported',
        error: { operation: 'contextUsage', code: 'child', message: 'Unsupported child access' }
      }
    })
    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(() => useAgentSessionContextUsage(SESSION_ID), { wrapper: Wrapper })
    expect(result.current.usage).toBeNull()
    expect(result.current.percentage).toBeNull()
    expect(result.current.status).toBe('unsupported')
  })

  it('restores persisted context usage when live cache is empty and prefers live updates', async () => {
    cacheService.deleteShared(KEY)
    MockDataApiUtils.setCustomResponse(`/agent-sessions/${SESSION_ID}/context-usage`, 'GET', {
      modelId: 'openai::small-model',
      sessionId: SESSION_ID,
      result: {
        status: 'confirmed',
        value: {
          model: 'small-model',
          revision: 'saved-1',
          contextWindow: 200_000,
          used: { tokens: 72_000, precision: 'reported' },
          basis: 'current-context'
        }
      }
    })

    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(
      () => useAgentSessionContextUsage(SESSION_ID, model('openai::small-model', 200_000)),
      { wrapper: Wrapper }
    )

    await waitFor(() => expect(result.current.percentage).toBe(36))
    expect(result.current.maxTokens).toBe(200_000)

    // DataApi change refreshes persisted value.
    MockDataApiUtils.setCustomResponse(`/agent-sessions/${SESSION_ID}/context-usage`, 'GET', {
      modelId: 'openai::small-model',
      sessionId: SESSION_ID,
      result: {
        status: 'confirmed',
        value: {
          model: 'small-model',
          revision: 'saved-2',
          contextWindow: 200_000,
          used: { tokens: 100_000, precision: 'reported' },
          basis: 'current-context'
        }
      }
    })
    act(() =>
      MockDataApiUtils.emitDataChange([
        { endpoint: '/agent-sessions/:sessionId/context-usage', routeParams: { sessionId: SESSION_ID } }
      ])
    )
    await waitFor(() => expect(result.current.percentage).toBe(50))

    // Live cache overrides persisted value immediately.
    act(() =>
      cacheService.setShared(KEY, {
        modelId: 'openai::small-model',
        sessionId: SESSION_ID,
        result: {
          status: 'confirmed',
          value: {
            model: 'small-model',
            revision: 'live-1',
            contextWindow: 200_000,
            used: { tokens: 150_000, precision: 'reported' },
            basis: 'current-context'
          }
        }
      })
    )
    expect(result.current.percentage).toBe(75)
  })

  it('restores and revalidates child archive context usage via the owner-scoped child route', async () => {
    const ownerSessionId = 'owner-session-1'
    const childSessionId = 'child-archive-session-1'
    const toolCallId = 'tool-call-child-1'
    cacheService.deleteShared(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(childSessionId))
    MockDataApiUtils.setCustomResponse(
      `/agent-sessions/${ownerSessionId}/children/${toolCallId}/context-usage`,
      'GET',
      {
        sessionId: childSessionId,
        result: {
          status: 'confirmed',
          value: {
            model: 'claude-sonnet',
            revision: 'child-saved-1',
            contextWindow: 200_000,
            used: { tokens: 50_000, precision: 'reported' },
            basis: 'current-context'
          }
        }
      }
    )

    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(
      () => useAgentSessionContextUsage(childSessionId, undefined, { ownerSessionId, toolCallId }),
      { wrapper: Wrapper }
    )

    await waitFor(() => expect(result.current.percentage).toBe(25))
    expect(result.current.maxTokens).toBe(200_000)

    MockDataApiUtils.setCustomResponse(
      `/agent-sessions/${ownerSessionId}/children/${toolCallId}/context-usage`,
      'GET',
      {
        sessionId: childSessionId,
        result: {
          status: 'confirmed',
          value: {
            model: 'claude-sonnet',
            revision: 'child-saved-2',
            contextWindow: 200_000,
            used: { tokens: 120_000, precision: 'reported' },
            basis: 'current-context'
          }
        }
      }
    )
    act(() =>
      MockDataApiUtils.emitDataChange([
        {
          endpoint: '/agent-sessions/:sessionId/children/:toolCallId/context-usage',
          routeParams: { sessionId: ownerSessionId, toolCallId }
        }
      ])
    )
    await waitFor(() => expect(result.current.percentage).toBe(60))
  })
})
