import { application } from '@application'
import { desktopRegionService } from '@main/services/DesktopRegionService'
import type { analyticsRequestSchemas } from '@shared/ipc/schemas/analytics'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const analyticsHandlers: IpcHandlersFor<typeof analyticsRequestSchemas> = {
  'analytics.onboarding.decide': async (action) =>
    desktopRegionService.getEdition() === 'cn'
      ? application.get('AnalyticsService').onboardingLogin.decide(action)
      : 'outside',
  'analytics.onboarding.event': async ({ kind, route }) =>
    application.get('AnalyticsService').onboardingLogin.track(kind, route),
  'analytics.event': async () => application.get('AnalyticsService').trackForeground()
}
