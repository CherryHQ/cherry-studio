import { type ExperimentDefinition, ExperimentRegistry } from '@cherrystudio/analytics-client/node'
import { loggerService } from '@logger'
import { getClientId } from '@main/utils/systemInfo'

import { assignmentId, experimentAttributes, experimentHints, analyticsOrigin, hasAnalyticsConsent } from '../config'

const definitions = import.meta.glob<ExperimentDefinition>('./*.experiment.ts', { eager: true, import: 'default' })

export const experimentHost = {
  project: 'cherrystudio',
  clientId: getClientId,
  authorized: hasAnalyticsConsent,
  origin: analyticsOrigin,
  attributes: experimentAttributes,
  hints: experimentHints,
  assignmentId
}

export function createExperiments() {
  try {
    return new ExperimentRegistry(experimentHost, Object.values(definitions))
  } catch {
    loggerService.withContext('Experiments').warn('Invalid experiment configuration, using default variants')
    return new ExperimentRegistry(experimentHost, [])
  }
}
