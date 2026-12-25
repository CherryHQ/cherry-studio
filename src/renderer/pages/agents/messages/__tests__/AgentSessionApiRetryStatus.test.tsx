import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { AgentSessionApiRetryState } from '@shared/ai/agentSessionApiRetry'

const mockRetryState = vi.hoisted<{ current: AgentSessionApiRetryState }>(() => ({
  current: { status: 'idle' }
}))

vi.mock('@renderer/hooks/agent/useAgentSessionApiRetry', () => ({
  useAgentSessionApiRetry: () => mockRetryState.current
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => {
      if (key === 'agent.session.api_retry.retrying_in') {
        return `Retrying ${values?.attempt}/${values?.max} in ${values?.seconds}s`
      }
      if (key === 'agent.session.api_retry.retrying') {
        return `Retrying ${values?.attempt}/${values?.max}`
      }
      if (key === 'agent.session.api_retry.reason') {
        return `Request failed (${values?.error}, HTTP ${values?.status})`
      }
      return key
    }
  })
}))

import AgentSessionApiRetryStatus from '../AgentSessionApiRetryStatus'

describe('AgentSessionApiRetryStatus', () => {
  it('renders shimmer status and a visible retry reason line while retrying', () => {
    mockRetryState.current = {
      status: 'retrying',
      attempt: 2,
      maxRetries: 5,
      retryDelayMs: 4000,
      errorStatus: 429,
      errorCategory: 'rate_limit',
      startedAt: new Date(Date.now() - 500).toISOString()
    }

    render(<AgentSessionApiRetryStatus sessionId="session-1" fallback={<div>Fallback</div>} />)

    const container = screen.getByTestId('agent-session-api-retry')
    expect(container.querySelector('.animation-shimmer')).not.toBeNull()
    expect(screen.getByTestId('agent-session-api-retry-reason')).toHaveTextContent(
      'Request failed (rate_limit, HTTP 429)'
    )
    expect(screen.queryByText('Fallback')).toBeNull()
  })

  it('yields to the fallback when idle', () => {
    mockRetryState.current = { status: 'idle' }

    render(<AgentSessionApiRetryStatus sessionId="session-1" fallback={<div>Fallback</div>} />)

    expect(screen.getByText('Fallback')).toBeVisible()
    expect(screen.queryByTestId('agent-session-api-retry')).toBeNull()
  })
})
