import * as z from 'zod'

import { application } from '@application'
import { browserHistoryService } from '@data/services/BrowserHistoryService'
import { type BrowserVisitSchemas, ListBrowserVisitsQuerySchema } from '@shared/data/api/schemas/browserVisits'
import type { HandlersFor } from '@shared/data/api/types'

function resolveHistoryBridge() {
  try {
    return application.get('BrowserSessionService').history
  } catch {
    return undefined
  }
}

export const browserVisitHandlers: HandlersFor<BrowserVisitSchemas> = {
  '/browser-visits': {
    GET: async ({ query }) => {
      const parsed = ListBrowserVisitsQuerySchema.parse(query ?? {})
      const bridge = resolveHistoryBridge()
      return bridge ? bridge.listVisits(parsed) : browserHistoryService.list(parsed)
    }
  },
  '/browser-visits/:id': {
    DELETE: async ({ params }) => {
      const id = z.uuid().parse(params.id)
      const bridge = resolveHistoryBridge()
      if (bridge) {
        await bridge.deleteVisitById(id)
        return
      }
      browserHistoryService.delete(id)
    }
  }
}
