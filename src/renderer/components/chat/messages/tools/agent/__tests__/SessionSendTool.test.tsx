import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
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
        'message.tools.error': 'Error',
        'common.retry': 'Retry'
      })[key] ?? key
  })
}))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))
import { SessionSendTool } from '../SessionSendTool'

function Harness(props: Parameters<typeof SessionSendTool>[0]) {
  const item = SessionSendTool(props)
  return (
    <>
      {item.label}
      {item.children}
    </>
  )
}

function renderHarness(props: Parameters<typeof SessionSendTool>[0]) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <Harness {...props} />
    </SWRConfig>
  )
}

describe('SessionSendTool', () => {
  it('identifies the target session', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue(null)
    renderHarness({
      input: { target_session_id: 'session-build', message: 'Implement the reviewed plan.' },
      output: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              requestId: 'request-1',
              status: 'accepted',
              delivery: {
                sender: { agentId: 'agent-a', sessionId: 'session-a' },
                receiver: { agentId: 'agent-builder', sessionId: 'session-build' },
                receiverSnapshot: { agentName: 'Builder', sessionName: 'Build session' }
              }
            })
          }
        ]
      }
    })

    expect(screen.getAllByText('Builder / Build session')).toHaveLength(2)
    expect(screen.getByText('Implement the reviewed plan.')).toBeInTheDocument()
    expect(await screen.findByText('Accepted')).toBeInTheDocument()
    expect(ipcApi.request).toHaveBeenCalledWith('ai.agent.session.delivery.read', {
      senderSessionId: 'session-a',
      requestId: 'request-1'
    })
  })

  it.each([
    { props: { hasError: true, status: 'error' as const }, label: 'Error' },
    { props: { status: 'cancelled' as const }, label: 'Cancelled' }
  ])('does not claim a failed or cancelled send succeeded', ({ props, label }) => {
    vi.mocked(ipcApi.request).mockResolvedValue(null)
    renderHarness({ ...props, input: { message: 'Implement it.' } })

    expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.queryByText('Sent to')).toBeNull()
  })

  it('shows a live failure with the delivery reason and retries', async () => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockImplementation(async (route) => {
      if (route === 'ai.agent.session.delivery.read') {
        return {
          requestId: 'request-1',
          senderSessionId: 'session-a',
          targetSessionId: 'session-build',
          terminal: true,
          delivery: {
            version: 1,
            sender: { agentId: 'agent-a', sessionId: 'session-a' },
            receiver: { agentId: 'agent-builder', sessionId: 'session-build' },
            replyPolicy: 'none',
            sourceMessageId: null,
            outcome: 'failed',
            error: { code: 'TARGET_UNAVAILABLE', message: 'Target agent has no model configured' },
            statusAt: new Date().toISOString(),
            status: 'failed',
            inReplyTo: null,
            turnRef: null
          }
        } as never
      }
      return undefined as never
    })
    renderHarness({
      input: { message: 'Implement the reviewed plan.' },
      output: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              requestId: 'request-1',
              status: 'accepted',
              delivery: {
                sender: { agentId: 'agent-a', sessionId: 'session-a' },
                receiver: { agentId: 'agent-builder', sessionId: 'session-build' },
                receiverSnapshot: { agentName: 'Builder', sessionName: 'Build session' }
              }
            })
          }
        ]
      }
    })

    expect(await screen.findByText('Target agent has no model configured')).toBeInTheDocument()
    expect(screen.getByText('Failed')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(ipcApi.request).toHaveBeenCalledWith('ai.agent.session.delivery.retry', {
      sessionId: 'session-build',
      requestId: 'request-1'
    })
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('ai.agent.session.delivery.read', {
        senderSessionId: 'session-a',
        requestId: 'request-1'
      })
    )
  })
})
