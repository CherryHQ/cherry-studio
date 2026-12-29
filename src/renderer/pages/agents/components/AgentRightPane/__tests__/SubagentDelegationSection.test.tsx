import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as LocalAgentModelSelectionModule from '@renderer/hooks/agent/useLocalAgentModelSelection'

import { SubagentDelegationSection } from '../SubagentDelegationSection'

const mocks = vi.hoisted(() => ({
  agents: [] as Array<Record<string, unknown>>,
  selectionCalls: [] as Array<{ presetId?: string; scope?: string }>,
  selectionByPreset: {} as Record<
    string,
    {
      models: Array<{ id: string; name: string; source?: string; group?: string }>
      value?: string
      sourceRestrictions?: { gateway?: string; native?: string }
    }
  >
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, string>) => (opts?.name ? `${key}:${opts.name}` : key)
  })
}))
vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgents: () => ({ agents: mocks.agents })
}))
vi.mock('@renderer/hooks/agent/useLocalAgentModelCatalog', () => ({
  useLocalAgentModelCatalog: () => ({
    catalog: { models: [] },
    loading: false,
    freshCatalog: undefined,
    error: undefined,
    refresh: vi.fn().mockResolvedValue(undefined)
  })
}))
vi.mock('@renderer/hooks/agent/useLocalAgentModelSelection', async (importOriginal) => {
  const actual = await importOriginal<typeof LocalAgentModelSelectionModule>()
  return {
    ...actual,
    useLocalAgentModelSelection: (
      config?: { presetId?: string },
      _nativeModels?: unknown,
      _activeNativeModelId?: string,
      options?: { scope?: string }
    ) => {
      mocks.selectionCalls.push({ presetId: config?.presetId, scope: options?.scope })
      const entry = (config?.presetId ? mocks.selectionByPreset[config.presetId] : undefined) ?? { models: [] }
      return {
        models: entry.models,
        value: entry.value,
        sourceRestrictions: entry.sourceRestrictions,
        followCliLabel: 'local_agents.follow_cli',
        gatewayLoading: false
      }
    }
  }
})
vi.mock('@renderer/hooks/useModel', () => ({
  useModelById: () => ({ model: undefined })
}))
vi.mock('@renderer/hooks/useProvider', () => ({
  useProviderById: () => ({ provider: undefined })
}))
vi.mock('@renderer/components/ModelSelector', () => ({
  ModelSelector: ({ trigger, onSelect }: { trigger: ReactElement; onSelect: (selected?: string) => void }) => (
    <div data-testid="mock-builtin-model-selector">
      {trigger}
      <button type="button" data-testid="pick-valid-builtin-model" onClick={() => onSelect('provider-1::gpt-5')}>
        pick-builtin
      </button>
      <button type="button" data-testid="pick-invalid-builtin-model" onClick={() => onSelect('provider-1:gpt-5')}>
        pick-invalid-builtin
      </button>
    </div>
  )
}))
vi.mock('@renderer/components/chat/resourceList/base', () => ({
  renderAgentEntityIcon: (_iconType: string, agent?: { id?: string; localRuntime?: { presetId?: string } }) => (
    <span data-testid={`mock-agent-icon-${agent?.id ?? 'unknown'}`} data-preset={agent?.localRuntime?.presetId ?? ''} />
  )
}))
vi.mock('@renderer/components/LocalAgentModelSelector', () => ({
  LocalAgentModelSelector: ({
    trigger,
    footer,
    presetId,
    onSelect
  }: {
    trigger: ReactElement
    footer?: ReactNode
    presetId?: string
    onSelect: (value?: string) => Promise<boolean>
  }) => (
    <div data-testid={`mock-local-model-selector-${presetId ?? 'unknown'}`}>
      {trigger}
      {footer ? <div data-testid={`mock-local-model-footer-${presetId ?? 'unknown'}`}>{footer}</div> : null}
      <button
        type="button"
        data-testid={`pick-gateway-model-${presetId ?? 'unknown'}`}
        onClick={() => void onSelect('gateway-model:provider-1::gpt-5')}>
        pick-gateway
      </button>
      <button
        type="button"
        data-testid={`pick-malformed-gateway-${presetId ?? 'unknown'}`}
        onClick={() => void onSelect('gateway-model:provider-1:gpt-5')}>
        pick-malformed
      </button>
      <button
        type="button"
        data-testid={`pick-cursor-auto-${presetId ?? 'unknown'}`}
        onClick={() => void onSelect('auto')}>
        pick-auto
      </button>
    </div>
  )
}))

