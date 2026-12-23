import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { cacheService } from '@data/CacheService'
import { preferenceService } from '@data/PreferenceService'
import { loggerService } from '@logger'
import { useCherryCloudPlans } from '@renderer/hooks/useCherryCloudPlans'
import { useCherryCloudReceipt } from '@renderer/hooks/useCherryCloudReceipt'
import { ipcApi } from '@renderer/ipc'
import { appEditionService } from '@renderer/services/AppEditionService'
import { toast } from '@renderer/services/toast'
import { CHERRY_CLOUD_AUTO_MODEL_ID } from '@shared/data/presets/cherryai'

const logger = loggerService.withContext('CherryCloudSubscriptionReminder')

const PENDING_AUTO_KEY = 'feature.cherry_cloud.pending_auto_default'
const readDefaultModels = () =>
  (['chat.default_model_id', 'feature.translate.model_id', 'feature.quick_assistant.model_id'] as const).map(
    (key) => preferenceService.getCachedValue(key) ?? null
  )

/**
 * One quiet baseline per account scope; only fresh subsequent plan transitions are announced. A fresh paid plan
 * silently moves Cherry-provided defaults to Auto if the first policy read after it marks Auto as the default
 * and the user has not changed a default meanwhile. The wait is persisted, so it survives a reload or restart.
 */
export function useCherryCloudSubscriptionReminder(): void {
  const { t } = useTranslation()
  const { session, activePaid } = useCherryCloudPlans()
  const { receipt, refresh } = useCherryCloudReceipt()
  const last = useRef<{ scopeId: string; paidId: string | null; observedRevision: number } | null>(null)
  const scopeId = receipt?.status.phase === 'signed-in' ? receipt.status.scopeId : null
  const currentScope = useRef<string | null>(null)
  const sawSignedIn = useRef(false)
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
    if (status.accountId) {
      cacheService.setPersist(PENDING_AUTO_KEY, { accountId: status.accountId, defaultModelIds: readDefaultModels() })
    }
    const message = t('settings.subscription.activated', { plan: activePaid.plan.display_name })
    // While the China notification stream is live, the notification center announces the change instead.
    void notificationsAnnounceChanges().then((announced) => {
      if (!announced && currentScope.current === status.scopeId) toast.success(message)
    })
  }, [activePaid, receipt, t])
  // The policy is published after the plans that announce a plan; the first read after them decides once.
  useEffect(() => {
    if (!receipt) return
    const status = receipt.status
    const pending = cacheService.getPersist(PENDING_AUTO_KEY)
    if (status.phase !== 'signed-in') {
      // A session restored at startup may follow `signed-out`; only a sign-out after a sign-in drops the wait.
      if (sawSignedIn.current && pending) cacheService.setPersist(PENDING_AUTO_KEY, null)
      sawSignedIn.current = false
      return
    }
    sawSignedIn.current = true
    if (!pending) return
    if (pending.accountId !== status.accountId) {
      cacheService.setPersist(PENDING_AUTO_KEY, null)
      return
    }
    if (!receipt.autoPolicyFollowsPlans || receipt.models.freshness === 'unknown') return
    cacheService.setPersist(PENDING_AUTO_KEY, null)
    // A default changed while the policy was pending is the user's choice, even on another Cherry-provided model.
    if (readDefaultModels().some((value, index) => value !== pending.defaultModelIds[index])) return
    const { autoPolicy, availableModelIds } = receipt.models.value
    if (!autoPolicy?.autoModel.isDefault || !availableModelIds.general.includes(CHERRY_CLOUD_AUTO_MODEL_ID)) return
    void ipcApi
      .request('cherry_cloud.default_model.adopt', { modelId: CHERRY_CLOUD_AUTO_MODEL_ID })
      .catch((error: unknown) => logger.warn('Failed to adopt Cherry Cloud Auto as the default model', error as Error))
  }, [receipt])
}

async function notificationsAnnounceChanges(): Promise<boolean> {
  if (appEditionService.getEdition() !== 'cn') return false
  return ipcApi.request('cherry_cloud.notifications.active.get').catch(() => false)
}
