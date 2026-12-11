import { createFileRoute, redirect } from '@tanstack/react-router'

import { parseChatRouteSearch } from '@renderer/pages/home/routeSearch'
import { resolveAgentEntrySessionIdForAgent } from '@renderer/utils/conversationEntry'

export const Route = createFileRoute('/app/chat')({
  validateSearch: (search) => parseChatRouteSearch(search),
  // `/app/chat` is now a compatibility redirect to the unified `/app/agents` surface.
  beforeLoad: async ({ search }) => {
    if (search.topicId) {
      throw redirect({ to: '/app/agents', search: { sessionId: search.topicId }, replace: true })
    }
    if (search.assistantId) {
      const sessionId = await resolveAgentEntrySessionIdForAgent(search.assistantId)
      if (sessionId) {
        throw redirect({ to: '/app/agents', search: { sessionId }, replace: true })
      }
      throw redirect({ to: '/app/agents', search: { agentId: search.assistantId, mode: 'chat' }, replace: true })
    }
    throw redirect({ to: '/app/agents', search: { mode: 'chat' }, replace: true })
  },
  component: () => null
})
