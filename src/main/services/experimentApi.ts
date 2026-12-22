import { app } from 'electron'

import { application } from '@application'
import { experimentFileStorage } from '@cherrystudio/analytics-client/node'

export const experimentOrigin = () => (app.isPackaged ? 'https://analytics.cherry-ai.com' : 'http://127.0.0.1:39843')

export const createExperimentOptions = () => ({
  project: 'cherrystudio',
  baseUrl: experimentOrigin(),
  storage: experimentFileStorage(() => application.getPath('app.userdata', 'experiments-v1.json'))
})
