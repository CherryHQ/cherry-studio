import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        'agent.session_delivery.status.accepted': 'Accepted',
        'agent.session_delivery.status.failed': 'Failed',
        'message.tools.sessionCreate.untitled': 'Untitled session',
        'message.tools.sessionSend.sent': 'Sent to',
        'message.tools.sessionSend.to': 'To',
        'message.tools.cancelled': 'Cancelled',
        'message.tools.error': 'Error'
      })[key] ?? key
  })
}))

const liveMocks = vi.hoisted(() => ({
  live: vi.fn()
}))

vi.mock('../useLiveSessionDelivery', () => ({
  useLiveSessionDelivery: liveMocks.live
}))

import { SessionSendTool } from '../SessionSendTool'

function Harness(props: Parameters<typeof SessionSendTool>[0]) {
  const presentation = SessionSendTool(props)
  return (
    <>
      {presentation.header}
      {presentation.renderBody?.()}
    </>
  )
}

function acceptedOutput(requestId: string) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          requestId,
          status: 'accepted',
          delivery: {
            sender: { agentId: 'agent-a', sessionId: 'session-1' },
            receiver: { agentId: 'agent-builder', sessionId: 'session-build' },
            receiverSnapshot: { agentName: 'Builder', sessionName: 'Build session' }
          }
        })
      }
    ]
  }
}

function failedLive(requestId = 'request-1', overrides: Record<string, unknown> = {}) {
  return {
    requestId,
    originSessionId: 'session-1',
    sessionId: 'session-build',
    terminal: true,
    delivery: {
      version: 1,
      sender: { agentId: 'agent-a', sessionId: 'session-1' },
      receiver: { agentId: 'agent-builder', sessionId: 'session-build' },
      replyPolicy: 'none',
      sourceMessageId: null,
      outcome: 'failed',
      error: { code: 'TARGET_UNAVAILABLE', message: 'Target agent has no default model configured' },
      statusAt: new Date().toISOString(),
      status: 'failed',
      inReplyTo: null,
      turnRef: null,
      ...overrides
    }
  }
}

