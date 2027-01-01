import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import type { ComponentProps } from 'react'
import { I18nextProvider } from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ThreadContextUsage } from '@cherrystudio/agent-runtime'
import de from '@renderer/i18n/locales/de-de.json'
import en from '@renderer/i18n/locales/en-us.json'

import { AgentContextUsageSummary } from '../AgentContextUsageSummary'

vi.unmock('@cherrystudio/ui')

const i18n = createInstance()
await i18n.init({
  lng: 'en-US',
  keySeparator: false,
  resources: { 'en-US': { translation: en }, 'de-DE': { translation: de } }
})

const renderSummary = (props: ComponentProps<typeof AgentContextUsageSummary>) =>
  render(
    <I18nextProvider i18n={i18n}>
      <AgentContextUsageSummary {...props} />
    </I18nextProvider>
  )

const usage: ThreadContextUsage = {
  model: 'native-model',
  revision: 'r1',
  contextWindow: 1_000_000,
  basis: 'current-context',
  used: { tokens: 200_300, precision: 'reported' },
  reserved: { tokens: 33_000, precision: 'estimated' },
  free: { tokens: 766_700, precision: 'estimated' },
  breakdown: {
    coverage: 'complete',
    categories: [
      { id: 'messages', key: 'messages', tokens: 125_700, occupancy: 'included', precision: 'estimated' },
      { id: 'mcp', key: 'mcp-tools', tokens: 20_600, occupancy: 'included', precision: 'estimated' },
      { id: 'system', key: 'system-prompt', tokens: 54_000, occupancy: 'included', precision: 'estimated' },
      {
        id: 'deferred',
        key: 'other',
        label: 'Deferred schemas',
        tokens: 121_700,
        occupancy: 'deferred',
        precision: 'estimated'
      }
    ]
  },
  resources: [
    {
      id: 'search',
      category: 'mcp-tools',
      name: 'mcp__docs__search_docs',
      source: 'docs',
      count: { tokens: 1217, precision: 'estimated' },
      state: 'deferred'
    },
    { id: 'memory', category: 'memory-files', name: '/workspace/AGENTS.md', source: 'Project' },
    {
      id: 'reviewer',
      category: 'agents',
      name: 'reviewer',
      source: 'project',
      count: { tokens: 487, precision: 'estimated' }
    }
  ]
}

const expandSummary = () => userEvent.setup().click(screen.getByRole('button', { name: 'Context' }))

const row = (name: string) => screen.getByRole('row', { name: new RegExp(name) })

