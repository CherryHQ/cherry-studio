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
      {value.state.inFlightHandoff ? (
        <div
          data-testid="inflight-handoff-anchor"
          data-message-id={value.state.inFlightHandoff.messageId}
          data-mode={value.state.inFlightHandoff.handoff.mode}
          data-from={value.state.inFlightHandoff.handoff.fromAgent?.name}
          data-to={value.state.inFlightHandoff.handoff.toAgent?.name}
          data-delta={value.state.inFlightHandoff.handoff.deltaMessageCount ?? ''}
        />
      ) : null}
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
    state: { afterMessages: params.afterMessages, inFlightHandoff: params.inFlightHandoff },
    actions: {},
    meta: {}
  })
}))

vi.mock('../messages/AgentPendingAttachments', () => ({
  AgentPendingAttachments: () => <div data-testid="agent-pending-attachments" />
}))

vi.mock('@renderer/components/chat/messages/frame/ContextHandoffDivider', () => ({
  ContextHandoffDivider: ({ state, mode, fromAgent, toAgent, deltaMessageCount, onCancel }: any) => (
    <div
      data-testid="pending-handoff-divider"
      data-state={state}
      data-mode={mode}
      data-from={fromAgent?.name}
      data-to={toAgent?.name}
      data-delta={deltaMessageCount ?? ''}>
      {onCancel ? (
        <button type="button" data-testid="cancel-pending-handoff" onClick={onCancel}>
          cancel
        </button>
      ) : null}
    </div>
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

  it('anchors a matching in-flight handoff onto the triggering user message before data-handoff persists', async () => {
    const fromAgent = { id: 'agent-a', name: 'Agent A' }
    const toAgent = { id: 'agent-b', name: 'Agent B' }
    requestSpy.mockResolvedValue({ kind: 'full', fromAgent, toAgent })

    const messages = [
      { id: 'u1', role: 'user' as const, parts: [{ type: 'text' as const, text: 'earlier' }] },
      {
        id: 'r1',
        role: 'assistant' as const,
        parts: [{ type: 'text' as const, text: 'earlier reply' }],
        metadata: { status: 'success' as const, parentId: 'u1', messageSnapshot: fromAgent }
      },
      {
        id: 'u2',
        role: 'user' as const,
        parts: [{ type: 'text' as const, text: 'check this plan' }],
        metadata: { parentId: 'r1' }
      },
      {
        id: 'r2',
        role: 'assistant' as const,
        parts: [],
        metadata: { status: 'pending' as const, parentId: 'u2', messageSnapshot: toAgent }
      }
    ]

    const { rerender } = render(
      <AgentSessionMessages
        agentId="agent-b"
        sessionId="session-1"
        messages={messages}
        partsByMessageId={{ u2: [{ type: 'text', text: 'check this plan' }], r2: [] }}
        isLoading={false}
      />
    )

    const anchor = await screen.findByTestId('inflight-handoff-anchor')
    expect(anchor).toHaveAttribute('data-message-id', 'u2')
    expect(anchor).toHaveAttribute('data-mode', 'full')
    expect(anchor).toHaveAttribute('data-from', 'Agent A')
    expect(anchor).toHaveAttribute('data-to', 'Agent B')
    expect(screen.queryByTestId('pending-handoff-divider')).not.toBeInTheDocument()

    // Once data-handoff persists on the user message, the optimistic anchor yields without re-showing afterMessages.
    rerender(
      <AgentSessionMessages
        agentId="agent-b"
        sessionId="session-1"
        messages={messages}
        partsByMessageId={{
          u2: [
            { type: 'text', text: 'check this plan' },
            createContextHandoffPart({ mode: 'full', fromAgent, toAgent })
          ],
          r2: []
        }}
        isLoading={false}
      />
    )

    expect(screen.queryByTestId('inflight-handoff-anchor')).not.toBeInTheDocument()
    expect(screen.queryByTestId('pending-handoff-divider')).not.toBeInTheDocument()
  })

  it('keeps the pending divider in afterMessages when switching to a third agent while a reply is pending', async () => {
    const fromAgent = { id: 'agent-a', name: 'Agent A' }
    const runningAgent = { id: 'agent-b', name: 'Agent B' }
    const nextAgent = { id: 'agent-c', name: 'Agent C' }
    sessionMock.value = { id: 'session-1', agentId: 'agent-c', name: 'Session', createdAt: '', updatedAt: '' }
    requestSpy.mockResolvedValue({ kind: 'delta', fromAgent, toAgent: nextAgent, deltaMessageCount: 2 })

    render(
      <AgentSessionMessages
        agentId="agent-c"
        sessionId="session-1"
        messages={[
          { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'check this plan' }] },
          {
            id: 'r2',
            role: 'assistant',
            parts: [],
            metadata: { status: 'pending', parentId: 'u2', messageSnapshot: runningAgent }
          }
        ]}
        partsByMessageId={{ u2: [{ type: 'text', text: 'check this plan' }], r2: [] }}
        isLoading={false}
      />
    )

    const divider = await screen.findByTestId('pending-handoff-divider')
    expect(divider).toHaveAttribute('data-state', 'pending')
    expect(divider).toHaveAttribute('data-to', 'Agent C')
    expect(screen.queryByTestId('inflight-handoff-anchor')).not.toBeInTheDocument()
  })

  it('keeps the in-flight handoff anchored to the turn input when a steered user message follows the pending reply', async () => {
    const fromAgent = { id: 'agent-a', name: 'Agent A' }
    const toAgent = { id: 'agent-b', name: 'Agent B' }
    requestSpy.mockResolvedValue({ kind: 'full', fromAgent, toAgent })

    render(
      <AgentSessionMessages
        agentId="agent-b"
        sessionId="session-1"
        messages={[
          { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'initial turn' }] },
          {
            id: 'r2',
            role: 'assistant',
            parts: [],
            metadata: { status: 'pending', parentId: 'u2', messageSnapshot: toAgent }
          },
          {
            id: 'u3',
            role: 'user',
            parts: [{ type: 'text', text: 'steer note' }],
            timeline: { pos: 1, replyId: 'r2' }
          }
        ]}
        partsByMessageId={{
          u2: [{ type: 'text', text: 'initial turn' }],
          r2: [],
          u3: [{ type: 'text', text: 'steer note' }]
        }}
        isLoading={false}
      />
    )

    const anchor = await screen.findByTestId('inflight-handoff-anchor')
    expect(anchor).toHaveAttribute('data-message-id', 'u2')
    expect(screen.queryByTestId('pending-handoff-divider')).not.toBeInTheDocument()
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

  it('previews a deferred pendingHandoffAgentId via targetAgentId and wires divider cancel', async () => {
    const onCancelPendingHandoff = vi.fn()
    sessionMock.value = { id: 'session-1', agentId: 'agent-a', name: 'Session', createdAt: '', updatedAt: '' }
    requestSpy.mockResolvedValue({
      kind: 'full',
      fromAgent: { id: 'agent-a', name: 'Agent A' },
      toAgent: { id: 'agent-b', name: 'Agent B' }
    })

    render(
      <AgentSessionMessages
        agentId="agent-a"
        sessionId="session-1"
        messages={[
          { id: 'msg-1', role: 'user', parts: [{ type: 'text', text: 'hi' }], metadata: { status: 'success' } }
        ]}
        partsByMessageId={{ 'msg-1': [{ type: 'text', text: 'hi' }] }}
        isLoading={false}
        pendingHandoffAgentId="agent-b"
        onCancelPendingHandoff={onCancelPendingHandoff}
      />
    )

    await waitFor(() =>
      expect(requestSpy).toHaveBeenCalledWith('ai.agent.session.get_transition_preview', {
        sessionId: 'session-1',
        branchHeadId: 'msg-1',
        targetAgentId: 'agent-b'
      })
    )
    const divider = await screen.findByTestId('pending-handoff-divider')
    expect(divider).toHaveAttribute('data-mode', 'full')
    expect(divider).toHaveAttribute('data-to', 'Agent B')

    screen.getByTestId('cancel-pending-handoff').click()
    expect(onCancelPendingHandoff).toHaveBeenCalledWith('agent-a')
  })
})
