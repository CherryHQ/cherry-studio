vi.mock('@renderer/components/cherryCloud/CherryCloudModelSelector', async () => {
  const selector = await import('@renderer/components/ModelSelector')
  return {
    CherryCloudModelSelector: selector.ModelSelector
  }
})

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { Form } from '@cherrystudio/ui'
import { AgentRuntimeSummary } from '@renderer/components/AgentRuntimeOption'
import type * as EditDialogSharedModule from '@renderer/components/resourceCatalog/dialogs/components/EditDialogShared'
import type { Model, UniqueModelId } from '@shared/data/types/model'

import type { ResourceCreateWizardFormValues } from '../../types'
import { AutoCreateEntry } from '../AutoCreateEntry'
import { BasicInfoStep } from '../BasicInfoStep'

const { mockUseModelById, mockUseAgents } = vi.hoisted(() => ({
  mockUseModelById: vi.fn(),
  mockUseAgents: vi.fn()
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/components/ModelSelector', () => ({
  ModelSelector: () => null
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModelById: mockUseModelById
}))

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgents: mockUseAgents
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviderDisplayName: () => ''
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/components/EditDialogShared', async () => {
  const actual = await vi.importActual<typeof EditDialogSharedModule>(
    '@renderer/components/resourceCatalog/dialogs/components/EditDialogShared'
  )

  return {
    ...actual,
    AvatarField: () => <div data-testid="avatar-field" />
  }
})

function Harness({
  modelId = null,
  showAgentFields = false
}: {
  modelId?: UniqueModelId | null
  showAgentFields?: boolean
}) {
  const form = useForm<ResourceCreateWizardFormValues>({
    defaultValues: {
      avatar: '💬',
      name: '',
      description: '',
      agentType: 'pi-durable',
      permissionMode: 'auto',
      modelId,
      prompt: '',
      knowledgeBaseIds: [],
      skillIds: []
    }
  })

  return (
    <Form {...form}>
      <BasicInfoStep
        disabled={false}
        onImagePendingChange={vi.fn()}
        form={form}
        portalContainer={null}
        fallbackAvatar="💬"
        showAgentFields={showAgentFields}
      />
      <output data-testid="permission-mode">{form.watch('permissionMode')}</output>
    </Form>
  )
}

afterEach(cleanup)

beforeAll(() => {
  HTMLElement.prototype.hasPointerCapture = () => false
  HTMLElement.prototype.setPointerCapture = () => {}
  HTMLElement.prototype.scrollIntoView = () => {}
})

beforeEach(() => {
  mockUseModelById.mockReset()
  mockUseModelById.mockReturnValue({ model: undefined })
  mockUseAgents.mockReset()
  mockUseAgents.mockReturnValue({ agents: [] })
})

