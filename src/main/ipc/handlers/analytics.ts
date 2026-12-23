import { application } from '@application'
import type { analyticsRequestSchemas } from '@shared/ipc/schemas/analytics'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const analyticsHandlers: IpcHandlersFor<typeof analyticsRequestSchemas> = {
  'analytics.onboarding.decide': async (action) => application.get('AnalyticsService').onboardingLogin.decide(action),
  'analytics.event': async (event) => {
    const analytics = application.get('AnalyticsService')
    if (event.kind === 'foreground') analytics.trackForeground()
    else analytics.onboardingLogin.track(event.kind, 'route' in event ? event.route : undefined)
  }
}
