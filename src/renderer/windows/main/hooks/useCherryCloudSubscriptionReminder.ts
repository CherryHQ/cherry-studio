import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { useCherryCloudPlans } from '@renderer/hooks/useCherryCloudPlans'
import { useCherryCloudReceipt } from '@renderer/hooks/useCherryCloudReceipt'
import { ipcApi } from '@renderer/ipc'
import { appEditionService } from '@renderer/services/AppEditionService'
import { toast } from '@renderer/services/toast'

const logger = loggerService.withContext('CherryCloudSubscriptionReminder')

/** One quiet baseline per account scope; only fresh subsequent plan transitions are announced. */
export function useCherryCloudSubscriptionReminder(): void {
  const { t } = useTranslation()
  const { session, activePaid } = useCherryCloudPlans()
  const { receipt, refresh } = useCherryCloudReceipt()
  const last = useRef<{ scopeId: string; paidId: string | null; observedRevision: number } | null>(null)
  const scopeId = receipt?.status.phase === 'signed-in' ? receipt.status.scopeId : null
  const currentScope = useRef<string | null>(null)
  // Only a browser sign-in passes through `authorizing`; a session restored at startup may follow `signed-out`.
  const sawAuthorizing = useRef(false)
  const signInScope = useRef<string | null>(null)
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
    const message = t('settings.subscription.activated', { plan: activePaid.plan.display_name })
    // While the China notification stream is live, the notification center announces the change instead.
    void notificationsAnnounceChanges().then((announced) => {
      if (!announced && currentScope.current === status.scopeId) toast.success(message)
    })
  }, [activePaid, receipt, t])
  // A sign-in waits for its first fresh model facts, then adopts their free default silently; a null default
  // skips this sign-in. Plan activation does not switch defaults.
  useEffect(() => {
    if (!receipt) return
    const status = receipt.status
    if (status.phase !== 'signed-in') {
      sawAuthorizing.current = status.phase === 'authorizing'
      signInScope.current = null
      return
    }
    if (sawAuthorizing.current) {
      sawAuthorizing.current = false
      signInScope.current = status.scopeId
    }
    if (signInScope.current !== status.scopeId) return
    if (receipt.models.freshness !== 'fresh') return
    signInScope.current = null
    const defaultModelId = receipt.models.value.defaultModelId
    if (!defaultModelId) return
    void ipcApi
      .request('cherry_cloud.default_model.adopt', { modelId: defaultModelId })
      .catch((error: unknown) =>
        logger.warn('Failed to adopt the Cherry Cloud default model at sign-in', error as Error)
      )
  }, [receipt])
}

async function notificationsAnnounceChanges(): Promise<boolean> {
  if (appEditionService.getEdition() !== 'cn') return false
  return ipcApi.request('cherry_cloud.notifications.active.get').catch(() => false)
}