describe('SessionSendTool', () => {
  beforeEach(() => {
    liveMocks.live.mockReset()
    liveMocks.live.mockReturnValue({ live: undefined, isMissing: false, error: undefined, refetch: vi.fn() })
  })

  it('identifies the target session', () => {
    render(
      <Harness
        input={{ target_session_id: 'session-build', message: 'Implement the reviewed plan.' }}
        output={{
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                status: 'accepted',
                delivery: {
                  receiver: { agentId: 'agent-builder', sessionId: 'session-build' },
                  receiverSnapshot: { agentName: 'Builder', sessionName: 'Build session' }
                }
              })
            }
          ]
        }}
      />
    )

    expect(screen.getByText('Builder / Build session')).toBeInTheDocument()
    expect(screen.getByText('Implement the reviewed plan.')).toBeInTheDocument()
    expect(screen.getByText('Accepted')).toBeInTheDocument()
  })

  it('uses the localized untitled label for a successful send to an untitled session', () => {
    const sessionId = 'fa7ce610-ec14-41e0-bdb6-a90dc8f1d131'
    render(
      <Harness
        input={{ target_session_id: sessionId }}
        output={{
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                delivery: {
                  status: 'accepted',
                  receiver: { agentId: 'qa-receiver-agent', sessionId },
                  receiverSnapshot: { agentName: 'QA receiver', sessionName: '' }
                }
              })
            }
          ]
        }}
      />
    )

    expect(screen.getByText(/^QA receiver \//)).toHaveTextContent(/^QA receiver \/ Untitled session$/)
  })

  it.each([
    ['failed', 'agent.session_delivery.execution_failed'],
    ['interrupted', 'agent.session_delivery.execution_interrupted']
  ])('distinguishes a consumed delivery from a %s execution', (outcome, label) => {
    render(
      <Harness
        input={{ message: 'Run checks' }}
        output={{
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                status: 'accepted',
                delivery: {
                  status: 'consumed',
                  outcome,
                  replyPolicy: 'none',
                  senderSnapshot: { agentName: 'Planner', sessionName: 'Design' },
                  receiver: { sessionId: 'builder' }
                }
              })
            }
          ]
        }}
      />
    )
    expect(screen.getByText('agent.session_delivery.status.consumed')).toBeInTheDocument()
    expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.getByText('Planner / Design')).toBeInTheDocument()
    expect(screen.getByText('builder')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('keeps a rejected delivery visible without a success claim or a message editor', () => {
    render(
      <Harness
        input={{ target_session_id: 'builder' }}
        output={{ content: [{ type: 'text', text: JSON.stringify({ ok: true, status: 'failed' }) }] }}
      />
    )
    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.queryByText('Sent to')).toBeNull()
    expect(screen.getByText('builder')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it.each([
    { props: { hasError: true, status: 'error' as const }, label: 'Error' },
    { props: { status: 'cancelled' as const }, label: 'Cancelled' }
  ])('does not claim a failed or cancelled send succeeded', ({ props, label }) => {
    render(<Harness {...props} input={{ message: 'Implement it.' }} />)

    expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.queryByText('Sent to')).toBeNull()
  })

  it('shows the live failure once the delivery is rejected after accept', async () => {
    liveMocks.live.mockReturnValue({
      live: failedLive(),
      isMissing: false,
      error: undefined,
      refetch: vi.fn()
    })
    render(
      <Harness
        input={{ target_session_id: 'session-build', message: 'Implement it.' }}
        output={{
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                requestId: 'request-1',
                status: 'accepted',
                delivery: {
                  sender: { agentId: 'agent-a', sessionId: 'session-1' },
                  receiver: { agentId: 'agent-builder', sessionId: 'session-build' },
                  receiverSnapshot: { agentName: 'Builder', sessionName: 'Build session' }
                }
              })
            }
          ]
        }}
      />
    )

    await waitFor(() => expect(screen.getByText('Failed')).toBeInTheDocument())
    expect(screen.getByText('Error')).toBeInTheDocument()
    expect(screen.getByText('Target agent has no default model configured')).toBeInTheDocument()
    expect(liveMocks.live).toHaveBeenCalledWith('session-1', 'request-1')
  })

  it('labels a consumed row with a failed outcome as failed', async () => {
    liveMocks.live.mockReturnValue({
      live: {
        ...failedLive(),
        delivery: {
          ...(failedLive().delivery as Record<string, unknown>),
          status: 'consumed',
          inReplyTo: 'request-1',
          error: { code: 'TARGET_UNAVAILABLE', message: 'Target agent has no default model configured' }
        }
      },
      isMissing: false,
      error: undefined,
      refetch: vi.fn()
    })
    render(
      <Harness
        input={{ target_session_id: 'session-build', message: 'Implement it.' }}
        output={acceptedOutput('request-1')}
      />
    )

    await waitFor(() => expect(screen.getByText('Failed')).toBeInTheDocument())
    expect(screen.queryByText('Accepted')).toBeNull()
  })

  it('keeps the accept-time presentation for a deleted row', async () => {
    liveMocks.live.mockReturnValue({ live: null, isMissing: true, error: undefined, refetch: vi.fn() })
    render(
      <Harness
        input={{ target_session_id: 'session-build', message: 'Implement it.' }}
        output={acceptedOutput('request-deleted')}
      />
    )

    // Upstream header wording is "To" (the frozen Accepted status carries the
    // success claim); a deleted live row keeps that accept-time presentation.
    await waitFor(() => expect(screen.getByText('To')).toBeInTheDocument())
    expect(screen.getByText('Accepted')).toBeInTheDocument()
    expect(liveMocks.live).toHaveBeenCalledWith('session-1', 'request-deleted')
  })
})
