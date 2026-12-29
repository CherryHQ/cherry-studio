import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'

import { useCherryCloudReceipt } from '@renderer/hooks/useCherryCloudReceipt'
import {
  copyCherryLoginLink,
  isCherryLoginPanelVisible,
  onCherryLoginPanelMounted,
  reopenCherryLoginBrowser
} from '@renderer/services/cherryCloudSignInLink'
import { toast } from '@renderer/services/toast'

const TOAST_KEY = 'cherry-cloud-browser-open-failed'

/**
 * A Cherry account sign-in can start where no login panel is on screen (model selector, quota notice).
 * When its browser cannot be opened, this offers the sign-in link in a toast instead.
 */
export function useCherryCloudBrowserOpenFailedNotice(): void {
  const { t } = useTranslation()
  const { receipt } = useCherryCloudReceipt()
  const openFailed = receipt?.status.browserOpenFailed === true

  useEffect(() => {
    if (!openFailed || isCherryLoginPanelVisible()) return

    const show = () =>
      toast.warning({
        key: TOAST_KEY,
        title: t('auth.browser_fallback.open_failed_title'),
        description: t('auth.browser_fallback.open_failed_toast'),
        timeout: 0,
        secondaryAction: {
          label: t('auth.browser_fallback.reopen_browser'),
          onClick: async () => {
            const outcome = await reopenCherryLoginBrowser().catch(() => 'failed' as const)
            if (outcome === 'failed') show()
            else if (outcome === 'inactive') toast.error(t('auth.browser_fallback.link_unavailable'))
          }
        },
        action: {
          label: t('auth.browser_fallback.copy_link'),
          onClick: async () => {
            const outcome = await copyCherryLoginLink().catch(() => null)
            if (outcome === 'copied') toast.success(t('common.copied'))
            else toast.error(t(outcome ? 'auth.browser_fallback.link_unavailable' : 'common.copy_failed'))
          }
        }
      })
    show()
    // A login panel opened afterwards reports the failure itself, so the toast gives way to it.
    const stopWatching = onCherryLoginPanelMounted(() => {
      if (isCherryLoginPanelVisible()) toast.closeToast(TOAST_KEY)
    })
    return () => {
      stopWatching()
      toast.closeToast(TOAST_KEY)
    }
  }, [openFailed, t])
}
