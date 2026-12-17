import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

import { AgentChatSlot, AgentClientProvider } from '@cherrystudio/plugin-sdk/ui/agent'

import ChatSlot from '../AgentChatSlot'

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgents: () => ({ agents: [{ id: 'a', name: 'Writer' }] })
}))
vi.mock('../AgentConversation', () => ({ default: ({ sessionId }: { sessionId: string }) => <div>{sessionId}</div> }))

it('keeps a created session on the same resource and resets it when the page switches resources', async () => {
  const create = vi.fn().mockResolvedValue({ id: 'session-one' })
  const client = {
    sessions: { create, get: vi.fn() },
    agents: { list: vi.fn() },
    turns: { submit: vi.fn(), cancel: vi.fn() },
    workspaces: { list: vi.fn(), register: vi.fn() },
    ui: { pickDirectory: vi.fn(), openSession: vi.fn(), confirmSessionDeletion: vi.fn() }
  }
  const page = (resourceId: string) => (
    <AgentClientProvider value={{ client, ChatSlot, Conversation: () => null }}>
      <AgentChatSlot resourceId={resourceId} name="Review" />
    </AgentClientProvider>
  )
  const user = userEvent.setup()
  const view = render(page('note-1'))
  await user.click(screen.getByRole('button', { name: /Writer/ }))
  expect(create).toHaveBeenCalledWith({ agentId: 'a', name: 'Review' })
  await screen.findByText('session-one')
  view.rerender(page('note-1'))
  expect(screen.getByText('session-one')).toBeInTheDocument()
  view.rerender(page('note-2'))
  expect(screen.queryByText('session-one')).toBeNull()
  expect(screen.getByRole('button', { name: /Writer/ })).toBeEnabled()
})
