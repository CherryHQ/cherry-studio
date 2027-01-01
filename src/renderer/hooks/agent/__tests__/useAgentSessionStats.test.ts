import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import type { AgentSessionStats } from '@shared/ai/agentSessionStats'

import { useAgentSessionStats } from '../useAgentSessionStats'

vi.unmock('@data/hooks/useDataApi')

const sessionId = 'stats-test'

const initialStats: AgentSessionStats = {
  invocationCount: 2,
  inputMeasurementCount: 2,
  outputMeasurementCount: 2,
  turnCount: 2,
  toolStepCount: 3,
  totalInputTokens: 2_000,
  totalOutputTokens: 322,
  usageMessageCount: 2,
  cacheCoveredMessageCount: 2,
  cacheReadMeasurementCount: 2,
  cacheWriteMeasurementCount: 2,
  cacheCoverageComplete: true,
  cacheHitRate: 0.75,
  cacheReadTokens: 1500,
  cacheWriteTokens: 100,
  noCacheTokens: 400,
  tokensPerSecond: 64.5,
  measuredOutputTokens: 322,
  generationDurationMs: 5000,
  avgTimeFirstTokenMs: 420,
  latestTimeFirstTokenMs: 380,
  ttftInvocationCount: 2
}

afterEach(() => {
  MockDataApiUtils.resetMocks()
  vi.restoreAllMocks()
})

describe('useAgentSessionStats', () => {
  it('loads session stats and refreshes on data-change notifications', async () => {
    MockDataApiUtils.setCustomResponse(`/agent-sessions/${sessionId}/stats`, 'GET', initialStats)
    const { Wrapper } = createSWRTestWrapper()
    const initialProps: { id: string | undefined } = { id: sessionId }
    const { result, rerender } = renderHook(({ id }) => useAgentSessionStats(id), {
      initialProps,
      wrapper: Wrapper
    })

    await waitFor(() => expect(result.current).toEqual(initialStats))

    const updatedStats: AgentSessionStats = {
      ...initialStats,
      invocationCount: 3,
      inputMeasurementCount: 3,
      outputMeasurementCount: 3,
      cacheHitRate: 0.85,
      tokensPerSecond: 80,
      avgTimeFirstTokenMs: 350,
      latestTimeFirstTokenMs: 210,
      ttftInvocationCount: 3
    }
    MockDataApiUtils.setCustomResponse(`/agent-sessions/${sessionId}/stats`, 'GET', updatedStats)
    act(() =>
      MockDataApiUtils.emitDataChange([{ endpoint: '/agent-sessions/:sessionId/stats', routeParams: { sessionId } }])
    )
    await waitFor(() => expect(result.current).toEqual(updatedStats))

    rerender({ id: undefined })
    expect(result.current).toBeNull()
  })
})
