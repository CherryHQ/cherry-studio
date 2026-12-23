import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useMultiplePreferences } from '@data/hooks/usePreference'
import { useAppEdition } from '@renderer/hooks/useAppEdition'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { LoginDecision, LoginEvent } from '@shared/ipc/schemas/analytics'
import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

function isEnrolled(decision: LoginDecision | 'loading'): decision is 'cherryin' | 'cherryai' {
  return decision === 'cherryin' || decision === 'cherryai'
}

function reportLogin(kind: LoginEvent['kind'], route?: 'cherryin' | 'cherryai') {
  void ipcApi.request('analytics.onboarding.event', { kind, route }).catch(() => undefined)
}

const PESSIMISTIC_PREFERENCE_OPTIONS = { optimistic: false } as const
const ONBOARDING_PREFERENCE_KEYS = {
  providerSetupStatus: 'app.onboarding.provider_setup.status',
  dataCollectionEnabled: 'app.privacy.data_collection.enabled',
  policyVersion: 'app.privacy.policy_version'
} as const

export function useOnboardingLogin(welcome: boolean, enableCherryAccountLogin?: boolean) {
  const { t } = useTranslation()
  const [{ policyVersion }, updateOnboardingPreferences] = useMultiplePreferences(
    ONBOARDING_PREFERENCE_KEYS,
    PESSIMISTIC_PREFERENCE_OPTIONS
  )
  const [isUpdatingPrivacy, setIsUpdatingPrivacy] = useState(false)
  const [privacyAccepted, setPrivacyAccepted] = useState(true)
  const isCnEdition = useAppEdition() === 'cn'
  const checkExperiment = isCnEdition && enableCherryAccountLogin === undefined
  const [decision, setDecision] = useState<LoginDecision | 'loading'>(checkExperiment ? 'loading' : 'outside')
  const candidate = decision === 'candidate'
  const enrolled = isEnrolled(decision)
  const waitingForCandidate = decision === 'loading' && privacyAccepted
  const shouldUseCherryAccountLogin =
    isCnEdition && (enableCherryAccountLogin ?? (privacyAccepted && decision === 'cherryai'))
  useEffect(() => {
    if (!checkExperiment) {
      setDecision('outside')
      return
    }
    let active = true
    setDecision('loading')
    void ipcApi
      .request('analytics.onboarding.decide', 'prepare')
      .catch(() => 'outside' as const)
      .then((result) => {
        if (active) setDecision((current) => (current === 'loading' ? result : current))
      })
    return () => {
      active = false
    }
  }, [checkExperiment])
  const lastExposure = useRef<LoginDecision | null>(null)
  useLayoutEffect(() => {
    if (!welcome || !privacyAccepted || !isEnrolled(decision) || lastExposure.current === decision) return
    lastExposure.current = decision
    reportLogin('exposure', decision)
  }, [welcome, privacyAccepted, decision])

  const persistPrivacyChoice = useCallback(
    async (background?: 'skip' | 'other_provider'): Promise<LoginDecision | null> => {
      // Acting before a candidate was shown fixes this page to the default route.
      const shown = decision === 'loading' ? 'outside' : decision
      if (decision === 'loading') setDecision('outside')
      if (!candidate && privacyAccepted && policyVersion === LATEST_PRIVACY_POLICY_VERSION) return shown
      setIsUpdatingPrivacy(true)
      try {
        await updateOnboardingPreferences(
          privacyAccepted
            ? { policyVersion: LATEST_PRIVACY_POLICY_VERSION, ...(candidate && { dataCollectionEnabled: true }) }
            : { dataCollectionEnabled: false, policyVersion: '' }
        )
        if (!candidate) return privacyAccepted ? shown : 'outside'
        const confirmed = await ipcApi
          .request('analytics.onboarding.decide', privacyAccepted && !background ? 'accept' : 'decline')
          .catch(() => 'outside' as const)
        setDecision(confirmed)
        return confirmed
      } catch {
        toast.error(t('onboarding.privacy.update_failed'))
        return null
      } finally {
        setIsUpdatingPrivacy(false)
      }
    },
    [decision, policyVersion, candidate, privacyAccepted, t, updateOnboardingPreferences]
  )

  const updatePrivacyAcceptance = useCallback(
    async (accepted: boolean) => {
      setPrivacyAccepted(accepted)
      if (accepted) {
        return
      }

      setIsUpdatingPrivacy(true)
      try {
        await updateOnboardingPreferences({ dataCollectionEnabled: false, policyVersion: '' })
        if (enrolled) setDecision('outside')
      } catch {
        setPrivacyAccepted(true)
        toast.error(t('onboarding.privacy.update_failed'))
      } finally {
        setIsUpdatingPrivacy(false)
      }
    },
    [enrolled, t, updateOnboardingPreferences]
  )

  const continueOnboarding = useCallback(
    async (action?: 'skip' | 'other_provider') => {
      const confirmed = await persistPrivacyChoice(action)
      if (action && confirmed && isEnrolled(confirmed)) reportLogin(action)
      return !!confirmed
    },
    [persistPrivacyChoice]
  )

  const loginProgress = useCallback(
    (stage: 'authorized' | 'ready', provider: 'cherryai' | 'cherryin') => {
      if (enrolled) reportLogin(stage, provider)
    },
    [enrolled]
  )

  async function prepareLogin() {
    const confirmed = await persistPrivacyChoice()
    if (!confirmed || (candidate && privacyAccepted)) return
    if (isEnrolled(confirmed)) reportLogin('click', shouldUseCherryAccountLogin ? 'cherryai' : 'cherryin')
    // A stale hint or rollback must not launch a different provider than the one clicked.
    if (shouldUseCherryAccountLogin && checkExperiment) {
      if (confirmed !== 'cherryai') return
      const latest = await ipcApi.request('analytics.onboarding.decide', 'check').catch(() => 'outside' as const)
      if (latest !== 'cherryai') {
        setDecision(latest)
        return
      }
    }
    return true
  }
  return {
    candidate,
    loginProgress,
    waitingForCandidate,
    shouldUseCherryAccountLogin,
    privacyAccepted,
    isUpdatingPrivacy,
    updatePrivacyAcceptance,
    continueOnboarding,
    updateOnboardingPreferences,
    prepareLogin
  }
}
