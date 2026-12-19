import { personalAssistantService } from '@data/services/PersonalAssistantService'
import type { PersonalAssistantSchemas } from '@shared/data/api/schemas/personalAssistant'
import type { HandlersFor } from '@shared/data/api/types'

export const personalAssistantHandlers: HandlersFor<PersonalAssistantSchemas> = {
  '/pa/scopes/ensure': {
    POST: async () => personalAssistantService.ensureGlobal()
  }
}
