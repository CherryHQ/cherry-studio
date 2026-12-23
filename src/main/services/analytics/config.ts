import { app } from 'electron'

import { application } from '@application'
import { analyticsFileStorage } from '@cherrystudio/analytics-client/node'
import { isDataCollectionConsented } from '@main/utils/privacyConsent'

export function hasAnalyticsConsent() {
  const prefs = application.get('PreferenceService')
  return isDataCollectionConsented(
    prefs.get('app.privacy.data_collection.enabled'),
    prefs.get('app.privacy.policy_version')
  )
}

export const experimentOrigin = () => (app.isPackaged ? 'https://analytics.cherry-ai.com' : 'http://127.0.0.1:39843')

export const createExperimentOptions = () => ({
  project: 'cherrystudio',
  baseUrl: experimentOrigin(),
  storage: analyticsFileStorage(() => application.getPath('app.userdata', 'analytics.json'))
})
