import { application } from '@application'
import { PlanQuerySchema, type PaScheduleSchemas } from '@shared/data/api/schemas/paSchedules'
import type { HandlersFor } from '@shared/data/api/types'

export const paScheduleHandlers: HandlersFor<PaScheduleSchemas> = {
  '/pa/schedules': {
    GET: async ({ query }) => {
      const jobs = application.getExisting('AgentJobsService')
      if (!jobs?.isPaSchedulingEnabled()) return []
      return jobs.listPaPlans(PlanQuerySchema.parse(query ?? {}).workspaceId)
    }
  }
}
