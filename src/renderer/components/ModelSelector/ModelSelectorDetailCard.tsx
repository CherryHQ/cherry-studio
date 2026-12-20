import type { TFunction } from 'i18next'
import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { memo, useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { HoverCard, HoverCardContent, HoverCardTrigger } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { getModelDisplayTags, ModelTag, type ModelDisplayTag } from '@renderer/components/tags/Model'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { SERVICE_TIER_LABEL_KEYS } from '@renderer/utils/reasoning'
import { deriveThinkingOptions } from '@shared/ai/reasoning'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { ModelSelectorModelItem } from './types'
import { getProviderDisplayName } from './utils'
import { resolveWebSearchCapabilityState, type WebSearchCapabilityState } from './webSearchCapability'

type HoverCardPortalContainer = ComponentPropsWithoutRef<typeof HoverCardContent>['portalContainer']
type HoverCardSide = NonNullable<ComponentPropsWithoutRef<typeof HoverCardContent>['side']>
type HorizontalHoverCardSide = Extract<HoverCardSide, 'left' | 'right'>
type HoverCardAlign = NonNullable<ComponentPropsWithoutRef<typeof HoverCardContent>['align']>

const NUMBER_FORMATTER = new Intl.NumberFormat(undefined)
const DETAIL_CARD_TARGET_WIDTH = 336
const DETAIL_CARD_SIDE_OFFSET = 8
const DETAIL_CARD_COLLISION_PADDING = 12
const DETAIL_CARD_OPEN_DELAY = 1500
const REASONING_EFFORT_LABEL_KEYS: Record<string, string> = {
  auto: 'assistants.settings.reasoning_effort.auto',
  default: 'assistants.settings.reasoning_effort.default',
  high: 'assistants.settings.reasoning_effort.high',
  low: 'assistants.settings.reasoning_effort.low',
  max: 'assistants.settings.reasoning_effort.max',
  medium: 'assistants.settings.reasoning_effort.medium',
  minimal: 'assistants.settings.reasoning_effort.minimal',
  none: 'assistants.settings.reasoning_effort.off',
  ultra: 'assistants.settings.reasoning_effort.ultra',
  xhigh: 'assistants.settings.reasoning_effort.xhigh'
}

const IMAGE_MODE_LABEL_KEYS: Record<string, string> = {
  edit: 'paintings.mode.edit',
  generate: 'paintings.mode.generate',
  merge: 'paintings.mode.merge',
  remix: 'paintings.mode.remix',
  upscale: 'paintings.mode.upscale'
}

function formatNumber(value: number | null | undefined): string | undefined {
  return value == null ? undefined : NUMBER_FORMATTER.format(value)
}

function getViewportSize() {
  if (typeof window === 'undefined') {
    return { width: 0, height: 0 }
  }

  return {
    width: document.documentElement.clientWidth || window.innerWidth,
    height: document.documentElement.clientHeight || window.innerHeight
  }
}

function getAvailableSpaceForSide(
  triggerRect: DOMRect,
  side: HorizontalHoverCardSide,
  viewport: { width: number; height: number }
) {
  switch (side) {
    case 'right':
      return viewport.width - triggerRect.right - DETAIL_CARD_SIDE_OFFSET - DETAIL_CARD_COLLISION_PADDING
    case 'left':
      return triggerRect.left - DETAIL_CARD_SIDE_OFFSET - DETAIL_CARD_COLLISION_PADDING
  }
}

function getDetailCardSide(trigger: HTMLElement): HoverCardSide {
  const triggerRect = trigger.getBoundingClientRect()
  const viewport = getViewportSize()
  const rightSpace = getAvailableSpaceForSide(triggerRect, 'right', viewport)
  const leftSpace = getAvailableSpaceForSide(triggerRect, 'left', viewport)

  if (rightSpace >= DETAIL_CARD_TARGET_WIDTH) {
    return 'right'
  }

  if (leftSpace >= DETAIL_CARD_TARGET_WIDTH) {
    return 'left'
  }

  // Neither horizontal side fits the card: stacking it keeps the whole viewport width available,
  // where a side placement would squeeze the wrapping values into one character per line.
  const topSpace = triggerRect.top - DETAIL_CARD_SIDE_OFFSET - DETAIL_CARD_COLLISION_PADDING
  const bottomSpace = viewport.height - triggerRect.bottom - DETAIL_CARD_SIDE_OFFSET - DETAIL_CARD_COLLISION_PADDING
  return bottomSpace >= topSpace ? 'bottom' : 'top'
}

function getDetailCardAlign(): HoverCardAlign {
  return 'start'
}

function compactList(values: readonly string[] | undefined, limit = 3): string | undefined {
  if (!values?.length) {
    return undefined
  }

  const visibleValues = values.slice(0, limit)
  const restCount = values.length - visibleValues.length
  return restCount > 0 ? `${visibleValues.join(', ')} +${restCount}` : visibleValues.join(', ')
}

function formatReasoningEfforts(values: readonly string[] | undefined, t: TFunction): string | undefined {
  return values?.map((value) => t(REASONING_EFFORT_LABEL_KEYS[value] ?? value)).join(', ')
}

function formatImageGenerationModes(model: Model, t: TFunction): string | undefined {
  const modes = Object.keys(model.imageGeneration?.modes ?? {})
  return compactList(modes.map((mode) => t(IMAGE_MODE_LABEL_KEYS[mode] ?? mode)))
}

function DetailRow({ label, value, wrap = false }: { label: ReactNode; value?: ReactNode; wrap?: boolean }) {
  if (value == null || value === '') {
    return null
  }

  return (
    <div className="grid grid-cols-[6.75rem_minmax(0,1fr)] gap-3 text-xs leading-5">
      <dt className="truncate text-muted-foreground">{label}</dt>
      <dd className={cn('min-w-0 text-foreground', wrap ? 'whitespace-normal break-words' : 'truncate')}>{value}</dd>
    </div>
  )
}

export function ModelSelectorDetailCardContent({
  name,
  modelIdentifier,
  providerName,
  tags,
  model,
  description,
  webSearchState,
  onNavigateToWebSearchSettings
}: {
  name: string
  modelIdentifier: string
  providerName: string
  tags: readonly ModelDisplayTag[]
  model?: Model
  description?: ReactNode
  webSearchState?: WebSearchCapabilityState
  onNavigateToWebSearchSettings?: () => void
}) {
  const { t } = useTranslation()
  const reasoningEfforts = formatReasoningEfforts(
    (model ? deriveThinkingOptions(model) : undefined)?.filter((option) => option !== 'default'),
    t
  )
  const imageModes = model ? formatImageGenerationModes(model, t) : undefined
  const serviceTiers = model?.requestControls?.serviceTier?.options?.length
    ? model.requestControls.serviceTier.options.map((tier) => t(SERVICE_TIER_LABEL_KEYS[tier])).join(', ')
    : undefined
  const fastModeDetail = model?.supportsFastMode ? t('agent.speed.fast') : undefined
  const hasTokenDetails =
    model && (model.contextWindow != null || model.maxInputTokens != null || model.maxOutputTokens != null)
  const hasCapabilityDetails = Boolean(reasoningEfforts || imageModes || serviceTiers || fastModeDetail)
  const hasDescription = description != null && description !== '' && typeof description !== 'boolean'
  const webSearchValue =
    webSearchState === 'native'
      ? t('models.detail.web_search_native')
      : webSearchState === 'external'
        ? t('models.detail.web_search_external')
        : webSearchState === 'unsupported'
          ? t('models.detail.web_search_unsupported')
          : undefined

  const metadataBody = (
    <>
      <div className="min-w-0 space-y-1">
        <div className="break-words text-sm font-medium text-foreground">{name}</div>
        {hasDescription ? <div className="text-muted-foreground text-xs">{description}</div> : null}
      </div>

      <dl className="mt-3 space-y-1.5 border-t border-border pt-3">
        <DetailRow label={t('models.detail.provider')} value={providerName} />
        <DetailRow
          label={t('models.detail.model_id')}
          value={
            <span className="font-mono" title={modelIdentifier}>
              {modelIdentifier}
            </span>
          }
        />
      </dl>

      {tags.length > 0 ? (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {tags.map((tag) => (
            <ModelTag key={tag} tag={tag} size={10} showLabel showTooltip={false} />
          ))}
        </div>
      ) : null}

      {webSearchValue ? (
        <div className="mt-3 space-y-1 border-t border-border pt-3">
          <dl className="space-y-1.5">
            <DetailRow label={t('models.detail.web_search')} value={webSearchValue} />
          </dl>
          {webSearchState === 'external' ? (
            <div className="space-y-1">
              <p className="text-muted-foreground text-xs">{t('models.detail.web_search_external_hint')}</p>
              <button
                type="button"
                className="text-primary text-xs hover:underline"
                onClick={(event) => {
                  event.stopPropagation()
                  onNavigateToWebSearchSettings?.()
                }}>
                {t('models.detail.web_search_open_settings')}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {model && hasTokenDetails ? (
        <dl className="mt-3 space-y-1.5 border-t border-border pt-3">
          <DetailRow label={t('models.detail.context_window')} value={formatNumber(model.contextWindow)} />
          <DetailRow label={t('models.detail.max_input_tokens')} value={formatNumber(model.maxInputTokens)} />
          <DetailRow label={t('models.detail.max_output_tokens')} value={formatNumber(model.maxOutputTokens)} />
        </dl>
      ) : null}

      {hasCapabilityDetails ? (
        <dl className="mt-3 space-y-1.5 border-t border-border pt-3">
          <DetailRow label={t('assistants.settings.reasoning_effort.label')} value={reasoningEfforts} wrap />
          <DetailRow label={t('models.detail.image_modes')} value={imageModes} />
          <DetailRow label={t('agent.speed.service_tier.label')} value={serviceTiers} wrap />
          <DetailRow label={t('agent.speed.label')} value={fastModeDetail} />
        </dl>
      ) : null}
    </>
  )

  return (
    <div className="max-h-[min(420px,70vh,var(--radix-hover-card-content-available-height,70vh))] overflow-auto p-3">
      {metadataBody}
    </div>
  )
}

export const ModelSelectorDetailCard = memo(function ModelSelectorDetailCard({
  item,
  provider,
  portalContainer,
  description,
  tags,
  onNavigateToWebSearchSettings,
  children
}: {
  item: ModelSelectorModelItem
  provider: Provider
  portalContainer?: HoverCardPortalContainer | null
  description?: ReactNode
  tags?: readonly ModelDisplayTag[]
  onNavigateToWebSearchSettings?: () => void
  children: ReactNode
}) {
  const resolvedTags = useMemo(
    () => tags ?? getModelDisplayTags(item.model, undefined, provider),
    [item.model, provider, tags]
  )
  const webSearchState = useMemo(() => resolveWebSearchCapabilityState(item.model, provider), [item.model, provider])
  const handleNavigateToWebSearchSettings = useMemo(
    () => onNavigateToWebSearchSettings ?? (() => openSettingsTab('/settings/websearch')),
    [onNavigateToWebSearchSettings]
  )
  return (
    <ModelSelectorHoverCard
      portalContainer={portalContainer}
      content={
        <ModelSelectorDetailCardContent
          name={item.model.name}
          modelIdentifier={item.modelIdentifier}
          providerName={getProviderDisplayName(provider)}
          tags={resolvedTags}
          model={item.model}
          description={description}
          webSearchState={webSearchState}
          onNavigateToWebSearchSettings={handleNavigateToWebSearchSettings}
        />
      }>
      {children}
    </ModelSelectorHoverCard>
  )
})

export function ModelSelectorHoverCard({
  children,
  portalContainer,
  content
}: {
  children: ReactNode
  portalContainer?: HoverCardPortalContainer | null
  content: ReactNode
}) {
  const triggerRef = useRef<HTMLElement | null>(null)
  const [side, setSide] = useState<HoverCardSide>('right')
  const align = getDetailCardAlign()
  const setTriggerElement = useCallback((element: HTMLAnchorElement | null) => {
    triggerRef.current = element
  }, [])

  const updateSide = useCallback(() => {
    if (!triggerRef.current) {
      return
    }

    setSide(getDetailCardSide(triggerRef.current))
  }, [])

  return (
    <HoverCard openDelay={DETAIL_CARD_OPEN_DELAY} closeDelay={100} onOpenChange={(open) => open && updateSide()}>
      <HoverCardTrigger asChild ref={setTriggerElement}>
        {children}
      </HoverCardTrigger>
      <HoverCardContent
        side={side}
        align={align}
        sideOffset={DETAIL_CARD_SIDE_OFFSET}
        collisionPadding={DETAIL_CARD_COLLISION_PADDING}
        portalContainer={portalContainer ?? undefined}
        className="w-84 max-w-(--radix-hover-card-content-available-width) min-w-[min(21rem,calc(100vw-1.5rem))] p-0">
        {content}
      </HoverCardContent>
    </HoverCard>
  )
}
