import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { AgentPlanBlock } from '../AgentPlanBlock'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

describe('Agent execution plans', () => {
  it('hides entries-only plans inline because checklist plans render in the capsule and right pane', () => {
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
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
    expect(screen.queryByText('Inspect files')).not.toBeInTheDocument()

    rerender(<AgentPlanBlock data={{ entries: [] }} />)
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })

  it('renders only markdown plans with optional file path and hides removed plans', () => {
    const { rerender } = render(
      <AgentPlanBlock
        data={{
          entries: [{ content: 'Hidden checklist row', priority: 'high', status: 'in_progress' }],
          markdown: {
            content: '1. Audit schema\n2. Ship feature',
            path: '/workspace/plan.md'
          }
        }}
      />
    )
    expect(screen.getByRole('region', { name: 'local_agents.plan' })).toBeInTheDocument()
    expect(screen.getByText(/Audit schema/)).toBeInTheDocument()
    expect(screen.queryByText('Hidden checklist row')).not.toBeInTheDocument()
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
