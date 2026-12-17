import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'

import {
  AgentConversationControls,
  type AgentConversationControlsProps,
  AgentModelControl
} from '../AgentConversationControls'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/components/resourceCatalog/dialogs/edit', () => ({
  ResourceEditDialogHost: ({ target }: { target: { id: string } }) => <div role="dialog" aria-label={target.id} />
}))

const workspace = { id: 'workspace-1', type: 'user', name: 'My workspace', path: '/projects/my-workspace' } as const

function renderControls(
  workspace: AgentConversationControlsProps['workspace'],
  agent?: AgentConversationControlsProps['agent'],
  extraProps?: Partial<AgentConversationControlsProps>
) {
  return render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <AgentConversationControls
        agent={agent}
        workspace={workspace}
        workspaceId={workspace?.id}
        selectAgentLabel="Select agent"
        selectModelLabel="Select model"
        selectWorkspaceLabel="Select workspace"
        shouldAutoSelectCreatedAgent={false}
        side="bottom"
        agentTriggerMode="edit"
        canChangeModel={false}
        onAgentChange={vi.fn()}
        onModelSelect={vi.fn()}
        {...extraProps}
      />
    </SWRConfig>
  )
}

describe('locked conversation workspace', () => {
  afterEach(() => {
    cleanup()
  })

  beforeEach(async () => {
    MockUseCacheUtils.resetMocks()
    mockUseQuery.mockImplementation((path) => ({
      data: path === '/providers' || path === '/models' ? [] : undefined,
      isLoading: false,
      isRefreshing: false,
      refetch: vi.fn().mockResolvedValue(undefined),
      mutate: vi.fn().mockResolvedValue(undefined)
    }))
    await i18n.changeLanguage('en-US')
    vi.mocked(window.api.ipcApi.request).mockReset()
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({
      ok: true,
      data: {
        pathKind: 'directory',
        targets: [{ id: 'file_manager', kind: 'file_manager' }]
      }
    })
  })

  it('retains the user workspace folder and name and opens its directory without selection or clearing', async () => {
    const user = userEvent.setup()
    renderControls(workspace)

    const openWorkspace = screen.getByRole('button', { name: 'My workspace' })
    // The folder glyph is part of the workspace identity contract.
    expect(openWorkspace.querySelector('svg.lucide-folder')).toBeInTheDocument()
    expect(screen.queryByTestId('clear-workspace-button')).not.toBeInTheDocument()
    expect(openWorkspace).not.toHaveAttribute('aria-haspopup')
    await waitFor(() => expect(openWorkspace).toBeEnabled())
    await user.click(openWorkspace)

    expect(window.api.ipcApi.request).toHaveBeenCalledWith('external_app.target.open', {
      targetPath: '/projects/my-workspace',
      pathKind: 'directory',
      targetId: 'file_manager'
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('labels a system workspace as no work directory without a user-folder opener', () => {
    renderControls({ id: 'system-workspace', type: 'system', name: 'Internal workspace', path: '/internal/system' })

    const noProject = screen.getByRole('button', { name: 'No work directory' })
    expect(noProject).toBeDisabled()
    expect(noProject.querySelector('svg.lucide-circle-slash')).toBeInTheDocument()
    expect(noProject.querySelector('svg.lucide-folder')).not.toBeInTheDocument()
    expect(screen.queryByTestId('clear-workspace-button')).not.toBeInTheDocument()
    expect(window.api.ipcApi.request).not.toHaveBeenCalled()
  })

  it('labels a local agent system workspace as no work directory without a user-folder opener', () => {
    renderControls({ id: 'system-workspace', type: 'system', name: 'Internal workspace', path: '/internal/system' }, {
      id: 'local-agent-1',
      name: 'Claude Code',
      type: 'local'
    } as NonNullable<AgentConversationControlsProps['agent']>)

    const noProject = screen.getByRole('button', { name: 'No work directory' })
    expect(noProject).toBeDisabled()
    expect(noProject.querySelector('svg.lucide-circle-slash')).toBeInTheDocument()
    expect(noProject.querySelector('svg.lucide-folder')).not.toBeInTheDocument()
    expect(screen.queryByTestId('clear-workspace-button')).not.toBeInTheDocument()
    expect(window.api.ipcApi.request).not.toHaveBeenCalled()
  })

  it.each([false, true])('opens the local agent editor from its CLI icon with iconOnly=%s', async (iconOnly) => {
    const user = userEvent.setup()
    renderControls(
      workspace,
      {
        id: 'local-codex',
        name: 'Codex',
        type: 'local',
        model: null,
        modelName: null,
        orderKey: 'a0',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        localRuntime: { providerId: 'codex-provider', presetId: 'codex', enabled: true, args: [], env: {} }
      },
      { iconOnly }
    )

    const trigger = screen.getByRole('button', { name: /Codex/ })
    const icon = trigger.querySelector('[data-slot="cli-icon"] svg')
    expect(icon).toBeInTheDocument()
    await user.click(icon!)
    expect(await screen.findByRole('dialog', { name: 'local-codex' })).toBeVisible()
  })

  it('omits the model trigger while keeping agent and workspace when showModelControl is false', () => {
    renderControls(
      workspace,
      {
        id: 'agent-1',
        name: 'Researcher',
        type: 'claude-code',
        model: null,
        modelName: null,
        orderKey: 'a0',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      },
      { showModelControl: false }
    )

    expect(screen.getByRole('button', { name: /Researcher/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'My workspace' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Select model' })).not.toBeInTheDocument()
  })

  it('keeps the speed menu trigger enabled even when canChangeModel is false', async () => {
    const user = userEvent.setup()
    const onServiceTierChange = vi.fn()
    const model = {
      id: 'openai::gpt-5',
      providerId: 'openai',
      apiModelId: 'gpt-5',
      name: 'GPT-5',
      capabilities: ['reasoning'],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false,
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'high'] }],
        selectableEfforts: ['low', 'high']
      },
      requestControls: {
        serviceTier: { default: 'standard', options: ['standard', 'flex'] }
      }
    } as NonNullable<AgentConversationControlsProps['model']>

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AgentModelControl
          agent={undefined}
          canChangeModel={false}
          model={model}
          selectModelLabel="Select model"
          side="top"
          compact
          onModelSelect={vi.fn()}
          speedControl={{
            model,
            reasoningEffort: 'low',
            serviceTier: 'standard',
            onReasoningEffortChange: vi.fn(),
            onServiceTierChange
          }}
        />
      </SWRConfig>
    )

    expect(screen.getByRole('button', { name: /GPT-5/ })).toBeDisabled()
    const speedTrigger = screen.getByTestId('model-speed-trigger')
    expect(speedTrigger).toBeEnabled()
    await user.click(speedTrigger)
    await user.click(screen.getByRole('radio', { name: /flex|弹性/i }))
    expect(onServiceTierChange).toHaveBeenCalledWith('flex')
  })

  it('omits the agent avatar and edit trigger in hidden mode', () => {
    renderControls(
      workspace,
      { id: 'agent-1', name: 'Helper', type: 'claude-code' } as NonNullable<AgentConversationControlsProps['agent']>,
      {
        selectAgentLabel: 'Select Agent',
        selectModelLabel: 'Select Model',
        selectWorkspaceLabel: 'Select Workspace',
        canChangeModel: true,
        agentTriggerMode: 'hidden'
      }
    )

    expect(screen.queryByRole('button', { name: 'Helper' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Select Model' })).toBeInTheDocument()
  })

  it('disables the agent selector and surfaces agentDisabledTooltip on hover when locked', async () => {
    const user = userEvent.setup()
    renderControls(
      workspace,
      {
        id: 'agent-1',
        name: 'Researcher',
        type: 'pi-durable',
        model: 'openai::gpt-4o',
        modelName: 'gpt-4o',
        orderKey: 'a0',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      },
      {
        agentTriggerMode: 'selector',
        agentDisabled: true,
        agentDisabledTooltip: 'Cannot switch Agent while busy'
      }
    )

    const trigger = screen.getByRole('button', { name: /Researcher/ })
    expect(trigger).toBeDisabled()
    await user.hover(trigger.closest('[data-slot="tooltip-trigger"]')!)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Cannot switch Agent while busy')
  })
})
