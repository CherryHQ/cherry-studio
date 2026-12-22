import { app } from 'electron'

import { requestExperiment as send, type ExperimentRequest } from '@cherrystudio/analytics-client'

export const experimentOrigin = () => (app.isPackaged ? 'https://analytics.cherry-ai.com' : 'http://127.0.0.1:39843')

export function requestExperiment(id: string, signal: AbortSignal, ...args: ExperimentRequest) {
  return send(experimentOrigin(), id, signal, ...args)
}
