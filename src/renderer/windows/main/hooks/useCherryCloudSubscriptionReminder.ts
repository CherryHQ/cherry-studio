import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { dataApiService } from '@data/DataApiService'
import { preferenceService } from '@data/PreferenceService'
import { loggerService } from '@logger'
import { useCherryCloudPlans } from '@renderer/hooks/useCherryCloudPlans'
import { useCherryCloudReceipt } from '@renderer/hooks/useCherryCloudReceipt'
import { ipcApi } from '@renderer/ipc'
import { appEditionService } from '@renderer/services/AppEditionService'
import { toast } from '@renderer/services/toast'
import { parseUniqueModelId } from '@shared/data/types/model'

const logger = loggerService.withContext('CherryCloudSubscriptionReminder')

/** One quiet baseline per account scope; only fresh subsequent plan transitions are announced. */
export function useCherryCloudSubscriptionReminder(): void {
  const { t } = useTranslation()
  const { session, activePaid } = useCherryCloudPlans()
  const { receipt, refresh } = useCherryCloudReceipt()
  const last = useRef<{ scopeId: string; paidId: string | null; observedRevision: number } | null>(null)
  const scopeId = receipt?.status.phase === 'signed-in' ? receipt.status.scopeId : null
  const currentScope = useRef<string | null>(null)
  useEffect(() => {
    currentScope.current = scopeId
    return () => {
      currentScope.current = null
    }
  }, [scopeId])
  useEffect(() => {
    if (session.status?.phase !== 'signed-in') return
    const onFocus = () => {
      void refresh('focus_refresh').catch(() => undefined)
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh, session.status?.phase])
  useEffect(() => {
    if (!receipt || receipt.status.phase !== 'signed-in') {
      last.current = null
      return
    }
    const status = receipt.status
    const plans = receipt.plans
    if (plans.freshness !== 'fresh') return
    const previous = last.current
    if (previous?.scopeId === status.scopeId && previous.observedRevision === plans.observedRevision) return
    const paidId = activePaid?.id ?? null
    last.current = { scopeId: status.scopeId, paidId, observedRevision: plans.observedRevision }
    if (previous?.scopeId !== status.scopeId || previous.paidId !== null || !activePaid) return
    const defaultModelId = receipt.models.freshness === 'fresh' ? receipt.models.value.defaultModelId : null
    if (defaultModelId) {
      void ipcApi
        .request('cherry_cloud.default_model.adopt', { modelId: defaultModelId })
        .then(async (adopted) => {
          if (!adopted || currentScope.current !== status.scopeId) return
          const model = await dataApiService.get(`/models/${defaultModelId}`).catch(() => undefined)
          if (currentScope.current !== status.scopeId) return
          // The user may have replaced every adopted default while the model name was loading.
          if (
            preferenceService.getCachedValue('chat.default_model_id') !== defaultModelId &&
            preferenceService.getCachedValue('feature.translate.model_id') !== defaultModelId &&
            preferenceService.getCachedValue('feature.quick_assistant.model_id') !== defaultModelId
          )
            return
          toast.info(
            t('settings.subscription.default_model_switched', {
              model: model?.name?.trim() ? model.name : parseUniqueModelId(defaultModelId).modelId
            })
          )
        })
        .catch((error: unknown) => logger.warn('Failed to adopt the Cherry Cloud default model', error as Error))
    }
    const message = t('settings.subscription.activated', { plan: activePaid.plan.display_name })
    // While the China notification stream is live, the notification center announces the change instead.
    void notificationsAnnounceChanges().then((announced) => {
      if (!announced && currentScope.current === status.scopeId) toast.success(message)
    })
  }, [activePaid, receipt, t])
}

async function notificationsAnnounceChanges(): Promise<boolean> {
  if (appEditionService.getEdition() !== 'cn') return false
  return ipcApi.request('cherry_cloud.notifications.active.get').catch(() => false)
}
