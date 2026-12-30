import { first } from 'es-toolkit/compat'
import { EyeOff, Pin } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Avatar, AvatarFallback, Button, Tooltip } from '@cherrystudio/ui'
import { useIcon } from '@cherrystudio/ui/icons'
import { cn } from '@cherrystudio/ui/lib/utils'
import {
  ModelSelector,
  ModelSelectorDetailCardContent,
  getProviderDisplayName,
  type ModelSelectorActionItem,
  type ModelSelectorProps
} from '@renderer/components/ModelSelector'
import { ModelTag, SubscriptionTag } from '@renderer/components/tags/Model'
import { useCherryCloudAmdStatus } from '@renderer/hooks/useCherryCloudAmdStatus'
import { useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { startCherryCloudSubscription } from '@renderer/services/cherryCloudSubscription'
import { getModelLogoRef } from '@renderer/utils/model'
import {
  CHERRY_CLOUD_AUTO_MODEL_ID,
  CHERRY_CLOUD_PROVIDER_ID,
  CHERRYAI_PROVIDER_ID,
  isManagedCherryAiProviderId
} from '@shared/data/presets/cherryai'
import { type Model, parseUniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { getAmdActionLabelKey, openAmdRegistration } from './amdFreeModels'
import { signInForModel, signInFromPicker } from './signInForModel'
import {
  CHERRY_CLOUD_SELECTOR_PROVIDER_IDS,
  type CherryCloudOfferKind,
  isCherryCloudChatOffer,
  useCherryCloudModelSelectorOffers,
  useCherryCloudModelSelectorPolicy,
  type CherryCloudOfferFilter
} from './useCherryCloudModelSelectorData'

type WithoutComposition<T> = T extends unknown ? Omit<T, 'composition'> : never
export type CherryCloudModelSelectorProps = WithoutComposition<ModelSelectorProps> & {
  offerFilter?: CherryCloudOfferFilter
  showSubscriptionOffers?: boolean
  /** The picked model serves only utility tasks, which may use the built-in CherryAI model signed out. */
  forUtilityTask?: boolean
}

function OfferIcon({ id, name }: { id: string; name: string }) {
  const icon = useIcon(getModelLogoRef({ id, name }, CHERRY_CLOUD_PROVIDER_ID))
  return icon ? (
    <icon.Avatar size={24} className="border border-border" />
  ) : (
    <Avatar size="sm" className="border border-border">
      <AvatarFallback>{first(name) || 'M'}</AvatarFallback>
    </Avatar>
  )
}

/** Composes Cloud entitlement and subscription presentation around the domain-blind selector. */
export function CherryCloudModelSelector(props: CherryCloudModelSelectorProps) {
  const {
    offerFilter = isCherryCloudChatOffer,
    showSubscriptionOffers = true,
    forUtilityTask = false,
    ...selectorProps
  } = props
  const { filter, includeAgentOnlyModels, visibilityFilter: callerVisibilityFilter } = props
  const [internalOpen, setInternalOpen] = useState(false)
  const open = props.open ?? internalOpen
  const [activated, setActivated] = useState(open)
  const enabled = open || (props.mountStrategy === 'lazy-keep' && activated)
  useEffect(() => {
    if (open) setActivated(true)
  }, [open])
  const { t } = useTranslation()
  const {
    modelFilter,
    visibilityFilter,
    getModelPresentation,
    availability,
    prioritizedProviderIds,
    isCherryAIPinned,
    setCherryAIPinned,
    isCherryAIHidden,
    setCherryAIHidden
  } = useCherryCloudModelSelectorPolicy({
    enabled,
    includeAgentOnlyModels: includeAgentOnlyModels,
    filter: filter,
    visibilityFilter: callerVisibilityFilter,
    prioritizedProviderIds: props.prioritizedProviderIds
  })
  const { offers, paidPlan, activePaid, activePlanModelIds, canOfferSubscription, signedOut } =
    useCherryCloudModelSelectorOffers(enabled, includeAgentOnlyModels ?? false, offerFilter, showSubscriptionOffers)
  const { isAvailabilityReady, isModelHidden } = availability
  const amdStatus = useCherryCloudAmdStatus(enabled && offers.some(({ kind }) => kind === 'amd'))
  const { providers } = useProviders({ enabled: true }, { enabled })
  const { models } = useModels({ enabled: true }, { fetchEnabled: enabled })
  const provider =
    providers.find((item) => item.id === CHERRY_CLOUD_PROVIDER_ID) ??
    providers.find((item) => item.id === CHERRYAI_PROVIDER_ID)
  const propsOnOpenChange = props.onOpenChange
  const propsOpen = props.open
  const onOpenChange = useCallback(
    (next: boolean) => {
      if (propsOpen === undefined) setInternalOpen(next)
      propsOnOpenChange?.(next)
    },
    [propsOnOpenChange, propsOpen]
  )
  const subscribe = useCallback(() => {
    onOpenChange(false)
    void startCherryCloudSubscription()
  }, [onOpenChange])
  // An empty list offers Subscribe even signed out (Main signs in first); the header link waits for sign-in,
  // since signed-out locked rows already lead there. Hidden CherryAI group suppresses the prompt entirely.
  const subscribeEntry = useMemo(
    () =>
      canOfferSubscription && !isCherryAIHidden ? (
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-link hover:underline focus-visible:underline focus-visible:outline-hidden"
          onClick={(event) => {
            event.stopPropagation()
            subscribe()
          }}>
          {t('settings.subscription.go_to_subscribe')}
        </button>
      ) : null,
    [canOfferSubscription, isCherryAIHidden, subscribe, t]
  )
  const selectAfterSignIn = (model: Model) => {
    if (selectorProps.multiple) return
    if (selectorProps.selectionType === 'id') selectorProps.onSelect(model.id)
    else selectorProps.onSelect(model)
  }
  const selectAfterSignInRef = useRef(selectAfterSignIn)
  selectAfterSignInRef.current = selectAfterSignIn
  const presentModel = useCallback(
    (model: Model, modelProvider: Provider) => {
      const presentation = getModelPresentation(model, modelProvider)
      // Main refuses conversations on the built-in CherryAI models while signed out, so they act like the sign-in rows.
      if (signedOut && !forUtilityTask && isManagedCherryAiProviderId(model.providerId)) {
        return {
          ...presentation,
          badge: <SubscriptionTag size={9} label={t('settings.subscription.sign_in')} className="h-full" />,
          description: t('chat.input.quota_notice.sign_in_required'),
          onAction: () => void signInFromPicker().then((signedIn) => signedIn && selectAfterSignInRef.current(model))
        }
      }
      // A subscribed plan model ends its row with the plan's name, where a free model shows Free.
      // Auto is in no plan's model list, so a paid Auto takes the plan's name whenever plan rows show it.
      if (
        activePaid &&
        model.providerId === CHERRY_CLOUD_PROVIDER_ID &&
        (model.id === CHERRY_CLOUD_AUTO_MODEL_ID
          ? activePlanModelIds.size > 0
          : activePlanModelIds.has(parseUniqueModelId(model.id).modelId)) &&
        !presentation.tags.includes('free')
      ) {
        return {
          ...presentation,
          endBadge: <SubscriptionTag size={9} locked={false} label={activePaid.plan.display_name} className="h-full" />
        }
      }
      return presentation
    },
    [activePaid, activePlanModelIds, forUtilityTask, getModelPresentation, signedOut, t]
  )
  const actions = useMemo<ModelSelectorActionItem[]>(() => {
    const lockedRows = {
      sign_in: {
        label: t('settings.subscription.sign_in'),
        description: t('chat.input.quota_notice.sign_in_required'),
        // Free models sort with the owned free models, ahead of subscription offers.
        priority: 1
      },
      subscription: { label: undefined, description: undefined, priority: 0 },
      amd: { label: t(getAmdActionLabelKey(amdStatus)), description: t('models.amd_free.sign_in_hint'), priority: 2 }
    } satisfies Record<CherryCloudOfferKind, { label?: string; description?: string; priority: number }>
    return !provider || (!isAvailabilityReady && !signedOut)
      ? []
      : offers.flatMap(({ kind, offer, modelId, tags: capabilityTags }) => {
          const owned = models.some(
            (model) =>
              model.id === modelId &&
              !isModelHidden(model, includeAgentOnlyModels ?? false) &&
              (filter?.(model, provider) ?? true)
          )
          if (owned) return []
          const row = lockedRows[kind]
          const tags = kind === 'subscription' ? capabilityTags : (['free', ...capabilityTags] as const)
          // Free ends the row, as on model rows; filters and the detail card keep the order above.
          const rowTags = kind === 'subscription' ? capabilityTags : ([...capabilityTags, 'free'] as const)
          return [
            {
              key: `offer-${modelId}`,
              type: 'action',
              groupId: CHERRYAI_PROVIDER_ID,
              providerId: CHERRY_CLOUD_PROVIDER_ID,
              label: offer.display_name,
              searchId: modelId,
              tags: [...tags],
              leading: <OfferIcon id={modelId} name={offer.display_name} />,
              trailing: (
                <div className="ml-2 flex h-[18px] max-w-[65%] shrink-0 items-center justify-end gap-1 overflow-hidden">
                  <SubscriptionTag size={9} label={row.label} className="h-full" />
                  {rowTags.map((tag) => (
                    <ModelTag
                      key={tag}
                      tag={tag}
                      size={9}
                      showLabel={false}
                      showTooltip
                      className="h-full items-center"
                    />
                  ))}
                </div>
              ),
              detail: (
                <ModelSelectorDetailCardContent
                  name={offer.display_name}
                  modelIdentifier={offer.id}
                  providerName={getProviderDisplayName(provider)}
                  tags={[...tags]}
                  description={row.description}
                />
              ),
              priority: row.priority,
              onAction: () => {
                if (kind === 'sign_in') {
                  void signInForModel(modelId, includeAgentOnlyModels ?? false).then(
                    (model) => model && selectAfterSignInRef.current(model)
                  )
                } else if (kind === 'amd') void openAmdRegistration(offer.id)
                else void startCherryCloudSubscription()
              }
            }
          ]
        })
  }, [
    isAvailabilityReady,
    isModelHidden,
    models,
    offers,
    signedOut,
    filter,
    includeAgentOnlyModels,
    provider,
    amdStatus,
    t
  ])
  const pinLabel = t(isCherryAIPinned ? 'selector.common.unpin' : 'selector.common.pin')
  const hideLabel = t('selector.cherryai.hide')
  const composition = useMemo(
    () => ({
      getModelPresentation: presentModel,
      actions,
      providerGroups: [
        {
          id: CHERRYAI_PROVIDER_ID,
          providerIds: CHERRY_CLOUD_SELECTOR_PROVIDER_IDS,
          titleAction: (
            <span className="flex shrink-0 items-center gap-0.5">
              <Tooltip content={pinLabel} delay={500}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={pinLabel}
                  aria-pressed={isCherryAIPinned}
                  className="size-4 shrink-0 p-0 text-muted-foreground opacity-0 transition hover:opacity-100! focus-visible:opacity-100! group-hover:opacity-60 [&>svg]:translate-y-[1.5px]"
                  onClick={() => setCherryAIPinned((pinned) => !pinned)}>
                  <Pin className={cn('block size-3', isCherryAIPinned && '-rotate-45')} />
                </Button>
              </Tooltip>
              <Tooltip content={hideLabel} delay={500}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={hideLabel}
                  className="size-4 shrink-0 p-0 text-muted-foreground opacity-0 transition hover:opacity-100! focus-visible:opacity-100! group-hover:opacity-60"
                  onClick={() => setCherryAIHidden(true)}>
                  <EyeOff className="block size-3" />
                </Button>
              </Tooltip>
            </span>
          ),
          // The header names the plan only when no row can: its models are unknown or not yet active.
          // A hidden CherryAI group suppresses the header entirely.
          trailing: isCherryAIHidden ? null : paidPlan && activePlanModelIds.size === 0 ? (
            <span className="truncate rounded-full border border-border px-1.5 font-medium text-[10px] text-foreground leading-4">
              {paidPlan.plan.display_name}
            </span>
          ) : paidPlan || signedOut ? null : (
            subscribeEntry
          )
        }
      ],
      emptyContent: subscribeEntry
    }),
    [
      actions,
      activePlanModelIds,
      hideLabel,
      isCherryAIHidden,
      isCherryAIPinned,
      paidPlan,
      pinLabel,
      presentModel,
      setCherryAIHidden,
      setCherryAIPinned,
      signedOut,
      subscribeEntry
    ]
  )
  return (
    <ModelSelector
      {...selectorProps}
      open={open}
      onOpenChange={onOpenChange}
      filter={modelFilter}
      visibilityFilter={visibilityFilter}
      prioritizedProviderIds={prioritizedProviderIds}
      composition={composition}
    />
  )
}
