import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { RedactionOverviewStats } from '@shared/data/types/redaction'

import { OverviewHeroCard } from '../OverviewHeroCard'

vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))

const sampleOverview: RedactionOverviewStats = {
  days: 30,
  redactedCount: 1598,
  distinctValueCount: 132,
  checkedRequestCount: 280,
  redactedRequestCount: 195,
  degradedRequestCount: 0,
  restoredCount: 1590,
  unrestoredCount: 8,
  secretHits: 1200,
  ruleHits: 398,
  localModelHits: 0,
  timeline: [
    { date: '2026-12-20', redactedCount: 0, checkedRequestCount: 2 },
    { date: '2026-12-21', redactedCount: 500, checkedRequestCount: 10 },
    { date: '2026-12-22', redactedCount: 1098, checkedRequestCount: 15 }
  ],
  sources: [
    {
      sourceType: 'gateway',
      sourceName: 'Codex',
      checkedRequestCount: 260,
      redactedRequestCount: 195,
      redactedCount: 1598,
      ruleOnlyCount: 5
    },
    {
      sourceType: 'chat',
      sourceName: 'Cherry Chat',
      checkedRequestCount: 20,
      redactedRequestCount: 0,
      redactedCount: 0,
      ruleOnlyCount: 0
    }
  ],
  flowEdges: []
}

describe('OverviewHeroCard', () => {
  it('renders KPIs, sparkline bars, source breakdowns, and handles 7/30 day toggle and config link', async () => {
    const user = userEvent.setup()
    const onDaysChange = vi.fn()
    const onToggleEnabled = vi.fn()
    const onOpenConfig = vi.fn()

    render(
      <OverviewHeroCard
        overview={sampleOverview}
        days={30}
        onDaysChange={onDaysChange}
        enabled={true}
        onToggleEnabled={onToggleEnabled}
        onOpenConfig={onOpenConfig}
      />
    )

    expect(screen.getByText('1,598')).toBeInTheDocument()
    expect(screen.getByText('132')).toBeInTheDocument()
    expect(screen.getByText('8')).toBeInTheDocument()
    expect(screen.getAllByTestId('redaction-sparkline-bar')).toHaveLength(3)
    expect(screen.getByText('Codex')).toBeInTheDocument()
    expect(screen.getByText('Cherry Chat')).toBeInTheDocument()
    expect(screen.getByText(/source_summary_redacted/)).toBeInTheDocument()
    expect(screen.getByText(/source_summary_clean/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'settings.redaction.hero.open_config' }))
    expect(onOpenConfig).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'settings.redaction.hero.pause_action' }))
    expect(onToggleEnabled).toHaveBeenCalledWith(false)

    await user.click(screen.getByRole('radio', { name: 'settings.redaction.reliability.retention.days_7' }))
    expect(onDaysChange).toHaveBeenCalledWith(7)
  })
})
