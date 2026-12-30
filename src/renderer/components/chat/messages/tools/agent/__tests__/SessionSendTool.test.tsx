import { render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { SWRConfig, type SWRConfiguration } from 'swr'
import { describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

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
vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() }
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

function renderWithSWR(ui: ReactNode, swrOptions?: SWRConfiguration) {
  return render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, ...swrOptions }}>{ui}</SWRConfig>)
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

describe('SessionSendTool', () => {
  it('identifies the target session', () => {
    renderWithSWR(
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
    renderWithSWR(<Harness {...props} input={{ message: 'Implement it.' }} />)

    expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.queryByText('Sent to')).toBeNull()
  })

  it('shows the live failure once the delivery is rejected after accept', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue({
      requestId: 'request-1',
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
        turnRef: null
      }
    })
    renderWithSWR(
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
    expect(ipcApi.request).toHaveBeenCalledWith('ai.agent.delivery.read', {
      originSessionId: 'session-1',
      requestId: 'request-1'
    })
  })

  it('labels a consumed row with a failed outcome as failed', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue({
      requestId: 'request-1',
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
        status: 'consumed',
        inReplyTo: 'request-1',
        turnRef: null
      }
    })
    renderWithSWR(
      <Harness
        input={{ target_session_id: 'session-build', message: 'Implement it.' }}
        output={acceptedOutput('request-1')}
      />
    )

    // Upstream compact header: consumed status plus the execution-failure
    // problem, with the live error reason in the body.
    await waitFor(() => expect(screen.getByText('agent.session_delivery.execution_failed')).toBeInTheDocument())
    expect(screen.getByText('agent.session_delivery.status.consumed')).toBeInTheDocument()
    expect(screen.queryByText('Accepted')).toBeNull()
    expect(screen.getByText('Target agent has no default model configured')).toBeInTheDocument()
  })

  it('keeps the accept-time presentation and stops retrying a deleted row', async () => {
    const read = vi
      .mocked(ipcApi.request)
      .mockRejectedValue(new IpcError(aiErrorCodes.AI_AGENT_DELIVERY_NOT_FOUND, 'gone'))
    renderWithSWR(
      <Harness
        input={{ target_session_id: 'session-build', message: 'Implement it.' }}
        output={acceptedOutput('request-deleted')}
      />,
      { errorRetryInterval: 10 }
    )

    // Upstream header wording is "To"; the accept-time presentation is kept.
    await waitFor(() => expect(screen.getByText('To')).toBeInTheDocument())
    expect(screen.getByText('Accepted')).toBeInTheDocument()
    expect(read).toHaveBeenCalledWith('ai.agent.delivery.read', {
      originSessionId: 'session-1',
      requestId: 'request-deleted'
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(read).toHaveBeenCalledTimes(1)
  })
})
