import { mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'
import { deriveCherryIpAvatar, parseCherryIpAvatarSpec } from '@shared/utils/cherryIpAvatar'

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

  it('renders CherryIpAvatar instead of raw preset text for cherry-ip and derived default agent avatars', () => {
    const derivedSpec = parseCherryIpAvatarSpec(deriveCherryIpAvatar('agent-derived'))!
    mockUseQuery.mockImplementation((path, options: { params?: { agentId?: string } } | undefined) => {
      if (path === '/agents/:agentId' && options?.params?.agentId === 'agent-builtin') {
        return {
          data: {
            id: 'agent-builtin',
            name: '阿澄',
            type: 'pi-durable',
            configuration: { avatar: 'cherry-ip:sprout', builtin_role: 'assistant' }
          },
          isLoading: false,
          isRefreshing: false,
          refetch: vi.fn(),
          mutate: vi.fn()
        }
      }
      if (path === '/agents/:agentId' && options?.params?.agentId === 'agent-derived') {
        return {
          data: {
            id: 'agent-derived',
            name: 'Custom Agent',
            type: 'pi-durable',
            configuration: {}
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

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ContextHandoffDivider
          state="pending"
          mode="full"
          fromAgent={{ id: 'agent-builtin', name: '阿澄', type: 'pi-durable', emoji: 'cherry-ip:sprout' }}
          toAgent={{ id: 'agent-derived', name: 'Custom Agent', type: 'pi-durable' }}
        />
      </SWRConfig>
    )

    const separator = screen.getByRole('separator', { name: i18n.t('agent.session.handoff.pending') })
    expect(separator).not.toHaveTextContent('cherry-ip:')
    expect(separator.querySelector('[data-cherry-ip-outfit="sprout"]')).toBeInTheDocument()
    expect(
      separator.querySelector(
        `[data-cherry-ip-outfit="${derivedSpec.outfit}"][data-cherry-ip-color="${derivedSpec.color}"]`
      )
    ).toBeInTheDocument()
  })

  it('renders CherryIpAvatar for deleted snapshot presets and failed uploaded image fallbacks', () => {
    mockUseQuery.mockImplementation((path, options: { params?: { agentId?: string } } | undefined) => {
      if (path === '/agents/:agentId' && options?.params?.agentId === 'agent-image') {
        return {
          data: {
            id: 'agent-image',
            name: 'Image Agent',
            type: 'pi-durable',
            avatarSrc: 'file:///broken-avatar.png',
            configuration: { avatar: 'cherry-ip:fox:cobalt' }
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

    const { container } = render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ContextHandoffDivider
          state="committed"
          mode="full"
          fromAgent={{ name: 'Deleted Cherry Agent', emoji: 'cherry-ip:whale' }}
          toAgent={{ id: 'agent-image', name: 'Image Agent', type: 'pi-durable' }}
        />
      </SWRConfig>
    )

    const separator = screen.getByRole('separator', { name: i18n.t('agent.session.handoff.committed') })
    expect(separator).not.toHaveTextContent('cherry-ip:')
    expect(separator.querySelector('[data-cherry-ip-outfit="whale"]')).toBeInTheDocument()

    const img = container.querySelector('img[src="file:///broken-avatar.png"]')
    expect(img).not.toBeNull()
    fireEvent.error(img!)
    expect(separator.querySelector('[data-cherry-ip-outfit="fox"][data-cherry-ip-color="cobalt"]')).toBeInTheDocument()
  })

  it('renders a cancel button only for pending dividers when onCancel is provided', async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    const { rerender } = render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ContextHandoffDivider
          state="pending"
          mode="full"
          fromAgent={{ id: 'agent-a', name: 'Agent A' }}
          toAgent={{ id: 'agent-b', name: 'Agent B' }}
          onCancel={onCancel}
        />
      </SWRConfig>
    )

    const cancelButton = screen.getByRole('button', { name: i18n.t('agent.session.handoff.cancel') })
    await user.click(cancelButton)
    expect(onCancel).toHaveBeenCalledTimes(1)

    rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ContextHandoffDivider
          state="committed"
          mode="full"
          fromAgent={{ id: 'agent-a', name: 'Agent A' }}
          toAgent={{ id: 'agent-b', name: 'Agent B' }}
          onCancel={onCancel}
        />
      </SWRConfig>
    )

    expect(screen.queryByTestId('cancel-pending-handoff')).not.toBeInTheDocument()
  })
})
