import { cacheService } from '@data/CacheService'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { getCherryCloudSignInErrorMessage } from '@renderer/utils/cherryCloudSignIn'
import { cherryCloudErrorCodes } from '@shared/ipc/errors/cherryCloud'
import { IpcError } from '@shared/ipc/errors/IpcError'
/** Main coalesces subscription clicks across windows and signs in when required. */
export async function startCherryCloudSubscription(): Promise<void> {
  try {
    const result = await ipcApi.request('cherry_cloud.subscription.start')
    // A cancelled sign-in also resolves; only a launched portal consumes the reminder.
    if (result.outcome === 'opened') {
      cacheService.setPersist('ui.cherry_cloud.subscribe_prompt_seen', true)
    }
  } catch (error) {
    toast.error({
      key: 'cherry-cloud-subscription',
      title:
        error instanceof IpcError && error.code === cherryCloudErrorCodes.PORTAL_OPEN_FAILED
          ? i18n.t('settings.subscription.open_portal_failed')
          : getCherryCloudSignInErrorMessage(error, i18n.t)
    })
  }
}
