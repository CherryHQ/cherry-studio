import { render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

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

function renderWithSWR(ui: ReactNode) {
  return render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{ui}</SWRConfig>)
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

    expect(screen.getAllByText('Builder / Build session')).toHaveLength(2)
    expect(screen.getByText('Implement the reviewed plan.')).toBeInTheDocument()
    expect(screen.getByText('Accepted')).toBeInTheDocument()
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
    } as never)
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
})
