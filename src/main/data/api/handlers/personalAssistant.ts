import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import {
  EnableProjectSchema,
  ProjectQuerySchema,
  UpdateProjectSchema,
  LinkConversationSchema,
  type PersonalAssistantSchemas
} from '@shared/data/api/schemas/personalAssistant'
import type { DataApiDataChangeEffect, HandlersFor } from '@shared/data/api/types'

export const personalAssistantHandlers: HandlersFor<PersonalAssistantSchemas> = {
  '/pa/scopes': { GET: async () => personalAssistantService.listProjects() },
  '/pa/projects': { POST: async ({ body }) => personalAssistantService.enableProject(EnableProjectSchema.parse(body)) },
  '/pa/projects/:workspaceId': {
    PUT: async ({ params, body }) =>
      personalAssistantService.updateProject(params.workspaceId, UpdateProjectSchema.parse(body))
  },
  '/pa/scopes/ensure': {
    POST: async ({ body }) => {
      const { workspaceId } = ProjectQuerySchema.parse(body === undefined ? {} : body)
      return workspaceId === undefined
        ? personalAssistantService.ensureGlobal()
        : personalAssistantService.ensureProjectCoordinator(workspaceId)
    }
  },
  '/pa/conversation': {
    GET: async () => ({
      ...publications.conversation(),
      ...(application.getExisting('AgentJobsService')?.isPaSchedulingEnabled() && { schedulingEnabled: true as const })
    })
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
      if (!linked && application.getExisting('AgentJobsService')?.isPaSchedulingEnabled()) {
        effects.push({ endpoint: '/pa/schedules', kind: 'projection' })
      }
      notifyDataApiDataChange(effects)
      publications.notify()
    }
  }
}
