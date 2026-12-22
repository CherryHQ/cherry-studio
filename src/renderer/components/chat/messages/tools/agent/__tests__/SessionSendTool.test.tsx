import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.unmock('@cherrystudio/ui')

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        'agent.session_delivery.status.accepted': 'Accepted',
        'message.tools.sessionCreate.untitled': 'Untitled session',
        'message.tools.sessionSend.sent': 'Sent to',
        'message.tools.sessionSend.to': 'To',
        'message.tools.cancelled': 'Cancelled',
        'message.tools.error': 'Error'
      })[key] ?? key
  })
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

describe('SessionSendTool', () => {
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
    expect(screen.getByText('agent.session_delivery.status.failed')).toBeInTheDocument()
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
})
