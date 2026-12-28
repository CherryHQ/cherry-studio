import { application } from '@application'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { readWorkModelTx, updateWorkModel } from '@data/services/assistantWorkModel'
import { readWorkProcess } from '@data/services/assistantWorkProcess'
import { initializeCoordinatorModel } from '@data/services/coordinatorModel'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import {
  ConversationQuerySchema,
  WorkModelQuerySchema,
  WorkProcessQuerySchema,
  UpdateWorkModelSchema,
  EnableProjectSchema,
  ProjectQuerySchema,
  ResolveProjectRuleProposalSchema,
  UpdateProjectSchema,
  type PersonalAssistantSchemas
} from '@shared/data/api/schemas/personalAssistant'
import type { HandlersFor } from '@shared/data/api/types'

import { paSettingsHandlers } from './paSettings'

function scheduleAvailability() {
  return application.getExisting('AgentJobsService') ? { schedulingEnabled: true as const } : {}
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
  '/pa/entry/:sessionId': { GET: async ({ params }) => publications.destination(params.sessionId) }
}
