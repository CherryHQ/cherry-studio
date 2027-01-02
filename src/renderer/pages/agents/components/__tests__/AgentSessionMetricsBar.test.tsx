import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import zhCn from '@renderer/i18n/locales/zh-cn.json'
import type { AgentSessionStats } from '@shared/ai/agentSessionStats'
import type { CherryUIMessage } from '@shared/data/types/message'

import type * as SessionMetrics from '../../sessionMetrics'
import { AgentSessionMetricsBar } from '../AgentSessionMetricsBar'

const sessionStats = vi.hoisted(() => ({ current: null as AgentSessionStats | null }))
vi.mock('@renderer/hooks/agent/useAgentSessionStats', () => ({
  useAgentSessionStats: () => sessionStats.current
}))

const buildMetrics = vi.hoisted(() => vi.fn())
vi.mock('../../sessionMetrics', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionMetrics>()
  return {
    ...actual,
    buildAgentSessionMetrics: (...args: Parameters<typeof actual.buildAgentSessionMetrics>) => {
      buildMetrics()
      return actual.buildAgentSessionMetrics(...args)
    }
  }
})

const messages = [
  {
    id: 'a1',
    role: 'assistant',
    parts: [],
    metadata: { status: 'success', stats: { inputTokens: 1000, outputTokens: 100 } }
  }
] as unknown as CherryUIMessage[]

