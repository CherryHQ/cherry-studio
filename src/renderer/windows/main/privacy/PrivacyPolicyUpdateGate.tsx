import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { useIsPrivacyUpdateRequired } from '@renderer/hooks/useIsPrivacyUpdateRequired'
import { toast } from '@renderer/services/toast'
import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

import { PrivacyPolicyLink } from './PrivacyPolicyLink'

const PESSIMISTIC_PREFERENCE_OPTIONS = { optimistic: false } as const

export function PrivacyPolicyUpdateGate() {
  const { t } = useTranslation()
  const [, setPolicyVersion] = usePreference('app.privacy.policy_version', PESSIMISTIC_PREFERENCE_OPTIONS)
  const [, setDataCollectionEnabled] = usePreference(
    'app.privacy.data_collection.enabled',
    PESSIMISTIC_PREFERENCE_OPTIONS
  )
  const [isUpdatingPrivacy, setIsUpdatingPrivacy] = useState(false)
  const open = useIsPrivacyUpdateRequired()

  const acknowledge = useCallback(async () => {
    setIsUpdatingPrivacy(true)
    try {
      await setPolicyVersion(LATEST_PRIVACY_POLICY_VERSION)
    } catch {
      toast.error(t('privacy_policy_update.acknowledge_failed'))
    } finally {
      setIsUpdatingPrivacy(false)
    }
  }, [setPolicyVersion, t])

  const continueWithoutConsent = useCallback(async () => {
    setIsUpdatingPrivacy(true)
    try {
      await setDataCollectionEnabled(false)
    } catch {
      toast.error(t('privacy_policy_update.acknowledge_failed'))
    } finally {
      setIsUpdatingPrivacy(false)
    }
  }, [setDataCollectionEnabled, t])

  return (
    <Dialog open={open}>
      <DialogContent
        showCloseButton={false}
        closeOnOverlayClick={false}
        className="sm:max-w-[460px]"
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{t('privacy_policy_update.title')}</DialogTitle>
          <DialogDescription className="leading-6">
            {t('privacy_policy_update.description_before_link')}
            {/* Underlined at rest, so the link variant's focus underline would not show; keep the halo. */}
            <PrivacyPolicyLink className="h-auto px-1 py-0 align-baseline underline focus-visible:outline-solid">
              {t('privacy_policy_update.policy')}
            </PrivacyPolicyLink>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={isUpdatingPrivacy}
            onClick={() => void continueWithoutConsent()}>
            {t('common.decline')}
          </Button>
          <Button type="button" loading={isUpdatingPrivacy} onClick={() => void acknowledge()}>
            {t('onboarding.privacy.accept_and_continue')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
