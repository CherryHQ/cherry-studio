import { render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import { createContextHandoffPart } from '@shared/data/types/uiParts'

import AgentSessionMessages from '../components/AgentSessionMessages'

const sessionMock = vi.hoisted(() => ({
  value: { id: 'session-1', agentId: 'agent-b', name: 'Session', createdAt: '', updatedAt: '' } as any
}))

vi.mock('@renderer/hooks/agent/useSession', () => ({
  useSession: () => ({ session: sessionMock.value })
}))

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: () => ['none']
}))

vi.mock('@renderer/hooks/agent/useAgentSessionStreamTopic', () => ({
  useAgentSessionStreamTopic: () => 'agent-session:session-1'
}))

vi.mock('@renderer/services/aiTransport', () => ({
  messageProjectionService: {
    partsFor: () => ({ subscribe: () => () => {}, read: () => undefined }),
    ownsRowParts: () => false,
    readParts: (parts: unknown) => parts
  }
}))

vi.mock('@renderer/hooks/agent/ProjectionReaderProvider', () => ({
  ProjectionReaderProvider: ({ children }: { children: ReactNode }) => <>{children}</>
}))

vi.mock('@renderer/components/chat/messages/tools/agent', () => ({
  AskUserQuestionOptimisticInputProvider: ({ children }: { children: ReactNode }) => <>{children}</>
}))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  MessageListProvider: ({ value, children }: { value: any; children: ReactNode }) => (
    <div data-testid="message-list-provider">
      {value.state.afterMessages}
      {children}
    </div>
  )
}))

vi.mock('@renderer/components/chat/messages/MessageList', () => ({
  default: () => <div data-testid="message-list" />
}))

vi.mock('../messages/agentMessageListAdapter', () => ({
  useAgentMessageListProviderValue: (params: any) => ({
    state: { afterMessages: params.afterMessages },
    actions: {},
    meta: {}
  })
}))

vi.mock('../messages/AgentPendingAttachments', () => ({
  AgentPendingAttachments: () => <div data-testid="agent-pending-attachments" />
}))

vi.mock('@renderer/components/chat/messages/frame/ContextHandoffDivider', () => ({
  ContextHandoffDivider: ({ state, mode, fromAgent, toAgent, deltaMessageCount }: any) => (
    <div
      data-testid="pending-handoff-divider"
      data-state={state}
      data-mode={mode}
      data-from={fromAgent?.name}
      data-to={toAgent?.name}
      data-delta={deltaMessageCount ?? ''}
    />
  )
}))

describe('AgentSessionMessages pending handoff divider', () => {
  const requestSpy = vi.spyOn(ipcApi, 'request')

  beforeEach(() => {
    requestSpy.mockReset()
    sessionMock.value = { id: 'session-1', agentId: 'agent-b', name: 'Session', createdAt: '', updatedAt: '' }
  })

  it('mounts the pending ContextHandoffDivider in afterMessages when transition preview is non-none', async () => {
    requestSpy.mockResolvedValue({
      kind: 'delta',
      fromAgent: { id: 'agent-a', name: 'Agent A' },
      toAgent: { id: 'agent-b', name: 'Agent B' },
      deltaMessageCount: 3
    })

    render(
      <AgentSessionMessages
        agentId="agent-b"
        sessionId="session-1"
        messages={[
          { id: 'msg-1', role: 'user', parts: [{ type: 'text', text: 'hi' }], metadata: { status: 'success' } }
        ]}
        partsByMessageId={{ 'msg-1': [{ type: 'text', text: 'hi' }] }}
        isLoading={false}
      />
    )

    const divider = await screen.findByTestId('pending-handoff-divider')
    expect(divider).toHaveAttribute('data-state', 'pending')
    expect(divider).toHaveAttribute('data-mode', 'delta')
    expect(divider).toHaveAttribute('data-from', 'Agent A')
    expect(divider).toHaveAttribute('data-to', 'Agent B')
    expect(divider).toHaveAttribute('data-delta', '3')
  })

  it('removes only the matching preview when the running turn receives its handoff marker', async () => {
    const fromAgent = { id: 'agent-a', name: 'Agent A' }
    const toAgent = { id: 'agent-b', name: 'Agent B' }
    requestSpy.mockResolvedValue({ kind: 'native_reuse', fromAgent, toAgent })
    const messages = [
      { id: 'input', role: 'user' as const, parts: [] },
      { id: 'reply', role: 'assistant' as const, parts: [], metadata: { status: 'pending' as const } }
    ]
    const view = (source = fromAgent, target = toAgent) => (
      <AgentSessionMessages
        agentId="agent-b"
        sessionId="session-1"
        messages={messages}
        partsByMessageId={{
          input: [createContextHandoffPart({ mode: 'native_reuse', fromAgent: source, toAgent: target })]
        }}
        isLoading={false}
      />
    )

    const other = { id: 'agent-c', name: 'Agent C' }
    const { rerender } = render(view(fromAgent, other))
    expect(await screen.findByTestId('pending-handoff-divider')).toHaveAttribute('data-to', 'Agent B')

    rerender(view(other, toAgent))
    expect(screen.getByTestId('pending-handoff-divider')).toHaveAttribute('data-from', 'Agent A')

    rerender(view())
    expect(screen.queryByTestId('pending-handoff-divider')).not.toBeInTheDocument()
    expect(requestSpy).toHaveBeenCalledTimes(1)
  })

  it('does not mount the pending divider when transition preview returns kind none', async () => {
    requestSpy.mockResolvedValue({ kind: 'none' })

    render(
      <AgentSessionMessages
        agentId="agent-a"
        sessionId="session-1"
        messages={[
          { id: 'msg-1', role: 'user', parts: [{ type: 'text', text: 'hi' }], metadata: { status: 'success' } }
        ]}
        partsByMessageId={{ 'msg-1': [{ type: 'text', text: 'hi' }] }}
        isLoading={false}
      />
    )

    await waitFor(() =>
      expect(requestSpy).toHaveBeenCalledWith('ai.agent.session.get_transition_preview', {
        sessionId: 'session-1',
        branchHeadId: 'msg-1'
      })
    )
    expect(screen.queryByTestId('pending-handoff-divider')).not.toBeInTheDocument()
  })

  it('does not refetch transition preview when older paginated messages are prepended', async () => {
    requestSpy.mockResolvedValue({ kind: 'none' })

    const tail = {
      id: 'msg-2',
      role: 'assistant' as const,
      parts: [{ type: 'text' as const, text: 'latest' }],
      metadata: { status: 'success' as const }
    }
    const { rerender } = render(
      <AgentSessionMessages
        agentId="agent-a"
        sessionId="session-1"
        messages={[tail]}
        partsByMessageId={{ 'msg-2': [{ type: 'text', text: 'latest' }] }}
        isLoading={false}
        hasOlder
      />
    )

    await waitFor(() => expect(requestSpy).toHaveBeenCalledTimes(1))

    const older = {
      id: 'msg-1',
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'older' }],
      metadata: { status: 'success' as const }
    }
    rerender(
      <AgentSessionMessages
        agentId="agent-a"
        sessionId="session-1"
        messages={[older, tail]}
        partsByMessageId={{ 'msg-1': [{ type: 'text', text: 'older' }], 'msg-2': [{ type: 'text', text: 'latest' }] }}
        isLoading={false}
        hasOlder={false}
      />
    )

    expect(requestSpy).toHaveBeenCalledTimes(1)
  })
})
