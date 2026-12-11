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
import { isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import { isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

const logger = loggerService.withContext('CherryCloudSubscriptionReminder')
const DEFAULT_MODEL_KEYS = {
  chat: 'chat.default_model_id',
  quickAssistant: 'feature.quick_assistant.model_id',
  translate: 'feature.translate.model_id'
} as const

/** One quiet baseline per account scope; only fresh subsequent plan transitions are announced. */
export function useCherryCloudSubscriptionReminder(): void {
  const { t } = useTranslation()
  const { session, activePaid } = useCherryCloudPlans()
  const { receipt, refresh } = useCherryCloudReceipt()
  const last = useRef<{ scopeId: string; paidId: string | null; observedRevision: number } | null>(null)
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
      void adoptCloudDefaultModel(defaultModelId)
        .then(async (adopted) => {
          if (!adopted) return
          const model = await dataApiService.get(`/models/${defaultModelId}`).catch(() => undefined)
          toast.info(
            t('settings.subscription.default_model_switched', {
              model: model?.name ?? parseUniqueModelId(defaultModelId).modelId
            })
          )
        })
        .catch((error: unknown) => logger.warn('Failed to adopt the Cherry Cloud default model', error as Error))
    }
    const message = t('settings.subscription.activated', { plan: activePaid.plan.display_name })
    // While the China notification stream is live, the notification center announces the change instead.
    void notificationsAnnounceChanges().then((announced) => {
      if (!announced) toast.success(message)
    })
  }, [activePaid, receipt, t])
}

/**
 * Moves defaults still on a Cherry-provided model to the catalog default a new plan unlocks, and fills unset chat
 * and translate defaults. An unset quick assistant model already follows the chat default, so it stays unset;
 * Translate has no such fallback. Resolves whether any default changed.
 */
async function adoptCloudDefaultModel(defaultModelId: UniqueModelId): Promise<boolean> {
  const current = await preferenceService.getMultiple(DEFAULT_MODEL_KEYS)
  const updates = Object.fromEntries(
    Object.entries(DEFAULT_MODEL_KEYS)
      .filter(([alias]) => {
        const value = current[alias as keyof typeof DEFAULT_MODEL_KEYS]
        if (value === null) return alias !== 'quickAssistant'
        return (
          value !== defaultModelId &&
          isUniqueModelId(value) &&
          isManagedCherryProviderId(parseUniqueModelId(value).providerId)
        )
      })
      .map(([, key]) => [key, defaultModelId])
  )
  if (Object.keys(updates).length === 0) return false
  await preferenceService.setMultiple(updates)
  return true
}

async function notificationsAnnounceChanges(): Promise<boolean> {
  if (appEditionService.getEdition() !== 'cn') return false
  return ipcApi.request('cherry_cloud.notifications.active.get').catch(() => false)
}