describe('AgentSessionMetricsBar', () => {
  beforeEach(() => {
    sessionStats.current = null
    buildMetrics.mockClear()
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setPreferenceValue('agent.session.show_metrics_bar', true)
  })

  it('shows exact counts when the whole session is loaded', () => {
    render(<AgentSessionMetricsBar messages={messages} partsByMessageId={{}} />)

    const text = screen.getByTestId('agent-session-metrics-bar').textContent ?? ''
    expect(text).not.toContain('≥')
  })

  it('marks counts and token sums as lower bounds while older history is unloaded', () => {
    render(<AgentSessionMetricsBar messages={messages} partsByMessageId={{}} partial />)

    const text = screen.getByTestId('agent-session-metrics-bar').textContent ?? ''
    expect(text).toContain('≥1')
    expect(text).toMatch(/≥1(000|K|,000)/)
  })

  it('never rounds a partial token bound above the loaded total and labels timing and rates as approximate', () => {
    const loaded = [
      {
        id: 'a2',
        role: 'assistant',
        parts: [],
        metadata: {
          status: 'success',
          stats: {
            inputTokens: 25_960,
            outputTokens: 500,
            timeFirstTokenMs: 500,
            timeCompletionMs: 5000,
            inputTokenDetails: { cacheReadTokens: 20_000 }
          }
        }
      }
    ] as unknown as CherryUIMessage[]

    render(<AgentSessionMetricsBar messages={loaded} partsByMessageId={{}} partial />)

    const text = screen.getByTestId('agent-session-metrics-bar').textContent ?? ''
    expect(text).toMatch(/≥25[,.\s]?960/)
    expect(text).not.toContain('26K')
    expect(text).toContain('~0.5s')
    expect(text).toMatch(/~\d+%/)
  })

  it('explains that partial figures cover loaded history only, in a tooltip and the expanded panel', async () => {
    const note = zhCn['agent.session.metrics.partial']
    render(<AgentSessionMetricsBar messages={messages} partsByMessageId={{}} partial />)

    const toggle = screen.getByRole('button')
    expect(toggle).toHaveAttribute('title', `${zhCn['agent.session.metrics.scope']} ${note}`)
    await userEvent.click(toggle)
    expect(screen.getByText(note)).toBeInTheDocument()
  })

  it('repeats the full summary in the expanded panel so a clipped summary stays readable', async () => {
    render(<AgentSessionMetricsBar messages={messages} partsByMessageId={{}} />)

    expect(screen.queryByTestId('agent-session-metrics-full-summary')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button'))
    const full = screen.getByTestId('agent-session-metrics-full-summary')
    expect(full.textContent).toBe(screen.getByRole('button').textContent)
  })

  it('states in a tooltip and the expanded panel that figures cover the active branch only', async () => {
    render(<AgentSessionMetricsBar messages={messages} partsByMessageId={{}} />)

    await userEvent.click(screen.getByRole('button'))
    expect(screen.getByText(zhCn['agent.session.metrics.scope'])).toBeInTheDocument()
  })

  it('exposes the figures in the accessible name while collapsed', () => {
    render(<AgentSessionMetricsBar messages={messages} partsByMessageId={{}} />)

    const button = screen.getByRole('button')
    expect(button.getAttribute('aria-label')).toContain(button.textContent ?? '')
  })

  it('marks token sums as lower bounds when a completed turn has no recorded usage', () => {
    const forked = [
      { id: 'c', role: 'assistant', parts: [], metadata: { status: 'success' } },
      ...messages
    ] as unknown as CherryUIMessage[]
    render(<AgentSessionMetricsBar messages={forked} partsByMessageId={{}} />)

    expect(screen.getByRole('button').textContent).toContain('≥1,000')
    expect(screen.getByRole('button')).toHaveAttribute(
      'title',
      expect.stringContaining(zhCn['agent.session.metrics.usage_incomplete'])
    )
  })

  it('shows no cache hit rate and approximate timings when copied fork turns have no stats', () => {
    const forked = [
      { id: 'c', role: 'assistant', parts: [], metadata: { status: 'success' } },
      {
        id: 'n',
        role: 'assistant',
        parts: [],
        metadata: {
          status: 'success',
          stats: {
            inputTokens: 1000,
            outputTokens: 100,
            timeFirstTokenMs: 500,
            inputTokenDetails: { cacheReadTokens: 900 }
          }
        }
      }
    ] as unknown as CherryUIMessage[]
    render(<AgentSessionMetricsBar messages={forked} partsByMessageId={{}} />)

    const text = screen.getByRole('button').textContent ?? ''
    expect(text).not.toContain('90%')
    expect(text).toContain('~0.5s')
  })

  it('shows no partial-history note when the whole session is loaded', () => {
    render(<AgentSessionMetricsBar messages={messages} partsByMessageId={{}} />)

    expect(screen.getByRole('button')).toHaveAttribute('title', zhCn['agent.session.metrics.scope'])
  })

  it('does not aggregate the transcript while the bar is hidden', () => {
    MockUsePreferenceUtils.setPreferenceValue('agent.session.show_metrics_bar', false)
    const { rerender } = render(<AgentSessionMetricsBar messages={messages} partsByMessageId={{}} />)
    expect(screen.queryByTestId('agent-session-metrics-bar')).not.toBeInTheDocument()
    rerender(<AgentSessionMetricsBar messages={[...messages]} partsByMessageId={{}} />)
    expect(buildMetrics).not.toHaveBeenCalled()
  })

  it('takes every figure from the main-process session projection', () => {
    sessionStats.current = {
      invocationCount: 3,
      inputMeasurementCount: 3,
      outputMeasurementCount: 3,
      turnCount: 3,
      toolStepCount: 5,
      totalInputTokens: 900,
      totalOutputTokens: 400,
      usageMessageCount: 3,
      cacheCoveredMessageCount: 3,
      cacheReadMeasurementCount: 3,
      cacheWriteMeasurementCount: 3,
      cacheCoverageComplete: true,
      cacheHitRate: 0.5,
      cacheReadTokens: 600,
      cacheWriteTokens: 200,
      noCacheTokens: 200,
      tokensPerSecond: 25,
      measuredOutputTokens: 500,
      generationDurationMs: 20000,
      avgTimeFirstTokenMs: 1500,
      latestTimeFirstTokenMs: 1200,
      ttftInvocationCount: 3
    }
    render(<AgentSessionMetricsBar sessionId="session-1" messages={messages} partsByMessageId={{}} />)

    const text = screen.getByTestId('agent-session-metrics-bar').textContent ?? ''
    // Turns and steps come from the projection, not from the single loaded message.
    expect(text).toContain('3')
    expect(text).toContain('5')
    expect(text).toContain('900')
    expect(text).toContain('50%')
    expect(text).toContain('1.5s')
    expect(text).toContain('25')
    expect(text).not.toContain('≥')
  })

  it('leaves the cache rate out when the projection reports incomplete cache coverage', () => {
    sessionStats.current = {
      invocationCount: 2,
      inputMeasurementCount: 2,
      outputMeasurementCount: 2,
      turnCount: 1,
      toolStepCount: 0,
      totalInputTokens: 850,
      totalOutputTokens: 400,
      usageMessageCount: 1,
      cacheCoveredMessageCount: 0,
      cacheReadMeasurementCount: 2,
      cacheWriteMeasurementCount: 0,
      cacheCoverageComplete: false,
      cacheHitRate: 0.9,
      cacheReadTokens: 900,
      cacheWriteTokens: 0,
      noCacheTokens: 100,
      tokensPerSecond: 25,
      measuredOutputTokens: 500,
      generationDurationMs: 20000,
      avgTimeFirstTokenMs: 1500,
      latestTimeFirstTokenMs: 1200,
      ttftInvocationCount: 2
    }
    render(<AgentSessionMetricsBar sessionId="session-1" messages={messages} partsByMessageId={{}} />)

    const text = screen.getByTestId('agent-session-metrics-bar').textContent ?? ''
    expect(text).toContain('850')
    expect(text).not.toContain('90%')
  })
})
