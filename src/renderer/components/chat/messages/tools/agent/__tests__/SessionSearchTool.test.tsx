import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { SessionSearchTool } from '../SessionSearchTool'

const navigateToRoute = vi.hoisted(() => vi.fn())

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        'agent.tools.builtin.session_search.label': 'Search sessions',
        'message.tools.sessionCreate.open': 'Open session',
        'message.tools.sessionSearch.found': 'Found session'
      })[key] ?? key
  })
}))

vi.mock('../../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({ navigateToRoute })
}))

function Harness(props: Parameters<typeof SessionSearchTool>[0]) {
  const presentation = SessionSearchTool(props)
  return (
    <>
      {presentation.header}
      {presentation.renderBody?.()}
    </>
  )
}

describe('SessionSearchTool', () => {
  beforeEach(() => {
    navigateToRoute.mockReset()
  })

  it('shows the query in the header and results as session links instead of raw JSON', async () => {
    const user = userEvent.setup()
    render(
      <Harness
        input={{ query: '新增', limit: 20 }}
        output={{
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                sessions: [
                  {
                    agentId: 'agent-a',
                    agentName: '阿澄',
                    sessionId: 'session-a',
                    sessionName: 'Session A',
                    isCurrent: false,
                    matches: [{ messageId: 'm1', snippet: 'snippet text' }]
                  },
                  {
                    agentName: 'Builder',
                    sessionId: 'session-b',
                    sessionName: 'Session B',
                    isCurrent: false,
                    matches: []
                  }
                ]
              })
            }
          ]
        }}
      />
    )

    expect(screen.getByText('Search sessions')).toBeInTheDocument()
    expect(screen.getByText('新增')).toBeInTheDocument()
    expect(screen.queryByText(/"sessions"/)).not.toBeInTheDocument()
    expect(screen.queryByText('limit')).not.toBeInTheDocument()

    await user.click(screen.getByRole('link', { name: 'Open session: 阿澄 / Session A' }))
    expect(navigateToRoute).toHaveBeenLastCalledWith({
      path: '/app/agents',
      query: { sessionId: 'session-a' }
    })
  })

  it('drops the current session and invalid result entries', () => {
    render(
      <Harness
        input={{ query: 'codemode' }}
        output={{
          sessions: [
            { sessionId: 'current', sessionName: 'This session', isCurrent: true },
            { sessionId: 'valid', sessionName: 'Valid remote session' },
            { sessionId: 42 }
          ]
        }}
      />
    )

    expect(screen.getByText('Valid remote session')).toBeInTheDocument()
    expect(screen.queryByText('This session')).not.toBeInTheDocument()
    expect(screen.getAllByText('Found session')).toHaveLength(1)
  })
})
