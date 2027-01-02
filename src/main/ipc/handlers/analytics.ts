import { application } from '@application'
import type { analyticsRequestSchemas } from '@shared/ipc/schemas/analytics'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const analyticsHandlers: IpcHandlersFor<typeof analyticsRequestSchemas> = {
  'analytics.experiments.decide': async ({ name, action }) => {
    const { experiments } = application.get('AnalyticsService')
    return action ? experiments.decide(name, action) : (await experiments.decide(name)).variant
  },
  'analytics.experiments.track': ({ name, event }) =>
    application.get('AnalyticsService').experiments.track(name, event),
  'analytics.observe': async ({ kind }) => application.get('AnalyticsService').observe(kind)
}
