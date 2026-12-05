import { mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'

import { ContextHandoffDivider } from '../ContextHandoffDivider'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

describe('ContextHandoffDivider', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US')
    vi.mocked(window.api.ipcApi.request).mockReset().mockResolvedValue({})
    mockUseQuery.mockImplementation((path, options: { params?: { agentId?: string } } | undefined) => {
      if (path === '/agents/:agentId' && options?.params?.agentId === 'agent-local') {
        return {
          data: {
            id: 'agent-local',
            name: 'Claude Code',
            type: 'local',
            localRuntime: { presetId: 'claude', providerId: 'anthropic', enabled: true, args: [], env: {} }
          },
          isLoading: false,
          isRefreshing: false,
          refetch: vi.fn(),
          mutate: vi.fn()
        }
      }
      return {
        data: undefined,
        isLoading: false,
        isRefreshing: false,
        refetch: vi.fn(),
        mutate: vi.fn()
      }
    })
  })

  afterEach(() => {
    cleanup()
  })

  it('renders pending full-handoff divider with agent icons and mode tooltip on hover', async () => {
    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ContextHandoffDivider
          state="pending"
          mode="full"
          fromAgent={{ id: 'agent-local', name: 'Claude Code', type: 'local' }}
          toAgent={{ id: 'agent-pi', name: 'Researcher', type: 'pi-durable', emoji: '🔬' }}
        />
      </SWRConfig>
    )

    const separator = screen.getByRole('separator', { name: i18n.t('agent.session.handoff.pending') })
    expect(separator).toHaveTextContent('Claude Code')
    expect(separator).toHaveTextContent('Researcher')
    expect(separator).toHaveTextContent('🔬')
    expect(separator.querySelector('[data-slot="cli-icon"] svg')).toBeInTheDocument()
    expect(separator.querySelectorAll('[data-handoff-avatar-veil="true"]')).toHaveLength(2)

    await user.hover(screen.getByText('Claude Code'))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(i18n.t('agent.session.handoff.pending_tooltip.full'))
  })

  it.each([
    { state: 'pending' as const, mode: 'delta' as const, count: 1, key: 'agent.session.handoff.pending_tooltip.delta' },
    { state: 'pending' as const, mode: 'delta' as const, count: 4, key: 'agent.session.handoff.pending_tooltip.delta' },
    {
      state: 'pending' as const,
      mode: 'native_reuse' as const,
      count: undefined,
      key: 'agent.session.handoff.pending_tooltip.native_reuse'
    },
    {
      state: 'committed' as const,
      mode: 'full' as const,
      count: undefined,
      key: 'agent.session.handoff.committed_tooltip.full'
    },
    {
      state: 'committed' as const,
      mode: 'delta' as const,
      count: 2,
      key: 'agent.session.handoff.committed_tooltip.delta'
    },
    {
      state: 'committed' as const,
      mode: 'native_reuse' as const,
      count: undefined,
      key: 'agent.session.handoff.committed_tooltip.native_reuse'
    }
  ])('shows mode-accurate tooltip for $state $mode ($count)', async ({ state, mode, count, key }) => {
    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ContextHandoffDivider
          state={state}
          mode={mode}
          fromAgent={{ name: 'Deleted Agent' }}
          toAgent={{ id: 'agent-next', name: 'Next Agent' }}
          deltaMessageCount={count}
        />
      </SWRConfig>
    )

    await user.hover(screen.getByText('Next Agent'))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(i18n.t(key, { count }))
  })
})
