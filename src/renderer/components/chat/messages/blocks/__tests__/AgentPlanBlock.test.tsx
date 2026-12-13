import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { AgentPlanBlock } from '../AgentPlanBlock'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

describe('Agent execution plans', () => {
  it('replaces the full plan, including removed steps and completed states', () => {
    const { rerender } = render(
      <AgentPlanBlock
        data={{
          entries: [
            { content: 'Inspect files', priority: 'high', status: 'in_progress' },
            { content: 'Old step', priority: 'low', status: 'pending' }
          ]
        }}
      />
    )
    expect(screen.getByText('Inspect files')).toBeInTheDocument()
    rerender(
      <AgentPlanBlock data={{ entries: [{ content: 'Inspect files', priority: 'high', status: 'completed' }] }} />
    )
    expect(screen.queryByText('Old step')).not.toBeInTheDocument()
    expect(screen.getByText('message.tools.completed')).toBeInTheDocument()
    rerender(<AgentPlanBlock data={{ entries: [] }} />)
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })

  it('renders markdown-only plans with optional file path and hides removed plans', () => {
    const { rerender } = render(
      <AgentPlanBlock
        data={{
          markdown: {
            content: '1. Audit schema\n2. Ship feature',
            path: '/workspace/plan.md'
          }
        }}
      />
    )
    expect(screen.getByRole('region', { name: 'local_agents.plan' })).toBeInTheDocument()
    expect(screen.getByText(/Audit schema/)).toBeInTheDocument()
    expect(screen.getAllByText('/workspace/plan.md').length).toBeGreaterThan(0)

    rerender(
      <AgentPlanBlock
        data={{
          entries: [{ content: 'Stale entry', priority: 'low', status: 'pending' }],
          markdown: { content: 'Stale markdown' },
          removed: true
        }}
      />
    )
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })
})