describe('BasicInfoStep', () => {
  it('focuses the name field by default', async () => {
    render(<Harness />)

    await waitFor(() =>
      expect(screen.getByPlaceholderText('library.config.dialogs.create.name_placeholder')).toHaveFocus()
    )
  })

  it.each(['pi-durable', 'claude-code'] as const)(
    'still displays the runtime summary for an existing %s agent',
    (runtime) => {
      function ExistingAgentRuntime() {
        const { t } = useTranslation()
        return <AgentRuntimeSummary value={runtime} t={t} />
      }

      render(<ExistingAgentRuntime />)

      const key = runtime === 'pi-durable' ? 'pi_durable' : 'claude_code'
      expect(screen.getByText(`library.config.agent.field.runtime.option.${key}`)).toBeVisible()
      expect(screen.getByText(`library.config.agent.field.runtime.option_description.${key}`)).toBeVisible()
      expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    }
  )

  it('clears the missing-model warning when a prefilled model resolves asynchronously', async () => {
    const modelId = 'openai::gpt-4o' as UniqueModelId
    const view = render(<Harness modelId={modelId} />)

    expect(screen.getByText('library.config.basic.model_not_found')).toBeInTheDocument()

    mockUseModelById.mockReturnValue({
      model: { id: modelId, name: 'GPT-4o', providerId: 'openai' } as Model
    })
    view.rerender(<Harness modelId={modelId} />)

    await waitFor(() => expect(screen.queryByText('library.config.basic.model_not_found')).not.toBeInTheDocument())
  })

  it('lists only enabled base local runtimes and hides model and permission selectors when local is chosen', async () => {
    const userEvent = (await import('@testing-library/user-event')).default
    const user = userEvent.setup()
    mockUseAgents.mockReturnValue({
      agents: [
        {
          id: 'base-codex',
          type: 'local',
          name: 'Codex',
          localRuntime: { presetId: 'codex', providerId: 'prov-codex', enabled: true },
          configuration: {}
        },
        {
          id: 'disabled-claude',
          type: 'local',
          name: 'Disabled Claude',
          localRuntime: { presetId: 'claude', providerId: 'prov-claude', enabled: false },
          configuration: {}
        },
        {
          id: 'custom-codex',
          type: 'local',
          name: 'Custom Codex Profile',
          localRuntime: { presetId: 'codex', providerId: 'prov-codex', enabled: true },
          configuration: { local_profile: true }
        }
      ]
    })

    render(<Harness showAgentFields />)

    expect(screen.getByText('library.config.agent.field.permission_mode.label')).toBeVisible()
    await user.click(screen.getAllByRole('combobox')[0])

    expect(await screen.findByRole('option', { name: 'common.default' })).toBeVisible()
    expect(screen.getByRole('option', { name: 'Codex' })).toBeVisible()
    expect(screen.queryByRole('option', { name: 'Disabled Claude' })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Custom Codex Profile' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('option', { name: 'Codex' }))

    expect(screen.getByText('library.config.dialogs.create.runtime.local_hint')).toBeVisible()
    expect(screen.queryByText('library.config.agent.field.permission_mode.label')).not.toBeInTheDocument()
  })

  it('cleans up stale model, unsupported disabledTools, envVarsText, and session-MCP bindings across runtime switches', async () => {
    const userEvent = (await import('@testing-library/user-event')).default
    const user = userEvent.setup()
    mockUseAgents.mockReturnValue({
      agents: [
        {
          id: 'base-cursor',
          type: 'local',
          name: 'Cursor',
          localRuntime: { presetId: 'cursor', providerId: 'prov-cursor', enabled: true },
          configuration: {}
        },
        {
          id: 'base-openclaw',
          type: 'local',
          name: 'OpenClaw',
          localRuntime: { presetId: 'openclaw', providerId: 'prov-openclaw', enabled: true },
          configuration: {}
        }
      ]
    })

    function SwitchHarness() {
      const form = useForm<ResourceCreateWizardFormValues>({
        defaultValues: {
          avatar: '💬',
          avatarImage: null,
          name: 'Switcher',
          description: '',
          agentType: 'pi-durable',
          localProviderId: null,
          permissionMode: 'plan',
          modelId: 'openai::gpt-4o',
          prompt: '',
          knowledgeBaseIds: ['kb-1'],
          skillIds: ['skill-1'],
          mcpServerIds: ['mcp-1'],
          enableWebSearch: false,
          disabledTools: ['write', 'mcp__browser'],
          channels: [
            {
              id: 'ch-1',
              type: 'telegram',
              name: 'TG',
              config: { bot_token: 'tok' },
              isActive: true,
              permissionMode: 'plan'
            }
          ],
          languageMode: 'inherit',
          languageCustom: '',
          claudeCodeNativePromptEnabled: true,
          envVarsText: 'FOO=bar'
        }
      })

      return (
        <Form {...form}>
          <BasicInfoStep
            disabled={false}
            onImagePendingChange={vi.fn()}
            form={form}
            portalContainer={null}
            fallbackAvatar="💬"
            showAgentFields
          />
          <output data-testid="switch-state">
            {JSON.stringify({
              modelId: form.watch('modelId'),
              disabledTools: form.watch('disabledTools'),
              channelMode: form.watch('channels')[0]?.permissionMode,
              envVarsText: form.watch('envVarsText'),
              skillIds: form.watch('skillIds'),
              knowledgeBaseIds: form.watch('knowledgeBaseIds'),
              mcpServerIds: form.watch('mcpServerIds')
            })}
          </output>
        </Form>
      )
    }

    render(<SwitchHarness />)

    await user.click(screen.getAllByRole('combobox')[0])
    await user.click(await screen.findByRole('option', { name: 'Cursor' }))

    expect(JSON.parse(screen.getByTestId('switch-state').textContent ?? '{}')).toEqual({
      modelId: null,
      disabledTools: ['mcp__browser'],
      channelMode: null,
      envVarsText: '',
      skillIds: ['skill-1'],
      knowledgeBaseIds: ['kb-1'],
      mcpServerIds: ['mcp-1']
    })

    await user.click(screen.getAllByRole('combobox')[0])
    await user.click(await screen.findByRole('option', { name: 'OpenClaw' }))

    expect(JSON.parse(screen.getByTestId('switch-state').textContent ?? '{}')).toEqual({
      modelId: null,
      disabledTools: [],
      channelMode: null,
      envVarsText: '',
      skillIds: [],
      knowledgeBaseIds: [],
      mcpServerIds: []
    })
  })

  it('sets Full Access for supported local runtimes, keeps default for unsupported ones, and restores Full Access on Default', async () => {
    const userEvent = (await import('@testing-library/user-event')).default
    const user = userEvent.setup()
    mockUseAgents.mockReturnValue({
      agents: [
        {
          id: 'base-antigravity',
          type: 'local',
          name: 'Google Antigravity',
          localRuntime: { presetId: 'antigravity-acp', providerId: 'prov-agy', enabled: true },
          configuration: {}
        },
        {
          id: 'base-cursor',
          type: 'local',
          name: 'Cursor',
          localRuntime: { presetId: 'cursor', providerId: 'prov-cursor', enabled: true },
          configuration: {}
        },
        {
          id: 'base-openclaw',
          type: 'local',
          name: 'OpenClaw',
          localRuntime: { presetId: 'openclaw', providerId: 'prov-openclaw', enabled: true },
          configuration: {}
        }
      ]
    })

    function PermissionSwitchHarness() {
      const form = useForm<ResourceCreateWizardFormValues>({
        defaultValues: {
          avatar: '💬',
          avatarImage: null,
          name: 'Perm Switcher',
          description: '',
          agentType: 'pi-durable',
          localProviderId: null,
          permissionMode: 'bypassPermissions',
          modelId: 'openai::gpt-4o',
          prompt: '',
          knowledgeBaseIds: [],
          skillIds: [],
          mcpServerIds: [],
          enableWebSearch: false,
          disabledTools: [],
          channels: [],
          languageMode: 'inherit',
          languageCustom: '',
          claudeCodeNativePromptEnabled: true,
          envVarsText: ''
        }
      })

      return (
        <Form {...form}>
          <BasicInfoStep
            disabled={false}
            onImagePendingChange={vi.fn()}
            form={form}
            portalContainer={null}
            fallbackAvatar="💬"
            showAgentFields
          />
          <output data-testid="permission-mode">{form.watch('permissionMode')}</output>
        </Form>
      )
    }

    render(<PermissionSwitchHarness />)

    expect(screen.getByTestId('permission-mode')).toHaveTextContent('bypassPermissions')

    await user.click(screen.getAllByRole('combobox')[0])
    await user.click(await screen.findByRole('option', { name: 'Google Antigravity' }))
    expect(screen.getByTestId('permission-mode')).toHaveTextContent('bypassPermissions')

    await user.click(screen.getAllByRole('combobox')[0])
    await user.click(await screen.findByRole('option', { name: 'Cursor' }))
    expect(screen.getByTestId('permission-mode')).toHaveTextContent('default')

    await user.click(screen.getAllByRole('combobox')[0])
    await user.click(await screen.findByRole('option', { name: 'OpenClaw' }))
    expect(screen.getByTestId('permission-mode')).toHaveTextContent('default')

    await user.click(screen.getAllByRole('combobox')[0])
    await user.click(await screen.findByRole('option', { name: 'common.default' }))
    expect(screen.getByTestId('permission-mode')).toHaveTextContent('bypassPermissions')
  })
})

describe('AutoCreateEntry', () => {
  function EntryHarness({ kind = 'agent' }: { kind?: 'agent' | 'assistant' }) {
    const form = useForm<ResourceCreateWizardFormValues>({
      defaultValues: {
        avatar: '💬',
        name: '',
        description: '',
        agentType: kind === 'agent' ? 'pi-durable' : 'claude-code',
        permissionMode: 'auto',
        localProviderId: null,
        modelId: null,
        prompt: '',
        knowledgeBaseIds: [],
        skillIds: []
      }
    })

    return (
      <Form {...form}>
        <AutoCreateEntry
          kind={kind}
          form={form}
          portalContainer={null}
          fallbackAvatar="💬"
          includeAgentOnlyModels={kind === 'agent'}
          disabled={false}
          onImagePendingChange={vi.fn()}
        />
      </Form>
    )
  }

  it('shows enabled base local runtimes for agents and hides model when a local runtime is chosen', async () => {
    const userEvent = (await import('@testing-library/user-event')).default
    const user = userEvent.setup()
    mockUseAgents.mockReturnValue({
      agents: [
        {
          id: 'base-codex',
          type: 'local',
          name: 'Codex',
          localRuntime: { presetId: 'codex', providerId: 'prov-codex', enabled: true },
          configuration: {}
        },
        {
          id: 'disabled-claude',
          type: 'local',
          name: 'Disabled Claude',
          localRuntime: { presetId: 'claude', providerId: 'prov-claude', enabled: false },
          configuration: {}
        }
      ]
    })

    render(<EntryHarness kind="agent" />)

    expect(screen.getByText('library.config.dialogs.create.runtime.label')).toBeVisible()
    expect(screen.getByText('common.model')).toBeVisible()

    await user.click(screen.getByRole('combobox'))
    expect(await screen.findByRole('option', { name: 'common.default' })).toBeVisible()
    expect(screen.getByRole('option', { name: 'Codex' })).toBeVisible()
    expect(screen.queryByRole('option', { name: 'Disabled Claude' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('option', { name: 'Codex' }))

    expect(screen.getByText('library.config.dialogs.create.runtime.local_hint')).toBeVisible()
    expect(screen.queryByText('common.model')).not.toBeInTheDocument()
  })

  it('omits the runtime selector for assistants', () => {
    render(<EntryHarness kind="assistant" />)

    expect(screen.queryByText('library.config.dialogs.create.runtime.label')).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.getByText('common.model')).toBeVisible()
  })
})
