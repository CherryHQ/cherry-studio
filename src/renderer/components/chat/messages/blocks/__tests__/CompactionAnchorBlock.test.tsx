import { act, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type * as Ui from '@cherrystudio/ui'
import type { CompactionAnchorData } from '@shared/ai/compaction'

import CompactionAnchorBlock from '../CompactionAnchorBlock'

vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof Ui>()),
  ...(await import('@cherrystudio/ui/components/primitives/hover-card'))
}))

const translations: Record<string, string> = {
  'chat.compaction.compacting': 'Compacting context…',
  'chat.compaction.compacted': 'Compacted {{count}} tokens',
  'chat.compaction.compacted_plain': 'Context compacted'
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, number | string>) => {
      const template = translations[key] ?? key
      if (!options) return template
      return Object.entries(options).reduce(
        (result, [name, value]) => result.replace(`{{${name}}}`, String(value)),
        template
      )
    }
  })
}))

const anchor = (data: Partial<CompactionAnchorData>): CompactionAnchorData => ({
  status: 'done',
  phase: 'in-loop',
  ...data
})

describe('CompactionAnchorBlock', () => {
  it('renders the retained summary as Markdown when the completed marker receives keyboard focus', () => {
    render(
      <CompactionAnchorBlock
        data={anchor({
          phase: 'agent-session',
          summary: '## Saved plan\n\n- Continue from the **north gallery**.\n- Check `inventory.md`.'
        })}
      />
    )
    const trigger = screen.getByText('Context compacted')
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(trigger).toHaveAttribute('tabindex', '0')
    vi.useFakeTimers()
    try {
      act(() => {
        trigger.focus()
        vi.runOnlyPendingTimers()
      })
    } finally {
      vi.useRealTimers()
    }
    const preview = within(screen.getByRole('tooltip'))
    expect(preview.getByRole('heading', { name: 'Saved plan' })).toBeInTheDocument()
    const [first, second] = preview.getAllByRole('listitem')
    expect(first).toHaveTextContent('Continue from the north gallery.')
    expect(second).toHaveTextContent('Check inventory.md.')
  })

  it('shows configuration guidance for an unavailable compression model', () => {
    render(<CompactionAnchorBlock data={{ status: 'failed', phase: 'turn-start', reason: 'model-unavailable' }} />)
    expect(screen.getByRole('alert')).toHaveTextContent('chat.compaction.model_unavailable')
  })

  it.each(['turn-start', 'in-loop'] as const)('announces fail-open compaction for %s', (phase) => {
    render(<CompactionAnchorBlock data={{ status: 'failed', phase, reason: 'summary-failed' }} />)
    expect(screen.getByRole('alert')).toHaveTextContent('chat.compaction.failed_continuing')
    if (phase === 'in-loop') {
      expect(screen.queryByRole('separator')).not.toBeInTheDocument()
    } else {
      expect(screen.getByRole('separator')).toContainElement(screen.getByRole('alert'))
    }
  })

  it('shows a spinner label while compacting', () => {
    render(<CompactionAnchorBlock data={anchor({ status: 'compacting' })} />)
    expect(screen.getByText('Compacting context…')).toBeInTheDocument()
  })

  it('reports what a real fold reclaimed', () => {
    render(<CompactionAnchorBlock data={anchor({ preTokens: 5_000, postTokens: 1_000 })} />)
    expect(screen.getByText('Compacted 4000 tokens')).toBeInTheDocument()
  })

  // #17837: a fold that changed nothing used to settle as `done`, so an untouched history
  // rendered "Context compacted". `skipped` must draw nothing at all.
  it('renders nothing for a skipped (no-op) fold', () => {
    const { container } = render(<CompactionAnchorBlock data={anchor({ status: 'skipped' })} />)
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByText('Context compacted')).not.toBeInTheDocument()
    expect(screen.queryByText('Compacting context…')).not.toBeInTheDocument()
  })

  it('renders nothing for a skipped turn-start fold either', () => {
    const { container } = render(<CompactionAnchorBlock data={anchor({ status: 'skipped', phase: 'turn-start' })} />)
    expect(container).toBeEmptyDOMElement()
  })
})

it('keeps the same marker DOM when real compaction settles', () => {
  const view = render(<CompactionAnchorBlock data={{ phase: 'agent-session', status: 'compacting' }} />)
  const marker = screen.getByRole('status')
  view.rerender(<CompactionAnchorBlock data={{ phase: 'agent-session', status: 'done' }} />)
  expect(screen.getByRole('separator')).toBe(marker)
})
