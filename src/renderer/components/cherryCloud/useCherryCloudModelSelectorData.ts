import { uniqBy } from 'es-toolkit/compat'
import { useCallback, useEffect, useMemo } from 'react'
import useSWR from 'swr'

import { usePersistCache } from '@data/hooks/useCache'
import {
  useModelSelectorData,
  type ModelSelectorFilter,
  type UseModelSelectorDataOptions
} from '@renderer/components/ModelSelector'
import { getModelDisplayTags, MODEL_DISPLAY_CAPABILITY_TAGS } from '@renderer/components/tags/Model'
import {
  isManagedCherryLocalAgentModel,
  type LocalAgentModelOption
} from '@renderer/hooks/agent/useLocalAgentModelSelection'
import { useCherryCloudModelAvailability } from '@renderer/hooks/useCherryCloudModelAvailability'
import { useCherryCloudPlans } from '@renderer/hooks/useCherryCloudPlans'
import { useProviders } from '@renderer/hooks/useProvider'
import { ipcApi } from '@renderer/ipc'
import {
  CHERRY_CLOUD_AUTO_MODEL_ID,
  CHERRY_CLOUD_PROVIDER_ID,
  CHERRYAI_PROVIDER_ID,
  isManagedCherryProviderId
} from '@shared/data/presets/cherryai'
import { createUniqueModelId, MODEL_CAPABILITY, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { CherryCloudPlanModel } from '@shared/ipc/schemas/cherryCloud'

export type CherryCloudOfferFilter = (offer: CherryCloudPlanModel) => boolean

export const CHERRY_CLOUD_SELECTOR_PROVIDER_IDS = [CHERRYAI_PROVIDER_ID, CHERRY_CLOUD_PROVIDER_ID] as const
const NON_CHAT_CAPABILITIES = new Set<string>([
  MODEL_CAPABILITY.EMBEDDING,
  MODEL_CAPABILITY.RERANK,
  MODEL_CAPABILITY.IMAGE_GENERATION,
  MODEL_CAPABILITY.VIDEO_GENERATION,
  MODEL_CAPABILITY.AUDIO_GENERATION,
  MODEL_CAPABILITY.AUDIO_TRANSCRIPT
])

export const isCherryCloudChatOffer: CherryCloudOfferFilter = (offer) =>
  !(offer.capabilities ?? []).some((capability) => NON_CHAT_CAPABILITIES.has(capability))

/**
 * Display-only visibility rule for the built-in CherryAI group (persisted): hides both
 * managed providers (`cherryai` and `cherryai-subscription`) from picker rows when the
 * user hides them. Unlike the policy `modelFilter`, this never touches
 * `selectableModelsById`, so hiding CherryAI cannot drop an already-selected hidden
 * model from object-valued multi-select emissions — and the same hook can back raw
 * `ModelSelector` call sites (e.g. the profile pane) that bypass the Cloud policy.
 * Survives restart via persist cache and is independent of server entitlement sync,
 * which would otherwise re-enable DB rows on every reconcile.
 */
export function useCherryAIModelVisibilityFilter(): ModelSelectorFilter {
  const [isCherryAIHidden] = usePersistCache('ui.model_selector.cherryai_hidden')
  return useCallback<ModelSelectorFilter>(
    (model) => !isCherryAIHidden || !isManagedCherryProviderId(model.providerId),
    [isCherryAIHidden]
  )
}

/**
 * Display-only counterpart of {@link useCherryAIModelVisibilityFilter} for local-agent
 * picker options, which carry gateway/session identities instead of DB `Model`s.
 * Hides built-in CherryAI rows from the local-agent conversation picker and settings
 * list without touching selection resolution in `useLocalAgentModelSelection`.
 */
export function useCherryAILocalAgentModelVisibilityFilter(): (model: LocalAgentModelOption) => boolean {
  const [isCherryAIHidden] = usePersistCache('ui.model_selector.cherryai_hidden')
  return useCallback(
    (model: LocalAgentModelOption) => !isCherryAIHidden || !isManagedCherryLocalAgentModel(model),
    [isCherryAIHidden]
  )
}

export function useCherryCloudModelSelectorPolicy({
  enabled = true,
  includeAgentOnlyModels = false,
  filter,
  prioritizedProviderIds,
  visibilityFilter: callerVisibilityFilter
}: Pick<
  UseModelSelectorDataOptions,
  'enabled' | 'includeAgentOnlyModels' | 'filter' | 'prioritizedProviderIds' | 'visibilityFilter'
>) {
  const availability = useCherryCloudModelAvailability(enabled)
  const [isCherryAIPinned, setCherryAIPinned] = usePersistCache('ui.model_selector.cherryai_pinned')
  const [isCherryAIHidden, setCherryAIHidden] = usePersistCache('ui.model_selector.cherryai_hidden')
  const { providers } = useProviders({ enabled: true }, { enabled })
  const orderedProviderIds = useMemo(() => {
    if (isCherryAIPinned) return [...CHERRY_CLOUD_SELECTOR_PROVIDER_IDS, ...(prioritizedProviderIds ?? [])]

    const otherProviderIds = [...(prioritizedProviderIds ?? []), ...providers.map(({ id }) => id)].filter(
      (id) => !CHERRY_CLOUD_SELECTOR_PROVIDER_IDS.some((cloudId) => cloudId === id)
    )
    return [...otherProviderIds, ...CHERRY_CLOUD_SELECTOR_PROVIDER_IDS]
  }, [isCherryAIPinned, prioritizedProviderIds, providers])
  const { isModelHidden, isModelFree, getModelDescription, isModelUnavailable } = availability
  const cherryAIVisibilityFilter = useCherryAIModelVisibilityFilter()
  const visibilityFilter = useCallback<ModelSelectorFilter>(
    (model, provider) =>
      cherryAIVisibilityFilter(model, provider) && (callerVisibilityFilter?.(model, provider) ?? true),
    [cherryAIVisibilityFilter, callerVisibilityFilter]
  )
  const modelFilter = useCallback<ModelSelectorFilter>(
    (model, provider) => !isModelHidden(model, includeAgentOnlyModels) && (filter?.(model, provider) ?? true),
    [isModelHidden, filter, includeAgentOnlyModels]
  )
  const getModelPresentation = useCallback(
    (model: Model, provider: Provider) => {
      const staticTags = getModelDisplayTags(model, undefined, provider)
      const tags = isModelFree(model) && !staticTags.includes('free') ? [...staticTags, 'free' as const] : staticTags
      return {
        tags,
        description: getModelDescription(model),
        disabled: isModelUnavailable(model),
        // Auto leads the Cloud models; the stored rows keep the order they were synced in.
        priority: model.id === CHERRY_CLOUD_AUTO_MODEL_ID ? -1 : isModelFree(model) ? 1 : 0
      }
    },
    [getModelDescription, isModelFree, isModelUnavailable]
  )
  return {
    availability,
    modelFilter,
    visibilityFilter,
    getModelPresentation,
    prioritizedProviderIds: orderedProviderIds,
    isCherryAIPinned,
    setCherryAIPinned,
    isCherryAIHidden,
    setCherryAIHidden
  }
}

/** Cloud-aware resolution for consumers that classify saved selections without rendering a picker. */
export function useCherryCloudModelSelectorData(options: UseModelSelectorDataOptions) {
  const { availability, modelFilter, visibilityFilter, getModelPresentation, prioritizedProviderIds } =
    useCherryCloudModelSelectorPolicy(options)
  const composition = useMemo(
    () => ({
      getModelPresentation,
      providerGroups: [{ id: CHERRYAI_PROVIDER_ID, providerIds: CHERRY_CLOUD_SELECTOR_PROVIDER_IDS }]
    }),
    [getModelPresentation]
  )
  const data = useModelSelectorData({
    ...options,
    filter: modelFilter,
    visibilityFilter,
    prioritizedProviderIds,
    composition
  })
  return {
    ...data,
    cloudAvailabilityReady: availability.isAvailabilityReady,
    cloudAvailabilityError: availability.availabilityError
  }
}

/** What a locked row asks of the user: sign in for a free model, subscribe, or authorize AMD. */
export type CherryCloudOfferKind = 'sign_in' | 'subscription' | 'amd'

export function useCherryCloudModelSelectorOffers(
  enabled: boolean,
  includeAgentOnlyModels: boolean,
  offerFilter: CherryCloudOfferFilter,
  showOffers: boolean
) {
  const { session, plansQuery, activePaid, upcomingPaid, isPlansReady } = useCherryCloudPlans(enabled)
  const { amdActivationRequiredModels, signInRequiredModels } = useCherryCloudModelAvailability(enabled)
  const [cachedPlanModels, setCachedPlanModels] = usePersistCache('ui.cherry_cloud.plan_models')
  // User-hidden CherryAI group: suppress all locked rows (sign-in / subscription / AMD)
  // so no Cherry entry reappears as an offer. Persisted, survives restart.
  const [isCherryAIHidden] = usePersistCache('ui.model_selector.cherryai_hidden')
  const effectiveShowOffers = showOffers && !isCherryAIHidden
  const livePlanModels = useMemo(
    () =>
      plansQuery.data &&
      uniqBy(
        plansQuery.data.available_plans.filter((plan) => !plan.is_free).flatMap((plan) => plan.models ?? []),
        (model) => model.id
      ),
    [plansQuery.data]
  )
  useEffect(() => {
    if (livePlanModels && isPlansReady) setCachedPlanModels(livePlanModels)
  }, [isPlansReady, livePlanModels, setCachedPlanModels])
  const signedOut = session.status?.phase === 'signed-out'
  const { data: publicPlans } = useSWR(
    enabled && effectiveShowOffers && signedOut ? 'cherry-cloud/public-plans' : null,
    () => ipcApi.request('cherry_cloud.public_plans.get'),
    { shouldRetryOnError: false }
  )
  const paidPlan = activePaid ?? upcomingPaid
  // Raw Cloud model ids, kept unconverted: the plans schema accepts ids `createUniqueModelId` rejects.
  // An entitlement may omit its model list; then the catalog plan, then its quota pools name the models.
  const activePlanModelIds = useMemo(() => {
    if (!activePaid) return new Set<string>()
    const planModels =
      activePaid.plan.models ?? plansQuery.data?.available_plans.find((plan) => plan.id === activePaid.plan.id)?.models
    return new Set(planModels?.map((model) => model.id) ?? activePaid.quota_pools.flatMap((pool) => pool.model_ids))
  }, [activePaid, plansQuery.data])
  const canOfferSubscription = effectiveShowOffers && (signedOut || (isPlansReady && !paidPlan))
  const offers = useMemo(() => {
    const publicModels = (free: boolean) =>
      publicPlans?.plans.filter((plan) => plan.is_free === free).flatMap((plan) => plan.models)
    const subscriptionModels = canOfferSubscription
      ? signedOut
        ? (publicModels(false) ?? cachedPlanModels)
        : (livePlanModels ?? [])
      : []
    const candidates: { kind: CherryCloudOfferKind; offer: CherryCloudPlanModel }[] = effectiveShowOffers
      ? [
          ...[...(signedOut ? (publicModels(true) ?? []) : []), ...signInRequiredModels].map((offer) => ({
            kind: 'sign_in' as const,
            offer
          })),
          ...subscriptionModels.map((offer) => ({ kind: 'subscription' as const, offer })),
          ...amdActivationRequiredModels.map((offer) => ({ kind: 'amd' as const, offer }))
        ]
      : []
    // A model in a free plan is offered as free, never as a reason to subscribe.
    return uniqBy(candidates, ({ offer }) => offer.id)
      .filter(({ offer }) => {
        const features = new Set(offer.available_features)
        return (
          (includeAgentOnlyModels ? features.has('agent') : features.has('chat') && features.has('translate')) &&
          isCherryCloudChatOffer(offer) &&
          offerFilter(offer)
        )
      })
      .map(({ kind, offer }) => ({
        kind,
        offer,
        modelId: createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, offer.id),
        tags: MODEL_DISPLAY_CAPABILITY_TAGS.filter((tag) => offer.capabilities?.includes(tag))
      }))
  }, [
    effectiveShowOffers,
    canOfferSubscription,
    signedOut,
    publicPlans,
    cachedPlanModels,
    livePlanModels,
    amdActivationRequiredModels,
    signInRequiredModels,
    includeAgentOnlyModels,
    offerFilter
  ])
  return { offers, paidPlan, activePaid, activePlanModelIds, canOfferSubscription, signedOut, isCherryAIHidden }
}
