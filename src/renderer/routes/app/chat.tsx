import { createFileRoute, redirect } from '@tanstack/react-router'

import { resolveAgentEntrySessionIdForAgent } from '@renderer/utils/conversationEntry'

export type ChatRouteSearch = {
  assistantId?: string
  topicId?: string
}

export function parseChatRouteSearch(search: Record<string, unknown>): ChatRouteSearch {
  const assistantId = typeof search.assistantId === 'string' ? search.assistantId : undefined
  const topicId = typeof search.topicId === 'string' ? search.topicId : undefined

  return { assistantId, topicId }
}

export const Route = createFileRoute('/app/chat')({
  validateSearch: (search) => parseChatRouteSearch(search),
  // `/app/chat` is now a compatibility redirect to the unified `/app/agents` surface.
  beforeLoad: async ({ search }) => {
    if (search.topicId) {
      throw redirect({ to: '/app/agents', search: { sessionId: search.topicId, mode: 'chat' }, replace: true })
    }
    if (search.assistantId) {
      const sessionId = await resolveAgentEntrySessionIdForAgent(search.assistantId)
      if (sessionId) {
        throw redirect({ to: '/app/agents', search: { sessionId, mode: 'chat' }, replace: true })
      }
      throw redirect({ to: '/app/agents', search: { agentId: search.assistantId, mode: 'chat' }, replace: true })
    }
    throw redirect({ to: '/app/agents', search: { mode: 'chat' }, replace: true })
  },
  component: () => null
})
