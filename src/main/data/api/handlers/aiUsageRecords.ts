/** Queries and explicit cost recalculation for internally captured AI usage records. */

import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import { LocalAgentUsageQuerySchema } from '@shared/ai/localAgentUsage'
import type { AiUsageRecordSchemas } from '@shared/data/api/schemas/aiUsageRecords'
import {
  AiUsageRecordListQuerySchema,
  AiUsageRecordStatsQuerySchema,
  AiUsageRecordTimelineQuerySchema
} from '@shared/data/api/schemas/aiUsageRecords'
import { type HandlersFor, SuccessStatus } from '@shared/data/api/types'

export const aiUsageRecordHandlers: HandlersFor<AiUsageRecordSchemas> = {
  '/ai-usage-records/cost-recalculation': {
    GET: async () => aiUsageRecordService.previewCostRecalculation(),
    POST: async () => ({ data: aiUsageRecordService.recalculateCosts(), status: SuccessStatus.OK })
  },
  '/ai-usage-records/local': {
    GET: async ({ query }) => aiUsageRecordService.listLocalUsage(LocalAgentUsageQuerySchema.parse(query))
  },
  '/ai-usage-records': {
    GET: async ({ query }) => {
      const parsed = AiUsageRecordListQuerySchema.parse(query ?? {})
      return aiUsageRecordService.list(parsed)
    }
  },

  '/ai-usage-records/stats': {
    GET: async ({ query }) => {
      const parsed = AiUsageRecordStatsQuerySchema.parse(query)
      return aiUsageRecordService.stats(parsed)
    }
  },

  '/ai-usage-records/timeline': {
    GET: async ({ query }) => {
      const parsed = AiUsageRecordTimelineQuerySchema.parse(query)
      return aiUsageRecordService.timeline(parsed)
    }
  }
}
