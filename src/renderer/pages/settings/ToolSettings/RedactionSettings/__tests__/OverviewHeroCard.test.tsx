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
  degradedRequestCount: 1,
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
      checkedRequestCount: 250,
      redactedRequestCount: 185,
      redactedCount: 1500,
      ruleOnlyCount: 5
    },
    {
      sourceType: 'agent',
      sourceName: 'Review agent',
      checkedRequestCount: 10,
      redactedRequestCount: 10,
      redactedCount: 98,
      ruleOnlyCount: 0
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
  flowEdges: [
    { sourceName: 'Codex', providerId: 'openai', providerName: 'OpenAI', redactedCount: 1200, requestCount: 200 },
    { sourceName: 'Codex', providerId: 'anthropic', providerName: 'Anthropic', redactedCount: 300, requestCount: 50 },
    { sourceName: 'Review agent', providerId: 'openai', providerName: 'OpenAI', redactedCount: 98, requestCount: 10 },
    { sourceName: 'Cherry Chat', providerId: 'openai', providerName: 'OpenAI', redactedCount: 0, requestCount: 20 }
  ]
}

describe('OverviewHeroCard', () => {
  it('shows inspection and restoration totals, per-source results and the selected reporting period', async () => {
    const user = userEvent.setup()
    const onDaysChange = vi.fn()

    render(<OverviewHeroCard overview={sampleOverview} days={30} onDaysChange={onDaysChange} enabled />)

    expect(screen.getByText('1,598')).toBeInTheDocument()
    expect(screen.getByText('OpenAI')).toBeInTheDocument()
    expect(screen.getByText('1,298')).toBeInTheDocument()
    expect(screen.getByText('132')).toBeInTheDocument()
    expect(screen.getByText('8')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'settings.redaction.hero.sparkline_label' })).toBeInTheDocument()
    expect(screen.getByText('12-20')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'settings.redaction.reliability.retention.days_30' })).toBeChecked()
    expect(screen.getByText('Codex')).toBeInTheDocument()
    expect(screen.getByText('Cherry Chat')).toBeInTheDocument()
    expect(screen.getByText(/source_summary_redacted.*"checked":250.*"redacted":185.*"ruleOnly":5/)).toBeInTheDocument()
    expect(screen.getByText(/source_summary_redacted.*"checked":20.*"redacted":0.*"ruleOnly":0/)).toBeInTheDocument()
    expect(screen.queryByText(/source_summary_clean/)).not.toBeInTheDocument()
    expect(screen.getByText(/settings.redaction.hero.today.*UTC/)).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: 'settings.redaction.reliability.retention.days_7' }))
    expect(onDaysChange).toHaveBeenCalledWith(7)
  })
})
