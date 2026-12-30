import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

import type { MessageListItem } from '../../types'
import { AgentSessionDeliveryFailureNotice } from '../AgentSessionDeliveryFailureNotice'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() }
}))

vi.mock('@shared/ai/agentSessionTopic', () => ({
  extractAgentSessionId: (topicId: string) => topicId.replace('agent-session:', '')
}))

function createMessage(delivery: MessageListItem['delivery']): MessageListItem {
  return {
    id: 'message-1',
    role: 'user',
    topicId: 'agent-session:session-b',
    createdAt: new Date().toISOString(),
    status: 'success',
    delivery
  }
}

describe('AgentSessionDeliveryFailureNotice', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders nothing when the delivery did not fail', () => {
    const { container } = render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'a', sessionId: 'session-a' },
          receiver: { agentId: 'b', sessionId: 'session-b' },
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: null,
          error: null,
          statusAt: new Date().toISOString(),
          status: 'accepted',
          inReplyTo: null,
          turnRef: null
        })}
      />
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('shows a readable reason and retries a failed delivery', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue(true)
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'a', sessionId: 'session-a' },
          receiver: { agentId: 'b', sessionId: 'session-b' },
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: 'failed',
          error: { code: 'TARGET_UNAVAILABLE', message: 'raw' },
          statusAt: new Date().toISOString(),
          status: 'failed',
          inReplyTo: null,
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('agent.session_delivery.failed.message')).toBeInTheDocument()
    expect(screen.getByText('agent.session_delivery.error.target_unavailable')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'agent.session_delivery.retry' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('ai.agent.delivery.retry', {
        sessionId: 'session-b',
        messageId: 'message-1'
      })
    )
  })

  it('reports a completion result failure without offering a retry from the sender', () => {
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'b', sessionId: 'session-b' },
          receiver: { agentId: 'a', sessionId: 'session-a' },
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: 'failed',
          error: { code: 'TARGET_UNAVAILABLE', message: 'raw' },
          statusAt: new Date().toISOString(),
          status: 'accepted',
          inReplyTo: 'request-1',
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'agent.session_delivery.retry' })).not.toBeInTheDocument()
    expect(ipcApi.request).not.toHaveBeenCalled()
  })

  it('retries a legacy failed result row whose primary error is a proven pre-admission dispatch failure', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue(true)
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'b', sessionId: 'session-b' },
          receiver: { agentId: 'a', sessionId: 'session-a' },
          replyPolicy: 'none',
          sourceMessageId: 'assistant-1',
          outcome: 'failed',
          error: { code: 'TARGET_UNAVAILABLE', message: 'raw' },
          admittedBeforeFailure: false,
          statusAt: new Date().toISOString(),
          status: 'failed',
          inReplyTo: 'request-1',
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'agent.session_delivery.retry' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('ai.agent.delivery.retry', {
        sessionId: 'session-b',
        messageId: 'message-1'
      })
    )
  })

  it('offers retry for a result row whose sender dispatch failed before admission', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue(true)
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'b', sessionId: 'session-b' },
          receiver: { agentId: 'a', sessionId: 'session-a' },
          replyPolicy: 'none',
          sourceMessageId: 'assistant-1',
          outcome: 'success',
          error: null,
          dispatchFailure: { code: 'TARGET_UNAVAILABLE', message: 'raw dispatch', admittedBeforeFailure: false },
          statusAt: new Date().toISOString(),
          status: 'failed',
          inReplyTo: 'request-1',
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('agent.session_delivery.failed.message')).toBeInTheDocument()
    expect(screen.getByText('agent.session_delivery.error.target_unavailable')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'agent.session_delivery.retry' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('ai.agent.delivery.retry', {
        sessionId: 'session-b',
        messageId: 'message-1'
      })
    )
  })

  it('hides retry for a result row whose sender dispatch failed after admission', () => {
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'b', sessionId: 'session-b' },
          receiver: { agentId: 'a', sessionId: 'session-a' },
          replyPolicy: 'none',
          sourceMessageId: 'assistant-1',
          outcome: 'success',
          error: null,
          dispatchFailure: { code: 'TARGET_UNAVAILABLE', message: 'raw dispatch', admittedBeforeFailure: true },
          statusAt: new Date().toISOString(),
          status: 'failed',
          inReplyTo: 'request-1',
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('agent.session_delivery.error.generic')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'agent.session_delivery.retry' })).not.toBeInTheDocument()
    expect(ipcApi.request).not.toHaveBeenCalled()
  })

  it('hides retry for permanent failures the service refuses to requeue', () => {
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'a', sessionId: 'session-a' },
          receiver: { agentId: 'b', sessionId: 'session-b' },
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: 'failed',
          error: { code: 'DELIVERY_TURN_DELETED', message: 'turn deleted' },
          statusAt: new Date().toISOString(),
          status: 'failed',
          inReplyTo: null,
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'agent.session_delivery.retry' })).not.toBeInTheDocument()
    expect(ipcApi.request).not.toHaveBeenCalled()
  })

  it('hides retry for failures recorded after admission that the service refuses to requeue', () => {
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'a', sessionId: 'session-a' },
          receiver: { agentId: 'b', sessionId: 'session-b' },
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: 'failed',
          error: { code: 'TARGET_AGENT_DELETED', message: 'agent deleted' },
          admittedBeforeFailure: true,
          statusAt: new Date().toISOString(),
          status: 'failed',
          inReplyTo: null,
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'agent.session_delivery.retry' })).not.toBeInTheDocument()
    expect(ipcApi.request).not.toHaveBeenCalled()
  })

  it('headlines a post-admission failure as a run failure instead of a turn that never ran', () => {
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'a', sessionId: 'session-a' },
          receiver: { agentId: 'b', sessionId: 'session-b' },
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: 'failed',
          error: { code: 'TARGET_EXECUTION_FAILED', message: 'boom' },
          admittedBeforeFailure: true,
          statusAt: new Date().toISOString(),
          status: 'failed',
          inReplyTo: null,
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('agent.session_delivery.error.generic')).toBeInTheDocument()
    expect(screen.queryByText('agent.session_delivery.failed.message')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'agent.session_delivery.retry' })).not.toBeInTheDocument()
  })

  it('headlines a legacy post-admission failure without provenance as a run failure', () => {
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'a', sessionId: 'session-a' },
          receiver: { agentId: 'b', sessionId: 'session-b' },
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: 'failed',
          error: { code: 'TARGET_EXECUTION_FAILED', message: 'boom' },
          statusAt: new Date().toISOString(),
          status: 'failed',
          inReplyTo: null,
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('agent.session_delivery.error.generic')).toBeInTheDocument()
    expect(screen.queryByText('agent.session_delivery.failed.message')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'agent.session_delivery.retry' })).not.toBeInTheDocument()
  })

  it('headlines a legacy finalized result without an error as a run failure, not a turn that never ran', () => {
    // Production shape: recovery strands a non-durable assistant and marks it
    // terminal without a data-error part, so the finalized completion result
    // carries the assistant source id with `error: null` and no provenance.
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'b', sessionId: 'session-b' },
          receiver: { agentId: 'a', sessionId: 'session-a' },
          replyPolicy: 'none',
          sourceMessageId: 'assistant-1',
          outcome: 'failed',
          error: null,
          statusAt: new Date().toISOString(),
          status: 'accepted',
          inReplyTo: 'request-1',
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByText('agent.session_delivery.failed.message')).not.toBeInTheDocument()
    expect(screen.getAllByText('agent.session_delivery.error.generic').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'agent.session_delivery.retry' })).not.toBeInTheDocument()
  })

  it('headlines a legacy delegated timeout without provenance as a run failure and hides retry', () => {
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'b', sessionId: 'session-b' },
          receiver: { agentId: 'a', sessionId: 'session-a' },
          replyPolicy: 'none',
          sourceMessageId: 'assistant-1',
          outcome: 'failed',
          error: { code: 'TIMEOUT', message: 'Delegated task exceeded its ten-minute deadline' },
          statusAt: new Date().toISOString(),
          status: 'accepted',
          inReplyTo: 'request-1',
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('agent.session_delivery.error.generic')).toBeInTheDocument()
    expect(screen.queryByText('agent.session_delivery.failed.message')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'agent.session_delivery.retry' })).not.toBeInTheDocument()
  })

  it('hides retry once the failed attempt already produced a follow-up request', () => {
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'a', sessionId: 'session-a' },
          receiver: { agentId: 'b', sessionId: 'session-b' },
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: 'failed',
          error: { code: 'TARGET_UNAVAILABLE', message: 'raw' },
          retriedAsRequestId: 'request-2',
          statusAt: new Date().toISOString(),
          status: 'failed',
          inReplyTo: null,
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'agent.session_delivery.retry' })).not.toBeInTheDocument()
    expect(ipcApi.request).not.toHaveBeenCalled()
  })

  it('hides retry for a legacy interruption without pre-admission proof', () => {
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'a', sessionId: 'session-a' },
          receiver: { agentId: 'b', sessionId: 'session-b' },
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: 'interrupted',
          error: { code: 'TARGET_SESSION_DELETED', message: 'target deleted' },
          statusAt: new Date().toISOString(),
          status: 'failed',
          inReplyTo: null,
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'agent.session_delivery.retry' })).not.toBeInTheDocument()
    expect(ipcApi.request).not.toHaveBeenCalled()
  })

  it('still offers retry for a legacy failure whose code can only predate admission', () => {
    render(
      <AgentSessionDeliveryFailureNotice
        message={createMessage({
          version: 1,
          sender: { agentId: 'a', sessionId: 'session-a' },
          receiver: { agentId: 'b', sessionId: 'session-b' },
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: 'failed',
          error: { code: 'TARGET_UNAVAILABLE', message: 'raw' },
          statusAt: new Date().toISOString(),
          status: 'failed',
          inReplyTo: null,
          turnRef: null
        })}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'agent.session_delivery.retry' })).toBeInTheDocument()
  })
})
