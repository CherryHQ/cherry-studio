import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { ipcApi } from '@renderer/ipc'
import {
  CHERRY_CLOUD_PROVIDER_ID,
  isManagedCherryAiProviderId,
  isManagedCherryCloudModel
} from '@shared/data/presets/cherryai'
import { createUniqueModelId, type Model } from '@shared/data/types/model'
import { createCherryCloudModelAccess } from '@shared/utils/cherryCloudModelAvailability'

import { useCherryCloudReceipt } from './useCherryCloudReceipt'

export const CHERRY_CLOUD_AVAILABILITY_KEY = 'cherry-cloud/model-availability'
const CHERRY_CLOUD_AVAILABILITY_REFRESH_INTERVAL_MS = 60_000

/**
 * Cherry Cloud's server-declared model availability, expressed in model-selector terms so no other
 * module needs to know about Cloud features. Agent pickers (`includeAgentOnlyModels`) follow the
 * server's `agent` list, every other picker its `general` list.
 */
export function useCherryCloudModelAvailability(enabled = true) {
  const { t } = useTranslation()
  const { receipt, error: receiptError } = useCherryCloudReceipt(enabled)
  const scopeId = receipt?.status.scopeId
  const { error: syncError } = useSWR(
    enabled && scopeId ? [CHERRY_CLOUD_AVAILABILITY_KEY, scopeId] : null,
    () => ipcApi.request('cherry_cloud.models.sync'),
    {
      dedupingInterval: 5_000,
      refreshInterval: CHERRY_CLOUD_AVAILABILITY_REFRESH_INTERVAL_MS,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      shouldRetryOnError: false
    }
  )
  const fact = receipt?.models
  const cloudAvailability = fact && fact.freshness !== 'unknown' ? fact.value : undefined
  const availabilityFreshness = fact?.freshness ?? 'unknown'
  const availabilityError = useMemo(
    () => (fact && fact.freshness !== 'fresh' && fact.error ? new Error(fact.error) : receiptError),
    [fact, receiptError]
  )
  const isAvailabilityLoading = enabled && availabilityFreshness === 'unknown' && !availabilityError && !syncError

  return useMemo(() => {
    const access = createCherryCloudModelAccess(fact)
    const gatewayAvailableIds = new Set(cloudAvailability?.gatewayAvailableModelIds)
    const freeModelIds = new Set(cloudAvailability?.freeModelIds)
    const settled = availabilityFreshness === 'fresh'
    const amdActivationRequiredModels = cloudAvailability?.amdActivationRequiredModels ?? []
    const signInRequiredModels = cloudAvailability?.signInRequiredModels ?? []
    const catalogModelIds = cloudAvailability?.catalogModelIds ? new Set(cloudAvailability.catalogModelIds) : null
    const amdActivationRequiredIds = new Set(
      amdActivationRequiredModels.map((model) => createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, model.id))
    )

    return {
      /** False until a server snapshot arrives, including after a status reset. */
      isAvailabilityReady: settled,
      isAvailabilityLoading,
      availabilityError,
      availabilityFreshness,
      scopeId,
      revision: receipt?.status.revision,
      /** AMD models the account must authorize with AMD before use; offered as locked rows, not stored models. */
      amdActivationRequiredModels,
      /** Standalone models a signed-out user can unlock by signing in. */
      signInRequiredModels,
      isAmdActivationRequired: (model: Pick<Model, 'id' | 'providerId'>) =>
        settled && amdActivationRequiredIds.has(model.id),
      /** A Cloud model the server no longer lists at all, so no sign-in or plan can bring it back. */
      isModelDelisted: (model: Pick<Model, 'id' | 'providerId'>) =>
        settled && isManagedCherryCloudModel(model.providerId) && !!catalogModelIds && !catalogModelIds.has(model.id),
      isModelHidden: access.isHidden,
      /** Usable through the API gateway: an entitled Cloud model the server opens to the gateway, or any other model. */
      isModelGatewayAvailable: (model: Pick<Model, 'id' | 'providerId'>) =>
        !isManagedCherryCloudModel(model.providerId) || (settled && gatewayAvailableIds.has(model.id)),
      /** Unusable here per a settled snapshot: signed out, not entitled, or not enabled for this module. */
      isModelLocked: (model: Pick<Model, 'id' | 'providerId'>, includeAgentOnlyModels: boolean) =>
        settled && access.isHidden(model, includeAgentOnlyModels),
      /** The built-in CherryAI models and Cloud models granted only by a free plan. */
      isModelFree: (model: Pick<Model, 'id' | 'providerId'>) =>
        isManagedCherryAiProviderId(model.providerId) || freeModelIds.has(model.id),
      isModelUnavailable: access.isUnavailable,
      getModelDescription: (model: Pick<Model, 'id' | 'providerId' | 'description'>): string | undefined => {
        if (!isManagedCherryCloudModel(model.providerId)) return undefined
        const isFree = freeModelIds.has(model.id)
        if (access.isUnavailable(model)) {
          return t(isFree ? 'models.detail.free_quota_exhausted' : 'models.detail.quota_exhausted')
        }
        // Cloud's own text, such as Auto's description from its policy.
        if (!isFree) return model.description || undefined
        return t(
          access.isHidden(model, false)
            ? 'models.detail.limited_time_free_agent_only'
            : 'models.detail.limited_time_free'
        )
      }
    }
  }, [
    fact,
    cloudAvailability,
    availabilityError,
    availabilityFreshness,
    isAvailabilityLoading,
    receipt?.status.revision,
    scopeId,
    t
  ])
}
