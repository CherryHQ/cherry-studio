import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { SessionReadTool } from '../SessionReadTool'

const navigateToRoute = vi.hoisted(() => vi.fn())

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        'agent.tools.builtin.session_read.label': 'Read conversation',
        'common.assistant': 'Agent',
        'common.you': 'You',
        'message.tools.sessionCreate.open': 'Open session',
        'message.tools.sessionCreate.untitled': 'Untitled session',
        'message.tools.sessionRead.read': 'Read conversation'
      })[key] ?? key
  })
}))

vi.mock('../../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({ navigateToRoute })
}))

function Harness(props: Parameters<typeof SessionReadTool>[0]) {
  const presentation = SessionReadTool(props)
  return (
    <>
      {presentation.header}
      {presentation.renderBody?.()}
    </>
  )
}

describe('SessionReadTool', () => {
  beforeEach(() => {
    navigateToRoute.mockReset()
  })

  it('keeps the session and message inputs visible before the result resolves', () => {
    render(
      <Harness
        input={{ session_id: 'd45e4b62-95dc-4834-804c-50b250e2ffea', message_id: '01a2aa7e-501b' }}
        status="invoking"
      />
    )

    expect(screen.getByText('Read conversation')).toBeInTheDocument()
    expect(screen.getByText('d45e4b62-95dc-4834-804c-50b250e2ffea')).toBeInTheDocument()
    expect(screen.getByText('01a2aa7e-501b')).toBeInTheDocument()
    expect(screen.queryByText('session_id')).not.toBeInTheDocument()
    expect(screen.queryByText('message_id')).not.toBeInTheDocument()
  })

  it('renders an agent conversation summary and opens the session', async () => {
    const user = userEvent.setup()
    render(
      <Harness
        input={{ session_id: 'agent-session' }}
        output={{
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                source: 'agent',
                sessionId: 'agent-session',
                sessionName: 'Agent title',
                messages: [
                  { id: 'm1', role: 'user', data: { parts: [{ type: 'text', text: 'Question text' }] } },
                  { id: 'm2', role: 'assistant', data: { parts: [{ type: 'text', text: 'Answer text' }] } }
                ]
              })
            }
          ]
        }}
      />
    )

    expect(screen.getByText('You')).toBeInTheDocument()
    expect(screen.getByText('Question text')).toBeInTheDocument()
    expect(screen.getByText('Agent')).toBeInTheDocument()
    expect(screen.getByText('Answer text')).toBeInTheDocument()
    expect(screen.queryByText(/"messages"/)).not.toBeInTheDocument()

    await user.click(screen.getByRole('link', { name: 'Open session: Agent title' }))
    expect(navigateToRoute).toHaveBeenCalledWith({
      path: '/app/agents',
      query: { sessionId: 'agent-session' }
    })
  })

  it('opens a topic conversation on the chat surface and formats persisted tool output', () => {
    render(
      <Harness
        input={{ session_id: 'chat-topic', message_id: 'm1', tool_call_id: 'call-1' }}
        output={{
          source: 'topic',
          sessionId: 'chat-topic',
          sessionName: 'Chat title',
          messages: [
            {
              message: { id: 'm1', role: 'user', data: { parts: [{ type: 'text', text: 'Topic question' }] } }
            }
          ],
          toolResult: { content: [{ type: 'text', text: 'Restored tool output' }] }
        }}
      />
    )

    expect(screen.getByText('Topic question')).toBeInTheDocument()
    expect(screen.getByText('Restored tool output')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open session: Chat title' })).toBeInTheDocument()
  })
})
