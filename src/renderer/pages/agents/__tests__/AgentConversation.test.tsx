import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

const mocks = vi.hoisted(() => ({
  useSession: vi.fn(),
  agentChatProps: vi.fn()
}))

vi.mock('@renderer/hooks/agent/useSession', () => ({
  useSession: mocks.useSession
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('../AgentChat', () => ({
  default: (props: { conversationBootstrap: { session: AgentSessionEntity | null } }) => {
    mocks.agentChatProps(props)
    return <div data-testid="agent-chat">{props.conversationBootstrap.session?.id ?? 'none'}</div>
  }
}))

import AgentConversation from '../AgentConversation'

const session: AgentSessionEntity = {
  id: 'session-1',
  agentId: 'agent-1',
  name: 'Session 1',
  isNameManuallyEdited: false,
  workspaceId: 'workspace-1',
  workspace: {
    id: 'workspace-1',
    type: 'user',
    name: 'Workspace',
    path: '/tmp/workspace',
    orderKey: 'a0',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  },
  orderKey: 'a0',
  lastActivityAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

describe('AgentConversation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('hides stale cached session data and renders the localized deleted notice when NOT_FOUND is returned', () => {
    mocks.useSession.mockReturnValue({
      session,
      error: DataApiErrorFactory.notFound('Session', 'session-1'),
      isLoading: false
    })

    render(<AgentConversation sessionId="session-1" />)

    expect(screen.queryByTestId('agent-chat')).not.toBeInTheDocument()
    expect(screen.getByText('agent.session.error.deleted')).toBeInTheDocument()
    expect(screen.getByText('agent.session.error.deleted_description')).toBeInTheDocument()
  })

  it('prefers the caller-provided unavailable fallback when NOT_FOUND is returned', () => {
    mocks.useSession.mockReturnValue({
      session,
      error: DataApiErrorFactory.notFound('Session', 'session-1'),
      isLoading: false
    })

    render(<AgentConversation sessionId="session-1" unavailable={<div>Custom unavailable</div>} />)

    expect(screen.queryByTestId('agent-chat')).not.toBeInTheDocument()
    expect(screen.getByText('Custom unavailable')).toBeInTheDocument()
  })

  it('renders AgentChat normally when the session exists', () => {
    mocks.useSession.mockReturnValue({
      session,
      error: undefined,
      isLoading: false
    })

    render(<AgentConversation sessionId="session-1" />)

    expect(screen.getByTestId('agent-chat')).toHaveTextContent('session-1')
  })
})
