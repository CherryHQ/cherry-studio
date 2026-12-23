import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { useCherryCloudPlans } from '@renderer/hooks/useCherryCloudPlans'
import { useCherryCloudReceipt } from '@renderer/hooks/useCherryCloudReceipt'
import { ipcApi } from '@renderer/ipc'
import { appEditionService } from '@renderer/services/AppEditionService'
import { toast } from '@renderer/services/toast'
import { CHERRY_CLOUD_AUTO_MODEL_ID } from '@shared/data/presets/cherryai'
import type { CherryCloudAutoPolicy } from '@shared/ipc/schemas/cherryCloud'

const logger = loggerService.withContext('CherryCloudSubscriptionReminder')

/**
 * One quiet baseline per account scope; only fresh subsequent plan transitions are announced. A fresh paid plan
 * silently moves Cherry-provided defaults to Auto once that plan's policy marks Auto as the default.
 */
export function useCherryCloudSubscriptionReminder(): void {
  const { t } = useTranslation()
  const { session, activePaid } = useCherryCloudPlans()
  const { receipt, refresh } = useCherryCloudReceipt()
  const last = useRef<{ scopeId: string; paidId: string | null; observedRevision: number } | null>(null)
  const scopeId = receipt?.status.phase === 'signed-in' ? receipt.status.scopeId : null
  const currentScope = useRef<string | null>(null)
  const pendingAuto = useRef<{ scopeId: string; planId: string } | null>(null)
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
    pendingAuto.current = { scopeId: status.scopeId, planId: activePaid.plan.id }
    const message = t('settings.subscription.activated', { plan: activePaid.plan.display_name })
    // While the China notification stream is live, the notification center announces the change instead.
    void notificationsAnnounceChanges().then((announced) => {
      if (!announced && currentScope.current === status.scopeId) toast.success(message)
    })
  }, [activePaid, receipt, t])
  // The policy is read beside the plans and published later, so the one for the new plan may arrive after it.
  useEffect(() => {
    const pending = pendingAuto.current
    if (!pending) return
    if (receipt?.status.phase !== 'signed-in' || receipt.status.scopeId !== pending.scopeId) {
      pendingAuto.current = null
      return
    }
    const models = receipt.models.freshness === 'unknown' ? null : receipt.models.value
    const policy = models?.autoPolicy
    if (!models || !policy || policyPlanId(policy) !== pending.planId) return
    pendingAuto.current = null
    const offered = models.availableModelIds.general.includes(CHERRY_CLOUD_AUTO_MODEL_ID)
    if (!policy.autoModel.isDefault || !offered) return
    void ipcApi
      .request('cherry_cloud.default_model.adopt', { modelId: CHERRY_CLOUD_AUTO_MODEL_ID })
      .catch((error: unknown) => logger.warn('Failed to adopt Cherry Cloud Auto as the default model', error as Error))
  }, [receipt])
}

/** `version` is `scope/plan_id/revision`; a global policy has an empty plan ID. */
function policyPlanId(policy: CherryCloudAutoPolicy): string | undefined {
  return policy.version.split('/').at(-2)
}

async function notificationsAnnounceChanges(): Promise<boolean> {
  if (appEditionService.getEdition() !== 'cn') return false
  return ipcApi.request('cherry_cloud.notifications.active.get').catch(() => false)
}