describe('AgentContextUsageSummary', () => {
  beforeEach(async () => {
    MockUseDataApiUtils.resetMocks()
    await i18n.changeLanguage('en-US')
  })

  it('separates output, buffer and free space from used tokens', async () => {
    renderSummary({
      usage: {
        ...usage,
        outputReservation: { tokens: 32000, precision: 'reported' },
        free: { tokens: 734700, precision: 'estimated' }
      },
      percentage: 20
    })
    await expandSummary()
    expect(row('Output reserved')).toHaveTextContent('32K')
    expect(row('Free space')).toHaveTextContent('734.7K')
    expect(row('Compaction buffer')).toHaveTextContent('33K')
    expect.soft(screen.queryByRole('row', { name: /^Used/ })).not.toBeInTheDocument()
    const meter = within(screen.getByRole('meter'))
    expect.soft(meter.queryByTitle('Used')).not.toBeInTheDocument()
    expect(meter.getByTitle('Messages')).toBeInTheDocument()
    expect(meter.getByTitle('Output reserved')).toBeInTheDocument()
    expect(meter.getByTitle('Compaction buffer')).toBeInTheDocument()
  })

  it('shows used tokens alongside reserved output when the last request has no breakdown', async () => {
    renderSummary({
      usage: {
        ...usage,
        basis: 'last-request',
        breakdown: undefined,
        outputReservation: { tokens: 32000, precision: 'reported' },
        free: { tokens: 734700, precision: 'estimated' }
      },
      percentage: 20
    })
    await expandSummary()
    expect(row('^Used')).toHaveTextContent('200.3K')
    expect(row('Output reserved')).toHaveTextContent('32K')
    const meter = within(screen.getByRole('meter'))
    expect(meter.getByTitle('Used')).toBeInTheDocument()
    expect(meter.getByTitle('Output reserved')).toBeInTheDocument()
  })

  it.each([true, false])('resolves MCP server IDs to display names with source metadata: %s', async (hasSource) => {
    const serverId = 'f010f487-1941-4f15-85ef-0faf31c69abc'
    MockUseDataApiUtils.mockQueryData('/mcp-servers', {
      items: [{ id: serverId, name: '团队 / GitHub', isActive: true }],
      total: 1,
      page: 1
    })
    renderSummary({
      usage: {
        ...usage,
        resources: [
          {
            id: 'search',
            category: 'mcp-tools',
            name: `mcp__${serverId}__search_issues`,
            ...(hasSource ? { source: serverId } : {}),
            count: { tokens: 87, precision: 'estimated' }
          }
        ]
      },
      percentage: 20
    })
    await expandSummary()
    await userEvent.setup().click(screen.getByRole('button', { name: 'MCP tools 1' }))
    expect(screen.getByText('团队 / GitHub · Search Issues')).toBeVisible()
    expect(screen.queryByText(new RegExp(serverId))).not.toBeInTheDocument()
    expect(screen.getByTitle('87 · Estimated')).toBeInTheDocument()
  })

  it('starts as a single summary row and reveals details through keyboard activation', async () => {
    const user = userEvent.setup()
    renderSummary({ usage, percentage: 20 })
    const trigger = screen.getByRole('button', { name: 'Context' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('20%')).toBeInTheDocument()
    expect(screen.getByRole('meter', { name: 'Context 20%' })).toHaveAttribute('aria-valuenow', '20')
    expect(screen.getByRole('meter', { name: 'Context 20%' })).toHaveAttribute('tabindex', '-1')
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    await user.tab()
    await user.keyboard('{Enter}')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('table')).toBeVisible()
    expect(screen.getByText('Used 20%')).toBeVisible()
    await user.keyboard('{Enter}')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })

  it('reads resource names only when their group is expanded', async () => {
    const readName = vi.fn(() => 'mcp__docs__search_docs')
    renderSummary({
      usage: {
        ...usage,
        resources: [
          {
            id: 'search',
            category: 'mcp-tools',
            get name() {
              return readName()
            }
          }
        ]
      },
      percentage: 20
    })

    expect(screen.getByText('20%')).toBeVisible()
    expect(readName).not.toHaveBeenCalled()
    await expandSummary()
    expect(readName).not.toHaveBeenCalled()
    await userEvent.setup().click(screen.getByRole('button', { name: 'MCP tools 1' }))
    expect(screen.getByText('docs · Search Docs')).toBeVisible()
  })

  it('uses the window denominator, retains reserves, and excludes deferred tools from occupancy', async () => {
    renderSummary({ usage, percentage: 20 })
    await expandSummary()

    expect(within(row('^Messages')).getByText('12.6%')).toBeInTheDocument()
    expect(within(row('^Compaction buffer')).getByText('3.3%')).toBeInTheDocument()
    expect(within(row('^Free space')).getByText('76.7%')).toBeInTheDocument()
    expect(within(row('^Deferred schemas')).getByText('—')).toBeInTheDocument()
    const meter = screen.getByRole('meter')
    expect(meter).toHaveAttribute('aria-valuenow', '200300')
    expect(meter).toHaveAttribute('aria-valuemax', '1000000')
    expect(within(meter).queryByTitle(/deferred/)).not.toBeInTheDocument()
  })

  it('keeps estimate provenance in the total tooltip without symbols or fabricated free space', async () => {
    renderSummary({
      usage: {
        ...usage,
        reserved: undefined,
        free: undefined,
        used: { tokens: 200_300, precision: 'estimated' },
        breakdown: { ...usage.breakdown!, coverage: 'partial' }
      },
      percentage: 20
    })
    await expandSummary()
    expect(screen.getByTitle('200,300 / 1,000,000 · Estimated · Partial breakdown')).toBeInTheDocument()
    expect(screen.queryByText(/[≈~～]/)).not.toBeInTheDocument()
    expect(screen.queryByRole('row', { name: /^Free space/ })).not.toBeInTheDocument()
    const meter = screen.getByRole('meter')
    expect(meter).toHaveAttribute('aria-valuenow', '200300')
    expect(within(meter).getByTitle('MCP tools')).toBeInTheDocument()
    expect(within(meter).getByTitle('System prompt')).toBeInTheDocument()
    expect(within(meter).queryByTitle(/Deferred/)).not.toBeInTheDocument()
  })

  it('shows that usage is unavailable after compaction without a zero-percent meter', () => {
    renderSummary({ usage: { ...usage, used: undefined }, percentage: null })
    expect(screen.getByText('No usage data')).toBeInTheDocument()
    expect(screen.queryByRole('meter')).not.toBeInTheDocument()
  })

  it('shows friendly tool names and file basenames without paths or repeated status lines', async () => {
    const user = userEvent.setup()
    renderSummary({ usage, percentage: 20 })

    await expandSummary()
    expect(screen.queryByText('docs · Search Docs')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'MCP tools 1' }))
    expect(screen.getByText('docs · Search Docs')).toBeInTheDocument()
    expect(screen.getByTitle('1,217 · Estimated · Deferred')).toBeInTheDocument()
    expect(screen.queryByText('mcp__docs__search_docs')).not.toBeInTheDocument()
    expect(screen.queryByText('Deferred', { exact: true })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Memory files 1' }))
    expect(screen.getByText('AGENTS.md')).toBeInTheDocument()
    expect(screen.queryByText('/workspace/AGENTS.md')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Custom agents 1' }))
    expect(screen.getByText('reviewer')).toBeInTheDocument()
    expect(screen.queryByText('project')).not.toBeInTheDocument()
  })

  it('formats exact token details and percentages in the current interface language', async () => {
    renderSummary({ usage, percentage: 20 })
    await expandSummary()
    expect(within(row('^Messages')).getByTitle('125,700 · Estimated')).toBeInTheDocument()
    await act(() => i18n.changeLanguage('de-DE'))
    expect(screen.getByTitle(/125\.700/)).toBeInTheDocument()
    expect(screen.getByText('12,6%')).toBeInTheDocument()
  })

  it('shortens Windows paths and decodes camel-case MCP tools without host metadata', async () => {
    const user = userEvent.setup()
    renderSummary({
      usage: {
        ...usage,
        resources: [
          { id: 'win-memory', category: 'memory-files', name: 'C:\\Users\\alice\\project\\MEMORY.md' },
          { id: 'tool', category: 'mcp-tools', name: 'mcp__github__searchIssues' }
        ]
      },
      percentage: 20
    })
    await expandSummary()
    await user.click(screen.getByRole('button', { name: 'Memory files 1' }))
    expect(screen.getByText('MEMORY.md')).toBeVisible()
    expect(screen.queryByText(/C:\\Users/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'MCP tools 1' }))
    expect(screen.getByText('github · Search Issues')).toBeVisible()
  })

  it('keeps total-only runtimes honest and suppresses details in the composer', async () => {
    const { unmount } = renderSummary({
      usage: { ...usage, breakdown: undefined, reserved: undefined, free: undefined, resources: undefined },
      percentage: 20
    })
    await expandSummary()
    expect(screen.getByText('200.3K / 1M')).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    unmount()
    renderSummary({ usage, percentage: 20, showCategories: false })
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'MCP tools 1' })).not.toBeInTheDocument()
  })

  it('distinguishes unsupported context usage from initial unknown state', () => {
    const { rerender } = renderSummary({ usage: null, percentage: null, status: null })
    expect(screen.getByText('Unknown')).toBeVisible()
    rerender(
      <I18nextProvider i18n={i18n}>
        <AgentContextUsageSummary usage={null} percentage={null} status="unsupported" />
      </I18nextProvider>
    )
    expect(screen.getByText('Not reported by this agent')).toBeVisible()
  })

  it('renders session cache hit rate, TPS, and TTFT inside expanded context details and omits them in composer mode', async () => {
    const sessionStats = {
      invocationCount: 4,
      inputMeasurementCount: 4,
      outputMeasurementCount: 4,
      turnCount: 4,
      toolStepCount: 0,
      totalInputTokens: 30_000,
      totalOutputTokens: 1_248,
      usageMessageCount: 4,
      cacheCoveredMessageCount: 4,
      cacheReadMeasurementCount: 4,
      cacheWriteMeasurementCount: 4,
      cacheCoverageComplete: true,
      cacheHitRate: 0.842,
      cacheReadTokens: 120_000,
      cacheWriteTokens: 8_000,
      noCacheTokens: 14_500,
      tokensPerSecond: 62.4,
      measuredOutputTokens: 1_248,
      generationDurationMs: 20_000,
      avgTimeFirstTokenMs: 420,
      latestTimeFirstTokenMs: 310,
      ttftInvocationCount: 4
    }

    const { unmount } = renderSummary({ usage, percentage: 20, sessionStats })
    const trigger = screen.getByRole('button', { name: 'Context' })
    expect(trigger).toHaveTextContent('Cache 84.2%')
    expect(trigger).toHaveTextContent('20%')
    await expandSummary()

    const statsBlock = screen.getByTestId('agent-session-stats')
    expect(within(statsBlock).getByText('Cache hit rate')).toBeVisible()
    expect(within(statsBlock).getByText('84.2%')).toBeVisible()
    expect(within(statsBlock).getByText('TPS')).toBeVisible()
    expect(within(statsBlock).getByText('62.4 Tokens/s')).toBeVisible()
    expect(within(statsBlock).getByText('TTFT')).toBeVisible()
    expect(within(statsBlock).getByText('420ms')).toBeVisible()

    unmount()
    renderSummary({ usage, percentage: 20, sessionStats, showCategories: false })
    expect(screen.queryByTestId('agent-session-stats')).not.toBeInTheDocument()
  })

  it('renders partial session stats even when context usage is unavailable', async () => {
    renderSummary({
      usage: null,
      percentage: null,
      status: 'unsupported',
      sessionStats: {
        invocationCount: 2,
        inputMeasurementCount: 2,
        outputMeasurementCount: 2,
        turnCount: 2,
        toolStepCount: 0,
        totalInputTokens: 30_000,
        totalOutputTokens: 1_248,
        usageMessageCount: 2,
        cacheCoveredMessageCount: 2,
        cacheReadMeasurementCount: 2,
        cacheWriteMeasurementCount: 2,
        cacheCoverageComplete: true,
        cacheHitRate: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        noCacheTokens: 2_000,
        tokensPerSecond: null,
        measuredOutputTokens: 0,
        generationDurationMs: 0,
        avgTimeFirstTokenMs: null,
        latestTimeFirstTokenMs: null,
        ttftInvocationCount: 0
      }
    })
    expect(screen.getByRole('button', { name: 'Context' })).toHaveTextContent('Cache 0%')
    await expandSummary()

    const statsBlock = screen.getByTestId('agent-session-stats')
    expect(within(statsBlock).getByText('Cache hit rate')).toBeVisible()
    expect(within(statsBlock).getByText('0%')).toBeVisible()
    expect(within(statsBlock).queryByText('TPS')).not.toBeInTheDocument()
    expect(within(statsBlock).queryByText('TTFT')).not.toBeInTheDocument()
  })
})
