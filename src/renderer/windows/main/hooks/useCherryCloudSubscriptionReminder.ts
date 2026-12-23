import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { useCherryCloudPlans } from '@renderer/hooks/useCherryCloudPlans'
import { useCherryCloudReceipt } from '@renderer/hooks/useCherryCloudReceipt'
import { ipcApi } from '@renderer/ipc'
import { appEditionService } from '@renderer/services/AppEditionService'
import { toast } from '@renderer/services/toast'
import { CHERRY_CLOUD_AUTO_MODEL_ID } from '@shared/data/presets/cherryai'

const logger = loggerService.withContext('CherryCloudSubscriptionReminder')

/**
 * One quiet baseline per account scope; only fresh subsequent plan transitions are announced. A fresh paid plan
 * silently moves Cherry-provided defaults to Auto if the first policy read after it marks Auto as the default.
 */
export function useCherryCloudSubscriptionReminder(): void {
  const { t } = useTranslation()
  const { session, activePaid } = useCherryCloudPlans()
  const { receipt, refresh } = useCherryCloudReceipt()
  const last = useRef<{ scopeId: string; paidId: string | null; observedRevision: number } | null>(null)
  const scopeId = receipt?.status.phase === 'signed-in' ? receipt.status.scopeId : null
  const currentScope = useRef<string | null>(null)
  const pendingAutoScope = useRef<string | null>(null)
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
    pendingAutoScope.current = status.scopeId
    const message = t('settings.subscription.activated', { plan: activePaid.plan.display_name })
    // While the China notification stream is live, the notification center announces the change instead.
    void notificationsAnnounceChanges().then((announced) => {
      if (!announced && currentScope.current === status.scopeId) toast.success(message)
    })
  }, [activePaid, receipt, t])
  // The policy is read beside the plans and may be published after them; the first read after activation decides.
  useEffect(() => {
    const pendingScope = pendingAutoScope.current
    if (!pendingScope) return
    if (receipt?.status.phase !== 'signed-in' || receipt.status.scopeId !== pendingScope) {
      pendingAutoScope.current = null
      return
    }
    if (!receipt.autoPolicyFollowsPlans || receipt.models.freshness === 'unknown') return
    pendingAutoScope.current = null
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
