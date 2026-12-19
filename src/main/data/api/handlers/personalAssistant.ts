import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { readWorkModelTx, updateWorkModel } from '@data/services/assistantWorkModel'
import { initializeCoordinatorModel } from '@data/services/coordinatorModel'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import {
  CoordinatorQuerySchema,
  WorkModelQuerySchema,
  UpdateWorkModelSchema,
  EnableProjectSchema,
  ProjectQuerySchema,
  UpdateProjectSchema,
  LinkConversationSchema,
  type PersonalAssistantSchemas
} from '@shared/data/api/schemas/personalAssistant'
import type { DataApiDataChangeEffect, HandlersFor } from '@shared/data/api/types'

function scheduleAvailability() {
  return application.getExisting('AgentJobsService') ? { schedulingEnabled: true as const } : {}
}

export const personalAssistantHandlers: HandlersFor<PersonalAssistantSchemas> = {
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
      ...publications.conversation(CoordinatorQuerySchema.parse(query ?? {}).coordinatorWorkspaceId),
      ...scheduleAvailability()
    })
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
  '/pa/links': { GET: async () => publications.links() },
  '/pa/links/:sessionId': {
    PUT: async ({ params, body }) => {
      const { linked } = LinkConversationSchema.parse(body)
      personalAssistantService.setLinkedSession(params.sessionId, linked)
      const effects: DataApiDataChangeEffect[] = [{ endpoint: '/pa/links', kind: 'membership' }]
      if (!linked && application.getExisting('AgentJobsService')) {
        effects.push({ endpoint: '/pa/schedules', kind: 'projection' })
      }
      notifyDataApiDataChange(effects)
      publications.notify()
    }
  }
}
