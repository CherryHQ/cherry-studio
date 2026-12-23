import { application } from '@application'
import type { ExperimentTransport } from '@cherrystudio/analytics-client'
import { StagedExperiment } from '@cherrystudio/analytics-client/node'
import { getClientId } from '@main/utils/systemInfo'

import { desktopRegionService } from '../../DesktopRegionService'
import { assignmentId, experimentAttributes, experimentHints, experimentOrigin, hasAnalyticsConsent } from '../config'

export class OnboardingLoginExperiment extends StagedExperiment<'cherryin' | 'cherryai'> {
  constructor(transport?: () => ExperimentTransport | undefined) {
    super({
      key: 'cherrystudio.onboarding-login',
      calibration: 'login-aa-v1',
      treatment: 'login-ab-v1',
      controlBps: 5000,
      values: { A: 'cherryin', B: 'cherryai' },
      payloadKey: 'provider',
      notice: 'login-usage-20261218',
      attribution: { notice: 'login-attribution-v1', days: 30 },
      eligible: () =>
        desktopRegionService.getEdition() === 'cn' &&
        application.get('PreferenceService').get('app.onboarding.provider_setup.status') === 'pending',
      fresh: () =>
        application.get('DbService').createdProfile &&
        application.get('PreferenceService').get('app.privacy.data_collection.enabled'),
      authorized: hasAnalyticsConsent,
      canResume: () => desktopRegionService.getEdition() === 'cn' && !application.get('DbService').createdProfile,
      clientId: getClientId,
      origin: experimentOrigin,
      hints: experimentHints,
      attributes: experimentAttributes,
      assignmentId,
      transport
    })
  }
}
