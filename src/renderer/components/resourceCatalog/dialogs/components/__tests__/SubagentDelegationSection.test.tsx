import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { SubagentDelegationSection } from '../SubagentDelegationSection'

const mocks = vi.hoisted(() => ({
  agents: [] as Array<Record<string, unknown>>,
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
vi.mock('@renderer/hooks/agent/useLocalAgentModelSelection', () => ({
  useLocalAgentModelSelection: (config?: { presetId?: string }) => {
    const entry = (config?.presetId && mocks.selectionByPreset[config.presetId]) || { models: [] }
    return {
      models: entry.models,
      value: entry.value,
      sourceRestrictions: entry.sourceRestrictions,
      followCliLabel: 'local_agents.follow_cli',
      gatewayLoading: false
    }
  }
}))
vi.mock('@renderer/hooks/useModel', () => ({
  useModelById: () => ({ model: undefined })
}))
vi.mock('@renderer/hooks/useProvider', () => ({
  useProviderById: () => ({ provider: undefined })
}))
vi.mock('@renderer/components/ModelSelector', () => ({
  ModelSelector: ({ trigger }: { trigger: ReactElement }) => trigger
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
        onClick={() => void onSelect('gateway-model:provider-1:gpt-5')}>
        pick-gateway
      </button>
    </div>
  )
}))

describe('SubagentDelegationSection', () => {
  beforeEach(() => {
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
      }
    ]
    mocks.selectionByPreset = {
      opencode: {
        models: [{ id: 'gateway-model:provider-1:gpt-5', name: 'GPT-5', source: 'gateway', group: 'OpenAI' }]
      },
      'antigravity-acp': {
        models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', source: 'native' }],
        sourceRestrictions: { gateway: '暂未适配此智能体的服务商模型。' }
      }
    }
  })

  it('renders agent entity icons without raw avatar keys and omits any role input when checked', () => {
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
  })

  it('surfaces gateway restriction footer for non-gateway local subagents and emits cherry gateway selection', () => {
    const onChange = vi.fn()
    render(
      <SubagentDelegationSection
        value={{ members: [{ agentId: 'antigravity-id' }, { agentId: 'opencode-id' }] }}
        excludeAgentId="main-id"
        onChange={onChange}
      />
    )

    expect(screen.getByTestId('mock-local-model-footer-antigravity-acp')).toHaveTextContent(
      '暂未适配此智能体的服务商模型。'
    )
    expect(screen.queryByTestId('mock-local-model-footer-opencode')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('pick-gateway-model-opencode'))
    expect(onChange).toHaveBeenCalledWith({
      members: [
        { agentId: 'antigravity-id' },
        { agentId: 'opencode-id', localModel: { kind: 'cherry', modelId: 'provider-1:gpt-5' } }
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
})
