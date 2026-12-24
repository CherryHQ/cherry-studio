import { clientAssignmentId, type ExperimentDefinition, ExperimentRegistry } from '@cherrystudio/analytics-client/node'
import { loggerService } from '@logger'
import { getClientId } from '@main/utils/systemInfo'

import { experimentAttributes, experimentHints, analyticsOrigin, hasAnalyticsConsent } from '../config'

const definitions = import.meta.glob<ExperimentDefinition>('./*.experiment.ts', { eager: true, import: 'default' })

export const experimentHost = {
  project: 'cherrystudio',
  clientId: getClientId,
  authorized: hasAnalyticsConsent,
  origin: analyticsOrigin,
  attributes: experimentAttributes,
  hints: experimentHints,
  assignmentId: (scope: string) => clientAssignmentId(getClientId(), scope)
}

export function createExperiments() {
  return new ExperimentRegistry(experimentHost, Object.values(definitions), () => {
    loggerService.withContext('Experiments').warn('Ignoring invalid experiment definition')
  })
}
