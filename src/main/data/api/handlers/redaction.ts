/** Read-only DataApi handlers for privacy redaction audit queries. */

import { redactionAuditService } from '@data/services/RedactionAuditService'
import {
  RedactionListQuerySchema,
  RedactionOverviewQuerySchema,
  type RedactionAuditSchemas
} from '@shared/data/api/schemas/redaction'
import type { HandlersFor } from '@shared/data/api/types'

export const redactionHandlers: HandlersFor<RedactionAuditSchemas> = {
  '/redaction/overview': {
    GET: async ({ query }) => {
      const parsed = RedactionOverviewQuerySchema.parse(query ?? {})
      return redactionAuditService.getOverviewStats(parsed.days)
    }
  },
  '/redaction/requests': {
    GET: async ({ query }) => {
      const parsed = RedactionListQuerySchema.parse(query ?? {})
      return redactionAuditService.listRequests(parsed)
    }
  },
  '/redaction/requests/:id': {
    GET: async ({ params }) => redactionAuditService.getRequestDetail(params.id)
  },
  '/redaction/values': {
    GET: async ({ query }) => {
      const parsed = RedactionListQuerySchema.parse(query ?? {})
      return redactionAuditService.listDistinctValues(parsed)
    }
  }
}
