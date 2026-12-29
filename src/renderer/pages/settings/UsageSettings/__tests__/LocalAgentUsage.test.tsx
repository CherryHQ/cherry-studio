import { mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import type { LocalAgentUsageEntry, LocalAgentUsageSummaryResponse } from '@shared/ai/localAgentUsage'

import { LocalAgentUsage } from '../LocalAgentUsage'

vi.unmock('@data/hooks/useDataApi')
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() }, useIpcOn: vi.fn() }))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

describe('native observation scopes', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('labels each enabled Codex quota with its own account and skips disabled instances', async () => {
    const items = ['Work', 'Personal', 'Disabled'].map((name) => ({
      type: 'local',
      id: name,
      name,
      localRuntime: { presetId: 'codex', providerId: name, enabled: name !== 'Disabled', args: [], env: {} }
    }))
    mockDataApiService.get.mockImplementation(async (path) =>
      path === '/agents' ? { items } : { agents: [], totals: { totalTokens: 0 } }
    )
    vi.mocked(ipcApi.request).mockImplementation(async (route, input) => {
      const { agentId } = input as { agentId: string }
      if (route === 'ai.local_agents.read_account')
        return { status: 'signed-in', account: { email: 'other@example.org' } }
      return {
        status: 'available',
        accountEmail: agentId + '@example.org',
        readAt: 1,
        windows: [{ id: 'day', label: agentId + ' quota', usedRatio: 0.4 }]
      }
    })
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <LocalAgentUsage range={{ from: 0, to: 10 }} />
      </SWRConfig>
    )
    for (const name of ['Work', 'Personal']) {
      const header = await screen.findByRole('button', { name: `${name} · ${name}@example.org` })
      const section = header.closest('section')!
      expect(within(section).getByText(name + ' quota')).toBeVisible()
    }
    expect(ipcApi.request).not.toHaveBeenCalledWith('ai.local_agents.subscription_usage', { agentId: 'Disabled' })
  })

  it('skips cold OpenClaw and limits concurrent quota reads across declared and negotiated instances', async () => {
    const items = ['openclaw', 'codex', 'antigravity-acp', 'cursor', 'claude', 'qwen'].map((presetId) => ({
      type: 'local',
      id: presetId,
      name: presetId,
      localRuntime: { presetId, providerId: presetId, enabled: true, args: [], env: {} }
    }))
    mockDataApiService.get.mockImplementation(async (path) =>
      path === '/agents' ? { items } : { agents: [], totals: { totalTokens: 0 } }
    )
    let active = 0
    let peak = 0
    const gate = Promise.withResolvers<void>()
    const probes: string[] = []
    vi.mocked(ipcApi.request).mockImplementation(async (route, input) => {
      if (route === 'ai.local_agents.negotiated_usage_sessions')
        return [{ agentId: 'qwen', providerId: 'qwen', sessionId: 'live' }]
      const { agentId } = input as { agentId: string }
      probes.push(agentId)
      peak = Math.max(peak, ++active)
      await gate.promise
      active--
      return { status: 'available', readAt: 1, windows: [{ id: 'day', label: agentId + ' quota', usedRatio: 0.4 }] }
    })
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <LocalAgentUsage range={{ from: 0, to: 10 }} />
      </SWRConfig>
    )
    await waitFor(() => expect(active).toBeGreaterThan(0))
    gate.resolve()
    for (const { id } of items.slice(1)) expect(await screen.findByText(id + ' quota')).toBeVisible()
    expect(probes).not.toContain('openclaw')
    expect(peak).toBeLessThanOrEqual(2)
    expect(ipcApi.request).toHaveBeenCalledWith('ai.local_agents.subscription_usage', {
      agentId: 'qwen',
      sessionId: 'live'
    })
  })

  it.each(['zh-cn', 'en-us'])(
    'renders per-agent summary, turn pagination, and original currency in %s',
    async (language) => {
      await i18n.changeLanguage(language)
      const user = userEvent.setup()
      let intersect: IntersectionObserverCallback | undefined
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(callback: IntersectionObserverCallback) {
            intersect = callback
          }
          observe() {}
          disconnect() {}
          unobserve() {}
        }
      )
      const row: LocalAgentUsageEntry = {
        id: 'turn',
        sessionId: 'session',
        sessionName: 'Session One',
        agentName: 'Agent One',
        model: 'gemini-4-neon',
        reportedAt: 100,
        scope: 'turn',
        cost: null,
        summary: {
          nativeSessionId: 'native',
          model: 'gemini-4-neon',
          reportedAt: 100,
          correlation: 'unknown',
          usage: { inputTokens: 700, outputTokens: 300, totalTokens: 1000 }
        }
      }
      const summaryData: LocalAgentUsageSummaryResponse = {
        totals: {
          agentCount: 1,
          turnCount: 1,
          totalTokens: 1000,
          inputTokens: 700,
          outputTokens: 300,
          noCacheTokens: 500,
          cacheReadTokens: 200,
          cacheWriteTokens: 0
        },
        agents: [
          {
            agentKey: 'agent:agent-1',
            agentName: 'Agent One',
            presetId: null,
            turnCount: 1,
            nativeTurnCount: 1,
            gatewayTurnCount: 0,
            totalTokens: 1000,
            inputTokens: 700,
            outputTokens: 300,
            noCacheTokens: 500,
            cacheReadTokens: 200,
            cacheWriteTokens: 0,
            models: [{ model: 'gemini-4-neon', turnCount: 1, totalTokens: 1000 }],
            sessionCosts: [],
            lastReportedAt: 100
          }
        ]
      }
      mockDataApiService.get.mockImplementation(async (path, options) => {
        if (path === '/ai-usage-records/local/summary') return summaryData
        if (options?.query?.scope === 'session-cost')
          return {
            items: [
              {
                ...row,
                id: 'tiny',
                scope: 'session-cost',
                cost: { amount: 0.00000001, currency: 'EUR' },
                summary: null
              },
              { ...row, id: 'unknown', scope: 'session-cost', agentName: 'Unknown cost', cost: null, summary: null }
            ]
          }
        return options?.query?.cursor
          ? {
              items: [
                {
                  ...row,
                  id: 'legacy',
                  scope: 'legacy-turn',
                  agentName: 'Legacy Agent',
                  summary: null,
                  legacyTokens: 5
                }
              ]
            }
          : { items: [row], nextCursor: '100:turn:turn' }
      })
      render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <LocalAgentUsage range={{ from: 90, to: 110 }} />
        </SWRConfig>
      )
      // Summary view renders aggregated agent row and expands turns on click using stable agentKey
      expect(await screen.findByText('Agent One')).toBeVisible()
      expect(screen.getByText(i18n.t('settings.usage.local.agentReported'))).toBeVisible()
      expect(screen.getByText(i18n.t('settings.usage.metric.tokens'))).toBeVisible()
      await user.click(screen.getByRole('button', { name: /Agent One/ }))
      expect(await screen.findByText('Session One')).toBeVisible()
      expect(mockDataApiService.get).toHaveBeenCalledWith('/ai-usage-records/local', {
        query: expect.objectContaining({ scope: 'turn', agentKey: 'agent:agent-1' })
      })

      // Switching to Reported turns shows paginated turns with auto-load sentinel
      await user.click(screen.getByRole('radio', { name: i18n.t('settings.usage.local.turns') }))
      expect(await screen.findByText('Agent One')).toBeVisible()
      act(() => {
        intersect?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
      })
      expect(await screen.findByText('Legacy Agent')).toBeVisible()

      // Switching to Native session cost preserves exact currency and unavailable values
      await user.click(screen.getByRole('radio', { name: i18n.t('settings.usage.local.sessionCost') }))
      const costCell = await screen.findByText(
        new Intl.NumberFormat(language, { style: 'currency', currency: 'EUR', maximumSignificantDigits: 6 }).format(
          0.00000001
        )
      )
      expect(costCell).toBeVisible()
      const unknownRow = (await screen.findByText('Unknown cost')).closest('li')!
      expect(within(unknownRow).getByText(i18n.t('chat.message.token_details.unavailable'))).toBeVisible()
      expect(screen.queryByText('Legacy Agent')).toBeNull()
      expect(screen.getByText(i18n.t('settings.usage.local.costHint'))).toBeVisible()
    }
  )

  it('shows a retry action and pauses auto-pagination when a later page fails', async () => {
    await i18n.changeLanguage('en-us')
    const user = userEvent.setup()
    let intersect: IntersectionObserverCallback | undefined
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          intersect = callback
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      }
    )
    const row: LocalAgentUsageEntry = {
      id: 'turn-1',
      sessionId: 'session-1',
      sessionName: 'Session One',
      agentName: 'Agent One',
      model: 'gemini-4-neon',
      reportedAt: 100,
      scope: 'turn',
      cost: null,
      summary: {
        nativeSessionId: 'native-1',
        model: 'gemini-4-neon',
        reportedAt: 100,
        correlation: 'unknown',
        usage: { inputTokens: 700, outputTokens: 300, totalTokens: 1000 }
      }
    }
    let failPage2 = true
    mockDataApiService.get.mockImplementation(async (path, options) => {
      if (path === '/ai-usage-records/local/summary') {
        return {
          totals: {
            agentCount: 0,
            turnCount: 0,
            totalTokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            noCacheTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0
          },
          agents: []
        }
      }
      if (options?.query?.cursor) {
        if (failPage2) throw new Error('Page 2 failed')
        return {
          items: [{ ...row, id: 'turn-2', agentName: 'Agent Two' }]
        }
      }
      return { items: [row], nextCursor: '100:turn:turn-1' }
    })

    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <LocalAgentUsage range={{ from: 90, to: 110 }} />
      </SWRConfig>
    )

    await user.click(screen.getByRole('radio', { name: i18n.t('settings.usage.local.turns') }))
    expect(await screen.findByText('Agent One')).toBeVisible()

    act(() => {
      intersect?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    })

    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getByText('Agent One')).toBeVisible()

    failPage2 = false
    await user.click(screen.getByRole('button', { name: i18n.t('common.retry') }))
    expect(await screen.findByText('Agent Two')).toBeVisible()
  })
})
