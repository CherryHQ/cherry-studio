import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentRouteSearch } from '@renderer/pages/agents/routeSearch'

import type { ChatRouteSearch } from '../chat'

const mocks = vi.hoisted(() => ({
  resolveAgentEntrySessionId: vi.fn(),
  resolveAgentEntrySessionIdForAgent: vi.fn(),
  resolveAgentEntrySessionIdForMode: vi.fn()
}))

vi.mock('@renderer/pages/agents/AgentPage', () => ({ default: () => null }))
vi.mock('@renderer/utils/conversationEntry', () => mocks)

import { Route as AgentRoute } from '../agents'
import { Route as ChatRoute } from '../chat'

type EntryBeforeLoad<TSearch> = (args: { search: TSearch }) => Promise<void>

const chatBeforeLoad = ChatRoute.options.beforeLoad as EntryBeforeLoad<ChatRouteSearch>
const agentBeforeLoad = AgentRoute.options.beforeLoad as EntryBeforeLoad<AgentRouteSearch>

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveAgentEntrySessionId.mockResolvedValue(null)
  mocks.resolveAgentEntrySessionIdForAgent.mockResolvedValue(null)
  mocks.resolveAgentEntrySessionIdForMode.mockResolvedValue(null)
})

describe('conversation entry route guards', () => {
  it('redirects a bare /app/chat entry to /app/agents in chat mode', async () => {
    await expect(chatBeforeLoad({ search: {} })).rejects.toMatchObject({
      options: { to: '/app/agents', search: { mode: 'chat' }, replace: true }
    })
  })

  it('redirects a /app/chat entry carrying topicId to /app/agents sessionId in chat mode', async () => {
    await expect(chatBeforeLoad({ search: { topicId: 'topic-a' } })).rejects.toMatchObject({
      options: { to: '/app/agents', search: { sessionId: 'topic-a', mode: 'chat' }, replace: true }
    })
  })

  it('resolves the entry target for a bare agent entry', async () => {
    mocks.resolveAgentEntrySessionId.mockResolvedValue('session-last')

    await expect(agentBeforeLoad({ search: {} })).rejects.toMatchObject({
      options: { to: '/app/agents', search: { sessionId: 'session-last' }, replace: true }
    })
  })

  it('resolves mode-scoped sessions when /app/agents enters with mode=chat|work', async () => {
    mocks.resolveAgentEntrySessionIdForMode.mockResolvedValue('session-chat')

    await expect(agentBeforeLoad({ search: { mode: 'chat' } })).rejects.toMatchObject({
      options: { to: '/app/agents', search: { sessionId: 'session-chat', mode: 'chat' }, replace: true }
    })
    expect(mocks.resolveAgentEntrySessionIdForMode).toHaveBeenCalledWith('chat')
  })

  it('falls through bare when /app/agents mode=chat has no matching sessions yet', async () => {
    await expect(agentBeforeLoad({ search: { mode: 'chat' } })).resolves.toBeUndefined()
  })

  it('does not resolve an agent entry that already carries a session id', async () => {
    await expect(agentBeforeLoad({ search: { sessionId: 'session-a' } })).resolves.toBeUndefined()
  })

  it('binds canonically and preserves that session on a later load after a newer session exists', async () => {
    mocks.resolveAgentEntrySessionIdForAgent.mockResolvedValue('session-s1')
    let boundSearch: AgentRouteSearch = {}
    try {
      await agentBeforeLoad({ search: { agentId: 'agent-1' } })
    } catch (redirect) {
      const options = (redirect as { options: { search: AgentRouteSearch; replace: boolean } }).options
      expect(options).toMatchObject({ to: '/app/agents', search: { sessionId: 'session-s1' }, replace: true })
      boundSearch = options.search
    }
    expect(boundSearch).toEqual({ sessionId: 'session-s1' })

    mocks.resolveAgentEntrySessionIdForAgent.mockResolvedValue('session-s2')
    mocks.resolveAgentEntrySessionId.mockResolvedValue('session-s2')
    await expect(agentBeforeLoad({ search: boundSearch })).resolves.toBeUndefined()
    expect(boundSearch).toEqual({ sessionId: 'session-s1' })
  })

  it('does not resolve a feedback-intent agent entry', async () => {
    await expect(agentBeforeLoad({ search: { intent: 'feedback' } })).resolves.toBeUndefined()
  })

  it('redirects a /app/chat assistantId entry to the resolved agent session in chat mode when present', async () => {
    mocks.resolveAgentEntrySessionIdForAgent.mockResolvedValue('session-assistant')

    await expect(chatBeforeLoad({ search: { assistantId: 'assistant-1' } })).rejects.toMatchObject({
      options: { to: '/app/agents', search: { sessionId: 'session-assistant', mode: 'chat' }, replace: true }
    })
  })

  it('redirects a /app/chat assistantId entry without sessions to /app/agents agentId in chat mode', async () => {
    await expect(chatBeforeLoad({ search: { assistantId: 'assistant-1' } })).rejects.toMatchObject({
      options: { to: '/app/agents', search: { agentId: 'assistant-1', mode: 'chat' }, replace: true }
    })
  })

  it('resolves an agent-scoped session for a sidebar agent entry', async () => {
    mocks.resolveAgentEntrySessionIdForAgent.mockResolvedValue('session-agent')

    await expect(agentBeforeLoad({ search: { agentId: 'agent-1' } })).rejects.toMatchObject({
      options: {
        to: '/app/agents',
        search: { sessionId: 'session-agent' },
        replace: true
      }
    })
  })

  it('falls through bare when the agent has no sessions', async () => {
    await expect(agentBeforeLoad({ search: { agentId: 'agent-1' } })).resolves.toBeUndefined()
  })
})