describe('SubagentDelegationSection', () => {
  beforeEach(() => {
    mocks.selectionCalls = []
    mocks.agents = [
      {
        id: 'opencode-id',
        type: 'local',
        name: 'OpenCode',
        localRuntime: { enabled: true, presetId: 'opencode' },
        configuration: { avatar: 'cherry-ip:sprout' }
      },
      {
        id: 'antigravity-id',
        type: 'local',
        name: 'Google Antigravity',
        localRuntime: { enabled: true, presetId: 'antigravity-acp' },
        configuration: {}
      },
      {
        id: 'cursor-id',
        type: 'local',
        name: 'Cursor',
        localRuntime: { enabled: true, presetId: 'cursor' },
        configuration: {}
      },
      {
        id: 'cherry-agent-id',
        type: 'agent',
        name: 'Reviewer',
        configuration: {}
      }
    ]
    mocks.selectionByPreset = {
      opencode: {
        models: [{ id: 'gateway-model:provider-1::gpt-5', name: 'GPT-5', source: 'gateway', group: 'OpenAI' }]
      },
      'antigravity-acp': {
        models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', source: 'native' }],
        sourceRestrictions: { gateway: '暂未适配此智能体的服务商模型。' }
      },
      cursor: {
        models: [
          { id: 'auto', name: 'Auto', source: 'native' },
          { id: 'claude-4.5-sonnet', name: 'Claude 4.5 Sonnet', source: 'native' }
        ]
      }
    }
  })

  it('renders agent entity icons without raw avatar keys and requests session-scoped model selection', () => {
    const onChange = vi.fn()
    render(
      <SubagentDelegationSection
        value={{ members: [{ agentId: 'antigravity-id' }] }}
        excludeAgentId="main-id"
        onChange={onChange}
      />
    )

    expect(screen.getByTestId('mock-agent-icon-opencode-id')).toHaveAttribute('data-preset', 'opencode')
    expect(screen.queryByText('cherry-ip:sprout')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'library.config.agent.subagents.model_aria:Google Antigravity' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('combobox', { name: 'library.config.agent.subagents.effort_aria:Google Antigravity' })
    ).toBeInTheDocument()
    expect(mocks.selectionCalls).toContainEqual({ presetId: 'antigravity-acp', scope: 'session' })
  })

  it('emits valid UniqueModelId gateway selection, rejects single-colon IDs, and preserves explicit Cursor auto override', () => {
    const onChange = vi.fn()
    render(
      <SubagentDelegationSection
        value={{
          members: [
            { agentId: 'antigravity-id' },
            { agentId: 'opencode-id' },
            { agentId: 'cursor-id', localModel: { kind: 'native', modelId: 'claude-4.5-sonnet' } },
            { agentId: 'cherry-agent-id' }
          ]
        }}
        excludeAgentId="main-id"
        onChange={onChange}
      />
    )

    expect(screen.getByTestId('mock-local-model-footer-antigravity-acp')).toHaveTextContent(
      '暂未适配此智能体的服务商模型。'
    )
    expect(screen.queryByTestId('mock-local-model-footer-opencode')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('pick-gateway-model-opencode'))
    expect(onChange).toHaveBeenLastCalledWith({
      members: [
        { agentId: 'antigravity-id' },
        { agentId: 'opencode-id', localModel: { kind: 'cherry', modelId: 'provider-1::gpt-5' } },
        { agentId: 'cursor-id', localModel: { kind: 'native', modelId: 'claude-4.5-sonnet' } },
        { agentId: 'cherry-agent-id' }
      ]
    })

    fireEvent.click(screen.getByTestId('pick-malformed-gateway-opencode'))
    expect(onChange).toHaveBeenLastCalledWith({
      members: [
        { agentId: 'antigravity-id' },
        { agentId: 'opencode-id' },
        { agentId: 'cursor-id', localModel: { kind: 'native', modelId: 'claude-4.5-sonnet' } },
        { agentId: 'cherry-agent-id' }
      ]
    })

    fireEvent.click(screen.getByTestId('pick-cursor-auto-cursor'))
    expect(onChange).toHaveBeenLastCalledWith({
      members: [
        { agentId: 'antigravity-id' },
        { agentId: 'opencode-id' },
        { agentId: 'cursor-id', localModel: { kind: 'native', modelId: 'auto' } },
        { agentId: 'cherry-agent-id' }
      ]
    })

    fireEvent.click(screen.getByTestId('pick-valid-builtin-model'))
    expect(onChange).toHaveBeenLastCalledWith({
      members: [
        { agentId: 'antigravity-id' },
        { agentId: 'opencode-id' },
        { agentId: 'cursor-id', localModel: { kind: 'native', modelId: 'claude-4.5-sonnet' } },
        { agentId: 'cherry-agent-id', model: 'provider-1::gpt-5' }
      ]
    })

    fireEvent.click(screen.getByTestId('pick-invalid-builtin-model'))
    expect(onChange).toHaveBeenLastCalledWith({
      members: [
        { agentId: 'antigravity-id' },
        { agentId: 'opencode-id' },
        { agentId: 'cursor-id', localModel: { kind: 'native', modelId: 'claude-4.5-sonnet' } },
        { agentId: 'cherry-agent-id' }
      ]
    })
  })

  it('clears defaultAgentId when toggling off the selected default while keeping both members checked', () => {
    const onChange = vi.fn()
    render(
      <SubagentDelegationSection
        value={{
          members: [{ agentId: 'antigravity-id' }, { agentId: 'opencode-id' }],
          defaultAgentId: 'opencode-id'
        }}
        excludeAgentId="main-id"
        onChange={onChange}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'library.config.agent.subagents.default_badge' }))
    expect(onChange).toHaveBeenCalledWith({
      members: [{ agentId: 'antigravity-id' }, { agentId: 'opencode-id' }]
    })
  })

  it('shows configured-but-disabled or missing subagent members so users can uncheck and remove them', () => {
    mocks.agents.push({
      id: 'disabled-codex-id',
      type: 'local',
      name: 'Codex Disabled',
      localRuntime: { enabled: false, presetId: 'codex' },
      configuration: {}
    })
    const onChange = vi.fn()
    render(
      <SubagentDelegationSection
        value={{
          members: [{ agentId: 'opencode-id' }, { agentId: 'disabled-codex-id' }, { agentId: 'trashed-agent-id' }]
        }}
        excludeAgentId="main-id"
        onChange={onChange}
      />
    )

    expect(screen.getByText('Codex Disabled')).toBeInTheDocument()
    expect(screen.getByText('trashed-agent-id')).toBeInTheDocument()
    expect(screen.getAllByText('common.disabled')).toHaveLength(2)

    fireEvent.click(screen.getByLabelText(/Codex Disabled/))
    expect(onChange).toHaveBeenLastCalledWith({
      members: [{ agentId: 'opencode-id' }, { agentId: 'trashed-agent-id' }]
    })
  })
})
