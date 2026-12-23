import { app } from 'electron'

import { application } from '@application'
import { isDataCollectionConsented } from '@main/utils/privacyConsent'

import { getCommunityConfigs } from '../communityConfig'

export const experimentHints = async () => (await getCommunityConfigs()).experiments
export const experimentAttributes = () => ({ platform: process.platform, version: app.getVersion() })

export function hasAnalyticsConsent(client?: string) {
  const prefs = application.get('PreferenceService')
  return (
    (client === undefined || prefs.get('app.user.id') === client) &&
    isDataCollectionConsented(prefs.get('app.privacy.data_collection.enabled'), prefs.get('app.privacy.policy_version'))
  )
}

export const experimentOrigin = () => (app.isPackaged ? 'https://analytics.cherry-ai.com' : 'http://127.0.0.1:39843')

export const assignmentId = (key: string) =>
  application.get('PreferenceService').installationId('experiment/' + key) ?? ''
