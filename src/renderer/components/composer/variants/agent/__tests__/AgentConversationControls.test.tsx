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
  AgentModelControl,
  WorkspaceControl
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

  it('labels a system workspace as no project without a user-folder opener', () => {
    renderControls({ id: 'system-workspace', type: 'system', name: 'Internal workspace', path: '/internal/system' })

    const noProject = screen.getByRole('button', { name: 'No project' })
    expect(noProject).toBeDisabled()
    expect(noProject.querySelector('svg.lucide-circle-slash')).toBeInTheDocument()
    expect(noProject.querySelector('svg.lucide-folder')).not.toBeInTheDocument()
    expect(screen.queryByTestId('clear-workspace-button')).not.toBeInTheDocument()
    expect(window.api.ipcApi.request).not.toHaveBeenCalled()
  })

  it('labels a local agent system workspace as no project without a user-folder opener', () => {
    renderControls({ id: 'system-workspace', type: 'system', name: 'Internal workspace', path: '/internal/system' }, {
      id: 'local-agent-1',
      name: 'Claude Code',
      type: 'local'
    } as NonNullable<AgentConversationControlsProps['agent']>)

    const noProject = screen.getByRole('button', { name: 'No project' })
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

  it.each(['selector', 'edit'] as const)(
    'shows no tooltip when the agent %s trigger is locked',
    async (agentTriggerMode) => {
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
          agentTriggerMode,
          agentDisabled: true
        }
      )

      const trigger = screen.getByRole('button', { name: /Researcher/ })
      expect(trigger).toBeDisabled()
      await user.hover(trigger)
      expect(trigger).not.toHaveAttribute('aria-describedby')
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    }
  )

  it('sizes url and folder workspace icons identically at 16px in the top bar and 14px in compact mode', () => {
    const urlWorkspace = {
      ...workspace,
      icon: 'url:https://avatars.githubusercontent.com/u/1?s=64'
    }

    const renderVariant = (targetWorkspace: typeof workspace | typeof urlWorkspace, compact: boolean) =>
      render(
        <SWRConfig value={{ provider: () => new Map() }}>
          <WorkspaceControl
            workspace={targetWorkspace}
            workspaceId={targetWorkspace.id}
            selectWorkspaceLabel="Select workspace"
            side={compact ? 'top' : 'bottom'}
            compact={compact}
            onWorkspaceChange={vi.fn()}
          />
        </SWRConfig>
      )

    // Top bar (compact=false): url image and folder icon share 16px dimensions.
    const topUrlView = renderVariant(urlWorkspace, false)
    const topUrlImg = screen.getByRole('button', { name: 'My workspace' }).querySelector('img')
    expect(topUrlImg).toHaveStyle({ width: '16px', height: '16px' })
    topUrlView.unmount()

    const topFolderView = renderVariant(workspace, false)
    const topFolderSvg = screen.getByRole('button', { name: 'My workspace' }).querySelector('svg.lucide-folder')
    expect(topFolderSvg).toHaveStyle({ width: '16px', height: '16px' })
    topFolderView.unmount()

    // Compact bar (compact=true): url image and folder icon share 14px dimensions.
    const compactUrlView = renderVariant(urlWorkspace, true)
    const compactUrlImg = screen.getByRole('button', { name: 'My workspace' }).querySelector('img')
    expect(compactUrlImg).toHaveStyle({ width: '14px', height: '14px' })
    compactUrlView.unmount()

    renderVariant(workspace, true)
    const compactFolderSvg = screen.getByRole('button', { name: 'My workspace' }).querySelector('svg.lucide-folder')
    expect(compactFolderSvg).toHaveStyle({ width: '14px', height: '14px' })
  })

  it('renders SelectedModelsTrigger and handles restore when multi-fork handlers are wired', async () => {
    const user = userEvent.setup()
    const onMultiForkModelsChange = vi.fn()
    const onMultiForkSelectModeChange = vi.fn()
    const onMultiForkRestore = vi.fn()
    const baseModel = {
      id: 'openai::gpt-5' as const,
      providerId: 'openai',
      apiModelId: 'gpt-5',
      name: 'GPT-5',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    const extraModel = {
      ...baseModel,
      id: 'anthropic::claude-sonnet' as const,
      providerId: 'anthropic',
      apiModelId: 'claude-sonnet',
      name: 'Claude Sonnet'
    }

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AgentConversationControls
          agent={{
            id: 'agent-1',
            name: 'Researcher',
            type: 'pi-durable',
            model: baseModel.id,
            modelName: baseModel.name,
            orderKey: 'a0',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z'
          }}
          model={baseModel}
          providers={[]}
          multiForkModels={[baseModel, extraModel]}
          multiForkSelectMode
          workspace={workspace}
          workspaceId={workspace.id}
          selectAgentLabel="Select agent"
          selectModelLabel="Select model"
          selectWorkspaceLabel="Select workspace"
          shouldAutoSelectCreatedAgent={false}
          side="bottom"
          agentTriggerMode="edit"
          canChangeModel
          onAgentChange={vi.fn()}
          onModelSelect={vi.fn()}
          onMultiForkModelsChange={onMultiForkModelsChange}
          onMultiForkSelectModeChange={onMultiForkSelectModeChange}
          onMultiForkRestore={onMultiForkRestore}
        />
      </SWRConfig>
    )

    const trigger = screen.getByRole('button', { name: /Selected models/i })
    expect(screen.getByTestId('selected-models-trigger-icons')).toBeInTheDocument()

    await user.hover(trigger)
    expect(await screen.findByTestId('selected-model-row-openai::gpt-5')).toHaveTextContent('GPT-5')
    expect(screen.getByTestId('selected-model-row-anthropic::claude-sonnet')).toHaveTextContent('Claude Sonnet')

    const restoreButton = await screen.findByRole('button', {
      name: new RegExp(i18n.t('models.selection.restore_default'))
    })
    await user.click(restoreButton)

    expect(onMultiForkSelectModeChange).toHaveBeenCalledWith(false)
    expect(onMultiForkRestore).toHaveBeenCalledOnce()
  })
})
