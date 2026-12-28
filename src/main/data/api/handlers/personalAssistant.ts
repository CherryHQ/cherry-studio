import { application } from '@application'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { readWorkModelTx, updateWorkModel } from '@data/services/assistantWorkModel'
import { readWorkProcess } from '@data/services/assistantWorkProcess'
import { initializeCoordinatorModel } from '@data/services/coordinatorModel'
import { mcpAutomationReadService } from '@data/services/McpAutomationReadService'
import { mcpServerService } from '@data/services/McpServerService'
import {
  createDefaultPaEventSubscriptionState,
  deletePaEventSubscriptionState,
  getAllPaEventSubscriptionStates,
  type PaEventSubscriptionPersistedState,
  setPaEventSubscriptionNotifyDuringQuietHours
} from '@data/services/paQuietHours'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import {
  ConversationQuerySchema,
  WorkModelQuerySchema,
  WorkProcessQuerySchema,
  UpdateWorkModelSchema,
  EnableProjectSchema,
  ProjectQuerySchema,
  ResolveProjectRuleProposalSchema,
  UpdatePaEventSubscriptionSchema,
  UpdateProjectSchema,
  type PaEventSubscriptionItem,
  type PersonalAssistantSchemas
} from '@shared/data/api/schemas/personalAssistant'
import type { HandlersFor } from '@shared/data/api/types'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'

import { paSettingsHandlers } from './paSettings'

function scheduleAvailability() {
  return application.getExisting('AgentJobsService') ? { schedulingEnabled: true as const } : {}
}

function listPaAgentSubscriptions(agentId: string): McpEventSubscriptionSummary[] {
  const eventService = application.getExisting('McpEventSubscriptionService')
  return eventService
    ? eventService.listSubscriptions({ agentId })
    : mcpAutomationReadService.listEventSubscriptions({ agentId })
}

function resolveMcpServerName(serverId: string, fallback?: string): string | undefined {
  try {
    const server = mcpServerService.getById(serverId)
    if (server.name) return server.name
  } catch {
    // Built-in or removed MCP servers fall back to the recorded subscription serverName.
  }
  return fallback && fallback.trim().length > 0 ? fallback : undefined
}

function toPaEventSubscriptionItem(
  sub: McpEventSubscriptionSummary,
  state?: PaEventSubscriptionPersistedState
): PaEventSubscriptionItem {
  const resolvedState = state ?? createDefaultPaEventSubscriptionState()
  const serverName = resolveMcpServerName(sub.serverId, sub.serverName)
  return {
    id: sub.id,
    serverId: sub.serverId,
    ...(serverName ? { serverName } : {}),
    eventType: sub.eventName,
    enabled: sub.status === 'active',
    notifyDuringQuietHours: resolvedState.notifyDuringQuietHours,
    receipt: resolvedState.receipt,
    createdAt: sub.createdAt
  }
}

export const personalAssistantHandlers: HandlersFor<PersonalAssistantSchemas> = {
  ...paSettingsHandlers,
  '/pa/scopes': {
    GET: async () => {
      const availability = scheduleAvailability()
      return personalAssistantService.listProjects().map((project) => ({ ...project, ...availability }))
    }
  },
  '/pa/projects': { POST: async ({ body }) => personalAssistantService.enableProject(EnableProjectSchema.parse(body)) },
  '/pa/projects/:workspaceId': {
    PUT: async ({ params, body }) =>
      personalAssistantService.updateProject(params.workspaceId, UpdateProjectSchema.parse(body))
  },
  '/pa/projects/:workspaceId/proposals/:proposalId': {
    POST: async ({ params, body }) =>
      personalAssistantService.resolveProjectProposal(
        params.workspaceId,
        params.proposalId,
        ResolveProjectRuleProposalSchema.parse(body)
      )
  },
  '/pa/scopes/binding-status': {
    GET: async ({ query }) => personalAssistantService.bindingStatus(ProjectQuerySchema.parse(query ?? {}).workspaceId)
  },
  '/pa/scopes/ensure': {
    POST: async ({ body }) => {
      const { workspaceId } = ProjectQuerySchema.parse(body === undefined ? {} : body)
      await initializeCoordinatorModel()
      return workspaceId === undefined
        ? personalAssistantService.ensureGlobal()
        : personalAssistantService.ensureProjectCoordinator(workspaceId)
    }
  },
  '/pa/conversation': {
    GET: async ({ query }) => ({
      ...publications.conversation(ConversationQuerySchema.parse(query ?? {})),
      ...scheduleAvailability()
    })
  },
  '/pa/works/:id/process': {
    GET: async ({ params, query }) => readWorkProcess(params.id, WorkProcessQuerySchema.parse(query))
  },
  '/pa/works/:id/model': {
    GET: async ({ params, query }) =>
      readWorkModelTx(application.get('DbService').getDb(), params.id, WorkModelQuerySchema.parse(query)).model,
    PUT: async ({ params, body }) => updateWorkModel(params.id, UpdateWorkModelSchema.parse(body))
  },
  '/pa/works': { GET: async ({ query }) => publications.works(ProjectQuerySchema.parse(query ?? {}).workspaceId) },
  '/pa/works/:id': {
    GET: async ({ params, query }) => publications.work(params.id, ProjectQuerySchema.parse(query ?? {}).workspaceId)
  },
  '/pa/entry/:sessionId': { GET: async ({ params }) => publications.destination(params.sessionId) },
  '/pa/event-subscriptions': {
    GET: async () => {
      const dbService = application.get('DbService')
      const binding = personalAssistantService.getGlobalBindingTx(dbService.getDb(), 'empty')
      if (!binding) return []
      const states = getAllPaEventSubscriptionStates(dbService)
      return listPaAgentSubscriptions(binding.agentId).map((sub) => toPaEventSubscriptionItem(sub, states[sub.id]))
    }
  },
  '/pa/event-subscriptions/:id': {
    PATCH: async ({ params, body }) => {
      const { notifyDuringQuietHours } = UpdatePaEventSubscriptionSchema.parse(body)
      const dbService = application.get('DbService')
      const binding = personalAssistantService.getGlobalBindingTx(dbService.getDb(), 'empty')
      if (!binding) throw DataApiErrorFactory.notFound('EventSubscription', params.id)
      const existing = listPaAgentSubscriptions(binding.agentId).find((sub) => sub.id === params.id)
      if (!existing) throw DataApiErrorFactory.notFound('EventSubscription', params.id)
      const updatedState = setPaEventSubscriptionNotifyDuringQuietHours(dbService, params.id, notifyDuringQuietHours)
      return toPaEventSubscriptionItem(existing, updatedState)
    },
    DELETE: async ({ params }) => {
      const dbService = application.get('DbService')
      const binding = personalAssistantService.getGlobalBindingTx(dbService.getDb(), 'empty')
      if (!binding) throw DataApiErrorFactory.notFound('EventSubscription', params.id)
      const removed = application
        .get('McpEventSubscriptionService')
        .deleteSubscription(params.id, { agentId: binding.agentId })
      if (!removed) throw DataApiErrorFactory.notFound('EventSubscription', params.id)
      deletePaEventSubscriptionState(dbService, params.id)
    }
  }
}
