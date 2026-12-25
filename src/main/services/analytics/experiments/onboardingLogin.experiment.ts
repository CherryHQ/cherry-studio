import { application } from '@application'
import type { ExperimentDefinition } from '@cherrystudio/analytics-client/node'

import { desktopRegionService } from '../../DesktopRegionService'

const providers = ['cherryin', 'cherryai'] as const

export default {
  name: 'onboarding-login',
  events: {
    exposure: providers,
    click: providers,
    authorized: providers,
    ready: providers,
    skip: true,
    other_provider: true
  },
  staged: {
    calibration: 'login-aa-v1',
    treatment: 'login-ab-v1',
    controlBps: 5000,
    values: { A: 'cherryin', B: 'cherryai' },
    payloadKey: 'provider',
    notice: 'login-usage-20261218',
    observationDays: 31,
    erasureDays: 186,
    observations: { activated: { windowDays: 1 }, foreground: { dedupe: 'utc-day' } },
    batchDelayMs: { exposure: 80 },
    attribution: { notice: 'login-attribution-v1', days: 30, sources: providers },
    eligible: () =>
      desktopRegionService.getEdition() === 'cn' &&
      application.get('PreferenceService').get('app.onboarding.provider_setup.status') === 'pending',
    fresh: () =>
      application.get('DbService').createdProfile &&
      application.get('PreferenceService').get('app.privacy.data_collection.enabled'),
    canResume: () => desktopRegionService.getEdition() === 'cn' && !application.get('DbService').createdProfile
  }
} satisfies ExperimentDefinition
