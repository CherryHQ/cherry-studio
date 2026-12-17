import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { LinkConversationSchema, type PersonalAssistantSchemas } from '@shared/data/api/schemas/personalAssistant'
import type { HandlersFor } from '@shared/data/api/types'

export const personalAssistantHandlers: HandlersFor<PersonalAssistantSchemas> = {
  '/pa/scopes/ensure': { POST: async () => personalAssistantService.ensureGlobal() },
  '/pa/conversation': { GET: async () => publications.conversation() },
  '/pa/works': { GET: async () => publications.works() },
  '/pa/works/:id': { GET: async ({ params }) => publications.work(params.id) },
  '/pa/entry/:sessionId': { GET: async ({ params }) => publications.destination(params.sessionId) },
  '/pa/links': { GET: async () => publications.links() },
  '/pa/links/:sessionId': {
    PUT: async ({ params, body }) => {
      const { linked } = LinkConversationSchema.parse(body)
      personalAssistantService.setLinkedSession(params.sessionId, linked)
      notifyDataApiDataChange([{ endpoint: '/pa/links', kind: 'membership' }])
      publications.notify()
    }
  }
}
