/** Read-only DataApi handlers for internally captured AI usage records. */

import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import { LocalAgentUsageQuerySchema, LocalAgentUsageSummaryQuerySchema } from '@shared/ai/localAgentUsage'
import type { AiUsageRecordSchemas } from '@shared/data/api/schemas/aiUsageRecords'
import {
  AiUsageRecordCacheRatesQuerySchema,
  AiUsageRecordListQuerySchema,
  AiUsageRecordStatsQuerySchema,
  AiUsageRecordTimelineQuerySchema
} from '@shared/data/api/schemas/aiUsageRecords'
import type { HandlersFor } from '@shared/data/api/types'

export const aiUsageRecordHandlers: HandlersFor<AiUsageRecordSchemas> = {
  '/ai-usage-records/cache-rates': {
    GET: async ({ query }) => aiUsageRecordService.cacheRates(AiUsageRecordCacheRatesQuerySchema.parse(query ?? {}))
  },

  '/ai-usage-records/local': {
    GET: async ({ query }) => aiUsageRecordService.listLocalUsage(LocalAgentUsageQuerySchema.parse(query))
  },
  '/ai-usage-records/local/summary': {
    GET: async ({ query }) => aiUsageRecordService.localUsageSummary(LocalAgentUsageSummaryQuerySchema.parse(query))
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
