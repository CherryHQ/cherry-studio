import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BackgroundShellProvider } from '@renderer/components/chat/messages/blocks/BackgroundShellContext'
import { MessagePartsScopeProvider } from '@renderer/components/chat/messages/blocks/MessagePartsContext'

import AgentSessionBackgroundTasks from '../AgentSessionBackgroundTasks'

const mocks = vi.hoisted(() => ({
  backgroundTasks: [] as Array<{ id: string; type: string; description: string; toolCallId?: string }>,
  taskEvents: {} as Record<string, Record<string, unknown>>,
  openAgentToolFlow: vi.fn()
}))

vi.mock('@renderer/components/HorizontalScrollContainer', () => ({
  default: ({ children }: { children: ReactNode }) => <div data-testid="horizontal-scroll">{children}</div>
}))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useMessageListActions: () => ({ openAgentToolFlow: mocks.openAgentToolFlow })
}))

vi.mock('@renderer/hooks/agent/useAgentSessionBackgroundTasks', () => ({
  useAgentSessionBackgroundTasks: () => mocks.backgroundTasks
}))

vi.mock('@renderer/hooks/agent/useAgentSessionTaskEvents', () => ({
  useAgentSessionTaskEvents: () => mocks.taskEvents
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => `${key}:${options?.count ?? ''}`
  })
}))

describe('AgentSessionBackgroundTasks', () => {
  beforeEach(() => {
    mocks.backgroundTasks = []
    mocks.taskEvents = {}
    mocks.openAgentToolFlow.mockReset()
  })

  it('keeps unlinked shells visible until their exact launch row arrives, across replacement snapshots', () => {
    mocks.backgroundTasks = [
      { id: 'worker', type: 'local_bash', description: 'pnpm test', toolCallId: 'launch' },
      { id: 'launch', type: 'local_bash', description: 'pnpm test' }
    ]
    const tree = (callId: string) => (
      <BackgroundShellProvider
        sessionId="session-1"
        messageIds={['old']}
        rows={{
          old: [{ type: 'tool-Bash', state: 'input-available', toolCallId: callId, input: { command: 'pnpm test' } }]
        }}>
        <AgentSessionBackgroundTasks sessionId="session-1" />
      </BackgroundShellProvider>
    )
    const { rerender } = render(tree('other'))
    expect(screen.getAllByText('pnpm test')).toHaveLength(2)
    expect(screen.queryByRole('button')).toBeNull()
    rerender(tree('launch'))
    expect(screen.getAllByText('pnpm test')).toHaveLength(1)
    mocks.backgroundTasks = []
    rerender(tree('launch'))
    expect(screen.queryByText('pnpm test')).toBeNull()
  })

  it('renders only the authoritative task level and opens a subagent from its launch receipt', () => {
    mocks.backgroundTasks = [
      { id: 'subagent-b', type: 'subagent', description: 'Current task B', toolCallId: 'tool-use-b' },
      { id: 'shell-b', type: 'local_bash', description: 'sleep 300' }
    ]
    mocks.taskEvents = {
      'subagent-a': {
        event: 'started',
        taskId: 'subagent-a',
        toolUseId: 'stale-tool-use-a',
        status: 'in_progress',
        title: 'Stale task A',
        taskType: 'subagent',
        isBackgrounded: true
      }
    }
    render(<AgentSessionBackgroundTasks sessionId="session-1" />)

    expect(screen.queryByText('Stale task A')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Current task B' }))

    expect(mocks.openAgentToolFlow).toHaveBeenCalledWith({
      toolCallId: 'tool-use-b',
      title: 'Current task B'
    })
  })

  it('does not duplicate subagents already shown in the message footer, retaining unanchored work', () => {
    mocks.backgroundTasks = [
      { id: 'child', type: 'subagent', description: 'Review database', toolCallId: 'spawn' },
      { id: 'other', type: 'subagent', description: 'Other reply task', toolCallId: 'other-spawn' },
      { id: 'shell', type: 'local_bash', description: 'Background shell' }
    ]
    render(
      <MessagePartsScopeProvider
        messageId="reply"
        parts={[{ type: 'tool-Agent', toolCallId: 'spawn', state: 'input-available', input: {} }]}>
        <AgentSessionBackgroundTasks sessionId="session-1" />
      </MessagePartsScopeProvider>
    )
    expect(screen.queryByText('Review database')).toBeNull()
    expect(screen.getByRole('button', { name: 'Other reply task' })).toBeVisible()
    expect(screen.getByText('Background shell')).toBeVisible()
  })

  it('deduplicates local_agent tasks anchored via canonicalTool.sessionId or data-agent-task-event', () => {
    mocks.backgroundTasks = [
      { id: 'local-session-1', type: 'local_agent', description: 'HTML Page Writer 2', toolCallId: 'diff-call-id' },
      { id: 'local-session-2', type: 'local_agent', description: 'Event Anchored Writer' },
      { id: 'local-session-3', type: 'local_agent', description: 'Unanchored Background Task', toolCallId: 'call-3' }
    ]
    render(
      <MessagePartsScopeProvider
        messageId="reply"
        parts={[
          {
            type: 'dynamic-tool',
            toolCallId: 'call-1',
            toolName: 'invoke_subagent',
            state: 'output-available',
            input: {},
            callProviderMetadata: {
              cherry: {
                canonicalTool: {
                  kind: 'subagent',
                  sessionId: 'local-session-1',
                  subagentType: 'self'
                }
              }
            }
          } as never,
          {
            type: 'data-agent-task-event',
            data: {
              event: 'started',
              taskId: 'local-session-2',
              toolUseId: 'call-2',
              status: 'in_progress'
            }
          } as never
        ]}>
        <AgentSessionBackgroundTasks sessionId="session-1" />
      </MessagePartsScopeProvider>
    )

    expect(screen.queryByText('HTML Page Writer 2')).toBeNull()
    expect(screen.queryByText('Event Anchored Writer')).toBeNull()
    expect(screen.getByRole('button', { name: 'Unanchored Background Task' })).toBeVisible()
  })
})
