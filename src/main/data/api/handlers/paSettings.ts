import { readPaSettings, updatePaSettings } from '@data/services/paSettings'
import { type PaSettingsSchemas, UpdatePaSettingsSchema } from '@shared/data/api/schemas/paSettings'
import type { HandlersFor } from '@shared/data/api/types'

export const paSettingsHandlers: HandlersFor<PaSettingsSchemas> = {
  '/pa/settings': {
    GET: async () => readPaSettings(),
    PATCH: async ({ body }) => updatePaSettings(UpdatePaSettingsSchema.parse(body))
  }
}
