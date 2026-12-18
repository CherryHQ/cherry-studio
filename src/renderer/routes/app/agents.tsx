import { createFileRoute, redirect } from '@tanstack/react-router'

import AgentPage from '@renderer/pages/agents/AgentPage'
import { parseAgentRouteSearch } from '@renderer/pages/agents/routeSearch'
import {
  resolveAgentEntryDestination,
  resolveAgentEntrySessionId,
  resolveAgentEntrySessionIdForAgent
} from '@renderer/utils/conversationEntry'

export const Route = createFileRoute('/app/agents')({
  validateSearch: (search) => parseAgentRouteSearch(search),
  search: {
    middlewares: [
      ({ search, next }) => {
        const destination = next(search)
        if (!destination.agentId || destination.intent) return destination

        const normalized = { ...destination }
        delete normalized.sessionId
        return normalized
      }
    ]
  },
  beforeLoad: async ({ search }) => {
    if (search.sessionId) {
      const destination = await resolveAgentEntryDestination(search.sessionId)
      if (destination.kind === 'ordinary') return
      if (destination.kind === 'unavailable') throw redirect({ to: '/app/agents', search: {}, replace: true })
      if (destination.kind === 'work-card' && destination.workspaceId) {
        throw redirect({
          to: '/app/projects',
          search: { workspaceId: destination.workspaceId, view: 'overview', workRef: destination.workRef },
          replace: true
        })
      }
      throw redirect({
        to: '/app/personal-assistant',
        search: destination.kind === 'work-card' ? { workRef: destination.workRef } : {},
        replace: true
      })
    }
    if (search.intent) return

    if (search.agentId) {
      const sessionId = await resolveAgentEntrySessionIdForAgent(search.agentId)
      if (sessionId) {
        throw redirect({ to: '/app/agents', search: { sessionId }, replace: true })
      }
      return
    }

    const sessionId = await resolveAgentEntrySessionId()
    if (sessionId) {
      throw redirect({ to: '/app/agents', search: { sessionId }, replace: true })
    }
  },
  component: AgentPage
})
