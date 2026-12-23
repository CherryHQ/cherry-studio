import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useMultiplePreferences } from '@data/hooks/usePreference'
import { useAppEdition } from '@renderer/hooks/useAppEdition'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { AnalyticsEvent, LoginAction, LoginDecision } from '@shared/ipc/schemas/analytics'
import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

const decide = (action: LoginAction) =>
  ipcApi.request('analytics.onboarding.decide', action).catch(() => 'outside' as const)
function report(event: AnalyticsEvent) {
  void ipcApi.request('analytics.event', event).catch(() => undefined)
}

const options = { optimistic: false } as const
const keys = {
  providerSetupStatus: 'app.onboarding.provider_setup.status',
  dataCollectionEnabled: 'app.privacy.data_collection.enabled',
  policyVersion: 'app.privacy.policy_version'
} as const

export function useOnboardingLogin(welcome: boolean) {
  const { t } = useTranslation()
  const [{ policyVersion, dataCollectionEnabled }, updateOnboardingPreferences] = useMultiplePreferences(keys, options)
  const [isUpdatingPrivacy, setIsUpdatingPrivacy] = useState(false)
  const [privacyAccepted, setPrivacyAccepted] = useState(true)
  const cn = useAppEdition() === 'cn'
  const [decision, setDecision] = useState<LoginDecision | 'loading'>(cn ? 'loading' : 'outside')
  const candidate = decision === 'candidate'
  const provider =
    cn && dataCollectionEnabled && privacyAccepted && (decision === 'cherryai' || decision === 'cherryin')
      ? decision
      : null

  useEffect(() => {
    if (!cn) return setDecision('outside')
    let active = true
    setDecision('loading')
    void decide('prepare').then((result) => {
      if (active) setDecision((current) => (current === 'loading' ? result : current))
    })
    return () => {
      active = false
    }
  }, [cn])

  const lastExposure = useRef<LoginDecision | null>(null)
  useLayoutEffect(() => {
    if (!welcome || !provider || lastExposure.current === provider) return
    lastExposure.current = provider
    report({ kind: 'exposure', route: provider })
  }, [welcome, provider])

  const saveChoice = useCallback(
    async (accepted: boolean) => {
      setIsUpdatingPrivacy(true)
      try {
        await updateOnboardingPreferences(
          accepted
            ? { policyVersion: LATEST_PRIVACY_POLICY_VERSION }
            : { dataCollectionEnabled: false, policyVersion: '' }
        )
        return true
      } catch {
        toast.error(t('onboarding.privacy.update_failed'))
        return false
      } finally {
        setIsUpdatingPrivacy(false)
      }
    },
    [t, updateOnboardingPreferences]
  )

  async function updatePrivacyAcceptance(accepted: boolean) {
    setPrivacyAccepted(accepted)
    if (accepted) return
    if (!(await saveChoice(false))) setPrivacyAccepted(true)
    else if (provider) setDecision('outside')
  }

  const continueOnboarding = useCallback(
    async (action?: 'skip' | 'other_provider') => {
      // A late hint cannot change the route after the user has already acted.
      if (decision === 'loading') setDecision('outside')
      if (privacyAccepted && policyVersion !== LATEST_PRIVACY_POLICY_VERSION && !(await saveChoice(true))) return false
      if (candidate)
        setDecision(await decide(privacyAccepted && dataCollectionEnabled && !action ? 'accept' : 'decline'))
      else if (action && provider) report({ kind: action })
      return true
    },
    [decision, privacyAccepted, dataCollectionEnabled, candidate, policyVersion, saveChoice, provider]
  )

  const loginProgress = useCallback(
    (kind: 'authorized' | 'ready', route: 'cherryai' | 'cherryin') => {
      if (provider) report({ kind, route })
    },
    [provider]
  )

  async function prepareLogin() {
    if (!(await continueOnboarding()) || (candidate && privacyAccepted)) return false
    if (!provider) return true
    report({ kind: 'click', route: provider })
    const latest = await decide('check')
    if (latest === provider) return true
    // Never launch a different provider than the one clicked.
    setDecision(latest)
    return false
  }

  return {
    candidate,
    loginProgress,
    waitingForCandidate: decision === 'loading' && privacyAccepted,
    shouldUseCherryAccountLogin: provider === 'cherryai',
    privacyAccepted,
    isUpdatingPrivacy,
    updatePrivacyAcceptance,
    continueOnboarding,
    updateOnboardingPreferences,
    prepareLogin
  }
}
