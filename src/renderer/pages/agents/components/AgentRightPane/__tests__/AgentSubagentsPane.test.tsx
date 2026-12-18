import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { AgentDelegationListItem } from '@shared/ai/agentSessionDelivery'

import { AgentSubagentsList } from '../AgentSubagentsPane'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/hooks/useModel', () => ({
  useModelById: (id: string | null | undefined) => ({
    model: id ? { id, name: id.split('::')[1] ?? id } : undefined
  })
}))
vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgents: () => ({
    agents: [
      {
        id: 'sub-agent-1',
        type: 'local',
        name: 'Google Antigravity',
        localRuntime: { enabled: true, presetId: 'antigravity-acp' }
      }
    ]
  })
}))
vi.mock('@renderer/hooks/agent/useAgentSessionContextUsage', () => ({
  useAgentSessionContextUsage: (sessionId?: string) =>
    sessionId === 'child-done'
      ? { usage: { used: { tokens: 23_900 } }, maxTokens: 100_000, percentage: 24, status: 'confirmed' }
      : { usage: null, maxTokens: null, percentage: null, status: null }
}))
vi.mock('@renderer/components/chat/resourceList/base', () => ({
  renderAgentEntityIcon: (_iconType: string, agent?: { id?: string }) => (
    <span data-testid={`mock-delegated-logo-${agent?.id ?? 'unknown'}`} />
  )
}))

function makeItem(overrides: Partial<AgentDelegationListItem> = {}): AgentDelegationListItem {
  return {
    requestId: 'req-1',
    originSessionId: 'origin-1',
    targetSessionId: 'child-1',
    agentId: 'sub-agent-1',
    agentName: 'Google Antigravity',
    sessionName: 'Inspect code',
    workspacePath: '/tmp/work',
    terminal: true,
    approvals: [],
    createdAt: '2026-12-17T10:00:00.000Z',
    delivery: {
      version: 1,
      delegation: true,
      sender: { agentId: 'main', sessionId: 'origin-1' },
      receiver: { agentId: 'sub-agent-1', sessionId: 'child-1' },
      replyPolicy: 'completion',
      sourceMessageId: null,
      outcome: 'success',
      error: null,
      statusAt: '2026-12-17T10:01:00.000Z',
      status: 'consumed',
      inReplyTo: null,
      turnRef: null
    },
    ...overrides
  }
}

describe('AgentSubagentsList', () => {
  it('sorts active items first, renders model and effort metadata, and notifies onSelect on click', () => {
    const onSelect = vi.fn()
    const completed = makeItem({
      requestId: 'req-done',
      targetSessionId: 'child-done',
      sessionName: 'Completed blueprint',
      createdAt: '2026-12-17T10:05:00.000Z',
      localModel: { kind: 'native', modelId: 'google/gemini-3-pro' }
    })
    const active = makeItem({
      requestId: 'req-active',
      targetSessionId: 'child-active',
      sessionName: 'Reviewing permissions',
      terminal: false,
      createdAt: '2026-12-17T10:00:00.000Z',
      reviewingApprovals: [{ approvalId: 'app-1', toolName: 'Bash' }],
      localModel: { kind: 'cherry', modelId: 'gateway::Claude Haiku 4.5' },
      delivery: {
        ...makeItem().delivery,
        status: 'delivering',
        outcome: null,
        reasoningEffort: 'high'
      }
    })

    render(<AgentSubagentsList delegations={[completed, active]} onSelect={onSelect} />)

    const rows = screen.getAllByTestId('right-pane-subagent-item')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('Reviewing permissions')
    expect(rows[0]).toHaveTextContent('agent.delegation.reviewing_permission')
    expect(rows[0]).toHaveTextContent('Claude Haiku 4.5')
    expect(
      screen.getByTitle('Google Antigravity · Claude Haiku 4.5 · assistants.settings.reasoning_effort.high')
    ).toBeInTheDocument()
    expect(rows[1]).toHaveTextContent('Completed blueprint')
    expect(rows[1]).toHaveTextContent('23.9%')
    expect(rows[1]).toHaveTextContent('gemini-3-pro')
    expect(screen.getAllByTestId('subagent-agent-logo')).toHaveLength(2)

    fireEvent.click(rows[0])
    expect(onSelect).toHaveBeenCalledWith(active)
  })

  it('invokes cancel without triggering onSelect', () => {
    const onSelect = vi.fn()
    const onCancel = vi.fn()
    const running = makeItem({
      requestId: 'req-running',
      targetSessionId: 'child-running',
      sessionName: 'Running task',
      terminal: false,
      delivery: {
        ...makeItem().delivery,
        status: 'delivering',
        outcome: null
      }
    })

    render(<AgentSubagentsList delegations={[running]} onSelect={onSelect} onCancel={onCancel} />)

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onCancel).toHaveBeenCalledWith(running)
    expect(onSelect).not.toHaveBeenCalled()
  })
})
