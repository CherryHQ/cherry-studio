import type { TFunction } from 'i18next'
import { Check } from 'lucide-react'
import type { ComponentPropsWithoutRef, KeyboardEvent, ReactNode, RefObject } from 'react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { FloatingSurface, HoverCard, HoverCardContent, HoverCardTrigger, ScrollArea } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { getModelDisplayTags, ModelTag, type ModelDisplayTag } from '@renderer/components/tags/Model'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import type { ThinkingOption } from '@renderer/types/reasoning'
import { reasoningEffortLabel, SERVICE_TIER_LABEL_KEYS } from '@renderer/utils/reasoning'
import { deriveThinkingOptions } from '@shared/ai/reasoning'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { resolveWebSearchCapabilityState, type WebSearchCapabilityState } from '@shared/utils/provider'

import type { ModelSelectorModelItem } from './types'
import { getProviderDisplayName } from './utils'

type HoverCardPortalContainer = ComponentPropsWithoutRef<typeof HoverCardContent>['portalContainer']
type HoverCardSide = NonNullable<ComponentPropsWithoutRef<typeof HoverCardContent>['side']>
type HorizontalHoverCardSide = Extract<HoverCardSide, 'left' | 'right'>
type HoverCardAlign = NonNullable<ComponentPropsWithoutRef<typeof HoverCardContent>['align']>

const NUMBER_FORMATTER = new Intl.NumberFormat(undefined)
const DETAIL_CARD_TARGET_WIDTH = 336
const DETAIL_CARD_SIDE_OFFSET = 8
const DETAIL_CARD_COLLISION_PADDING = 12
const DETAIL_CARD_OPEN_DELAY = 1500
const SIDE_PANEL_TARGET_WIDTH = 304
const SIDE_PANEL_MIN_WIDTH = 240

export interface ModelSelectorDetailReasoningSelection {
  options: readonly ThinkingOption[]
  currentValue?: ThinkingOption
  isModelSelected: boolean
  onSelect: (effort: ThinkingOption) => void
}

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

function getDetailCardSide(trigger: HTMLElement): HorizontalHoverCardSide {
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

  return rightSpace >= leftSpace ? 'right' : 'left'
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
  onNavigateToWebSearchSettings,
  layout = 'popover',
  reasoningSelection
}: {
  name: string
  modelIdentifier: string
  providerName: string
  tags: readonly ModelDisplayTag[]
  model?: Model
  description?: ReactNode
  webSearchState?: WebSearchCapabilityState
  onNavigateToWebSearchSettings?: () => void
  layout?: 'popover' | 'panel'
  reasoningSelection?: ModelSelectorDetailReasoningSelection
}) {
  const { t } = useTranslation()
  const reasoningOptionRefs = useRef(new Map<ThinkingOption, HTMLButtonElement>())
  const hasInteractiveReasoning = Boolean(reasoningSelection && reasoningSelection.options.length > 1)
  const preferredRovingEffort =
    hasInteractiveReasoning && reasoningSelection
      ? reasoningSelection.isModelSelected &&
        reasoningSelection.currentValue &&
        reasoningSelection.options.includes(reasoningSelection.currentValue)
        ? reasoningSelection.currentValue
        : reasoningSelection.options[0]
      : undefined
  const [rovingEffort, setRovingEffort] = useState<ThinkingOption | undefined>(preferredRovingEffort)
  useEffect(() => {
    setRovingEffort(preferredRovingEffort)
  }, [modelIdentifier, preferredRovingEffort])
  const activeRovingEffort =
    rovingEffort && reasoningSelection?.options.includes(rovingEffort) ? rovingEffort : preferredRovingEffort
  const reasoningEfforts = hasInteractiveReasoning
    ? undefined
    : formatReasoningEfforts(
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
          <DetailRow label={t('assistants.settings.reasoning_effort.label')} value={reasoningEfforts} />
          <DetailRow label={t('models.detail.image_modes')} value={imageModes} />
          <DetailRow label={t('agent.speed.service_tier.label')} value={serviceTiers} wrap />
          <DetailRow label={t('agent.speed.label')} value={fastModeDetail} />
        </dl>
      ) : null}
    </>
  )

  const handleReasoningOptionKeyDown = (event: KeyboardEvent<HTMLButtonElement>, option: ThinkingOption) => {
    if (!reasoningSelection || reasoningSelection.options.length === 0) return

    const currentIndex = reasoningSelection.options.indexOf(option)
    if (currentIndex < 0) return

    let nextIndex: number | null = null
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        nextIndex = (currentIndex + 1) % reasoningSelection.options.length
        break
      case 'ArrowLeft':
      case 'ArrowUp':
        nextIndex = (currentIndex - 1 + reasoningSelection.options.length) % reasoningSelection.options.length
        break
      case 'Home':
        nextIndex = 0
        break
      case 'End':
        nextIndex = reasoningSelection.options.length - 1
        break
    }

    if (nextIndex === null) return

    const nextOption = reasoningSelection.options[nextIndex]
    if (!nextOption) return

    event.preventDefault()
    event.stopPropagation()
    setRovingEffort(nextOption)
    reasoningOptionRefs.current.get(nextOption)?.focus()
  }

  const interactiveReasoningSection =
    hasInteractiveReasoning && reasoningSelection ? (
      <div
        data-testid="model-selector-detail-reasoning"
        className={cn(
          layout === 'panel' ? 'shrink-0 border-t border-border bg-muted/20 p-3' : 'mt-3 border-t border-border pt-3'
        )}>
        <div className="font-medium text-[11px] text-muted-foreground">
          {t('assistants.settings.reasoning_effort.label')}
        </div>
        <div
          role="radiogroup"
          aria-label={t('assistants.settings.reasoning_effort.label')}
          className="mt-2 flex flex-wrap gap-1.5">
          {reasoningSelection.options.map((option) => {
            const optionSelected = reasoningSelection.isModelSelected && reasoningSelection.currentValue === option
            const isTabStop = option === activeRovingEffort
            return (
              <button
                key={option}
                ref={(el) => {
                  if (el) reasoningOptionRefs.current.set(option, el)
                  else reasoningOptionRefs.current.delete(option)
                }}
                type="button"
                role="radio"
                aria-checked={optionSelected}
                tabIndex={isTabStop ? 0 : -1}
                data-testid={`model-selector-detail-reasoning-option-${option}`}
                className={cn(
                  'inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2.5 text-xs transition-colors focus-visible:bg-accent focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/50',
                  optionSelected
                    ? 'bg-primary/12 font-medium text-primary ring-1 ring-primary/30'
                    : 'bg-muted/70 text-foreground hover:bg-accent hover:text-accent-foreground'
                )}
                onFocus={() => setRovingEffort(option)}
                onKeyDown={(event) => handleReasoningOptionKeyDown(event, option)}
                onClick={(event) => {
                  event.stopPropagation()
                  reasoningSelection.onSelect(option)
                }}>
                <span>{reasoningEffortLabel(option, t)}</span>
                {optionSelected ? <Check className="size-3 shrink-0" aria-hidden="true" /> : null}
              </button>
            )
          })}
        </div>
      </div>
    ) : null

  if (layout === 'panel') {
    return (
      <div className="flex max-h-full min-h-0 flex-col">
        <ScrollArea
          className="min-h-0 flex-1"
          viewportProps={{ className: 'max-h-[340px] overflow-x-hidden' }}
          contentProps={{ className: 'p-3' }}>
          {metadataBody}
        </ScrollArea>
        {interactiveReasoningSection}
      </div>
    )
  }

  return (
    <div className="max-h-[min(420px,70vh,var(--radix-hover-card-content-available-height,70vh))] overflow-auto p-3">
      {metadataBody}
      {interactiveReasoningSection}
    </div>
  )
}

interface SidePanelPlacement {
  visible: boolean
  mode: 'outside' | 'inset'
  side: HorizontalHoverCardSide
  width: number
  top: number
  insetLeft?: number
  insetVerticalSide?: 'below' | 'above'
  insetBottom?: number
  maxHeight?: number
}

function getSidePanelPlacement(
  anchorElement: HTMLElement | null,
  targetElement?: HTMLElement | null,
  cardHeight = 0
): SidePanelPlacement {
  if (!anchorElement) {
    return { visible: true, mode: 'outside', side: 'right', width: SIDE_PANEL_TARGET_WIDTH, top: 0 }
  }

  const anchorRect = anchorElement.getBoundingClientRect()
  if (anchorRect.width === 0) {
    // JSDOM returns zero rects; default cleanly so unit tests exercise the rendered side panel.
    return { visible: true, mode: 'outside', side: 'right', width: SIDE_PANEL_TARGET_WIDTH, top: 0 }
  }

  const viewport = getViewportSize()
  const rightSpace = viewport.width - anchorRect.right - DETAIL_CARD_SIDE_OFFSET - DETAIL_CARD_COLLISION_PADDING
  const leftSpace = anchorRect.left - DETAIL_CARD_SIDE_OFFSET - DETAIL_CARD_COLLISION_PADDING

  const targetRect = targetElement?.getBoundingClientRect()
  let mode: SidePanelPlacement['mode'] = 'outside'
  let side: HorizontalHoverCardSide
  let width: number
  let insetLeft: number | undefined

  if (rightSpace >= SIDE_PANEL_TARGET_WIDTH) {
    side = 'right'
    width = SIDE_PANEL_TARGET_WIDTH
  } else if (leftSpace >= SIDE_PANEL_TARGET_WIDTH) {
    side = 'left'
    width = SIDE_PANEL_TARGET_WIDTH
  } else {
    side = rightSpace >= leftSpace ? 'right' : 'left'
    const maxSpace = Math.floor(side === 'right' ? rightSpace : leftSpace)
    if (maxSpace < SIDE_PANEL_MIN_WIDTH) {
      const availableViewportWidth = Math.floor(viewport.width - DETAIL_CARD_COLLISION_PADDING * 2)
      if (availableViewportWidth < SIDE_PANEL_MIN_WIDTH) {
        return { visible: false, mode: 'outside', side, width: SIDE_PANEL_TARGET_WIDTH, top: 0 }
      }
      // Keep the detail and effort card reachable inside narrow windows/dialogs instead of dropping it.
      mode = 'inset'
      width = Math.min(SIDE_PANEL_TARGET_WIDTH, availableViewportWidth)
      const maxViewportLeft = Math.max(
        DETAIL_CARD_COLLISION_PADDING,
        viewport.width - DETAIL_CARD_COLLISION_PADDING - width
      )
      // Center over the list so adjacent rows keep their leading and trailing actions.
      let targetViewportLeft = side === 'right' ? maxViewportLeft : DETAIL_CARD_COLLISION_PADDING
      if (targetRect && targetRect.height > 0) {
        const centeredLeft = targetRect.left + (targetRect.width - width) / 2
        targetViewportLeft = Math.min(maxViewportLeft, Math.max(DETAIL_CARD_COLLISION_PADDING, centeredLeft))
      }
      insetLeft = Math.round(targetViewportLeft - anchorRect.left)
    } else {
      width = maxSpace
    }
  }

  if (mode === 'inset' && targetRect && targetRect.height > 0) {
    // Round away from the row so the inset card never intercepts clicks on its favorite star.
    const belowTop = Math.ceil(targetRect.bottom - anchorRect.top)
    const aboveBottom = Math.ceil(anchorRect.height - (targetRect.top - anchorRect.top))
    const bodyTop = targetElement?.closest('[data-selector-shell-body]')?.getBoundingClientRect().top
    const viewportMinTop = Math.max(DETAIL_CARD_COLLISION_PADDING, bodyTop ?? 0) - anchorRect.top
    const viewportMaxBottom = viewport.height - DETAIL_CARD_COLLISION_PADDING - anchorRect.top
    const spaceBelow = Math.max(0, Math.floor(viewportMaxBottom - belowTop))
    const spaceAbove = Math.max(0, Math.floor(anchorRect.height - aboveBottom - viewportMinTop))

    const inset = { visible: true, mode, side, width, insetLeft } as const
    if (spaceBelow >= spaceAbove) {
      return { ...inset, top: belowTop, insetVerticalSide: 'below', maxHeight: spaceBelow }
    }
    return {
      ...inset,
      top: 0,
      insetLeft,
      insetVerticalSide: 'above',
      insetBottom: aboveBottom,
      maxHeight: spaceAbove
    }
  }

  const desiredTop = targetRect ? targetRect.top - anchorRect.top : 0
  const minTop = Math.max(0, DETAIL_CARD_COLLISION_PADDING - anchorRect.top)
  const bottomLimit = Math.min(anchorRect.height, viewport.height - DETAIL_CARD_COLLISION_PADDING - anchorRect.top)
  const effectiveCardHeight = cardHeight > 0 ? Math.min(cardHeight, Math.max(0, bottomLimit - minTop)) : 0
  const maxTop = Math.max(minTop, bottomLimit - effectiveCardHeight)
  const top = Math.round(Math.min(Math.max(desiredTop, minTop), maxTop))

  return { visible: true, mode, side, width, top, insetLeft }
}

export function ModelSelectorDetailSidePanel({
  anchorElement,
  targetElement,
  open,
  panelRef,
  onPointerEnter,
  onPointerLeave,
  onEscape,
  children
}: {
  anchorElement: HTMLElement | null
  targetElement?: HTMLElement | null
  open: boolean
  panelRef?: RefObject<HTMLDivElement | null>
  onPointerEnter?: () => void
  onPointerLeave?: () => void
  onEscape?: () => void
  children: ReactNode
}) {
  const cardContainerRef = useRef<HTMLDivElement | null>(null)
  const wasOpenRef = useRef(false)
  const [animateTop, setAnimateTop] = useState(false)
  const [placement, setPlacement] = useState<SidePanelPlacement>(() =>
    getSidePanelPlacement(anchorElement, targetElement)
  )

  const setCardRef = useCallback(
    (element: HTMLDivElement | null) => {
      cardContainerRef.current = element
      if (panelRef) {
        panelRef.current = element
      }
    },
    [panelRef]
  )

  useLayoutEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      setAnimateTop(false)
      return undefined
    }

    const measureCardHeight = () => {
      const cardEl = cardContainerRef.current
      if (!cardEl) return 0
      return cardEl.getBoundingClientRect().height || cardEl.offsetHeight
    }

    const updatePlacement = () => {
      const next = getSidePanelPlacement(anchorElement, targetElement, measureCardHeight())
      setPlacement((prev) =>
        prev.visible === next.visible &&
        prev.mode === next.mode &&
        prev.side === next.side &&
        prev.width === next.width &&
        prev.top === next.top &&
        prev.insetLeft === next.insetLeft &&
        prev.insetVerticalSide === next.insetVerticalSide &&
        prev.insetBottom === next.insetBottom &&
        prev.maxHeight === next.maxHeight
          ? prev
          : next
      )
    }

    updatePlacement()
    window.addEventListener('resize', updatePlacement)

    let resizeObserver: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(updatePlacement)
      if (anchorElement) resizeObserver.observe(anchorElement)
      if (cardContainerRef.current) resizeObserver.observe(cardContainerRef.current)
    }

    if (!wasOpenRef.current) {
      wasOpenRef.current = true
      setAnimateTop(false)
      // Wait one frame after initial snap before animating row-to-row vertical alignment changes.
      const rafId = window.requestAnimationFrame(() => {
        setAnimateTop(true)
      })
      return () => {
        window.cancelAnimationFrame(rafId)
        window.removeEventListener('resize', updatePlacement)
        resizeObserver?.disconnect()
      }
    }

    return () => {
      window.removeEventListener('resize', updatePlacement)
      resizeObserver?.disconnect()
    }
  }, [anchorElement, open, targetElement])

  if (!open || !placement.visible) {
    return null
  }

  const isTargetedInset = placement.mode === 'inset' && placement.insetVerticalSide !== undefined

  return (
    <div
      data-side={placement.side}
      data-placement-mode={placement.mode}
      className={cn(
        'pointer-events-none absolute top-0 z-10 h-full',
        placement.mode === 'outside' &&
          (placement.side === 'right' ? 'left-[calc(100%+8px)]' : 'right-[calc(100%+8px)]')
      )}
      style={{
        width: `${placement.width}px`,
        ...(placement.mode === 'inset' && placement.insetLeft !== undefined ? { left: `${placement.insetLeft}px` } : {})
      }}>
      {/* Invisible bridge covers the 8px gap so diagonal pointer travel stays within hover bounds. */}
      {placement.mode === 'outside' ? (
        <span
          aria-hidden="true"
          data-selector-shell-side-panel="true"
          onPointerEnter={onPointerEnter}
          onPointerLeave={onPointerLeave}
          className={cn(
            'pointer-events-auto absolute inset-y-0 w-2',
            placement.side === 'right' ? '-left-2' : '-right-2'
          )}
        />
      ) : null}
      <div
        ref={setCardRef}
        data-selector-shell-side-panel="true"
        data-testid="model-selector-detail-panel"
        data-side={placement.side}
        data-placement-mode={placement.mode}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && onEscape) {
            event.preventDefault()
            event.stopPropagation()
            onEscape()
          }
        }}
        onClick={(event) => event.stopPropagation()}
        className={
          isTargetedInset
            ? 'pointer-events-auto absolute inset-x-0 flex flex-col'
            : cn(
                'pointer-events-auto max-h-full will-change-transform',
                animateTop
                  ? 'transition-transform duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none'
                  : 'transition-none'
              )
        }
        style={
          isTargetedInset
            ? {
                top: placement.insetVerticalSide === 'below' ? placement.top : undefined,
                bottom: placement.insetBottom,
                maxHeight: placement.maxHeight
              }
            : { transform: `translateY(${placement.top}px)` }
        }>
        <FloatingSurface
          className={cn(
            isTargetedInset ? 'flex min-h-0 flex-col' : 'max-h-full',
            'overflow-hidden animate-in fade-in-0 zoom-in-95 duration-150'
          )}>
          {children}
        </FloatingSurface>
      </div>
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
  disabled = false,
  children
}: {
  item: ModelSelectorModelItem
  provider: Provider
  portalContainer?: HoverCardPortalContainer | null
  description?: ReactNode
  tags?: readonly ModelDisplayTag[]
  onNavigateToWebSearchSettings?: () => void
  disabled?: boolean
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
      disabled={disabled}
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
  disabled = false,
  content
}: {
  children: ReactNode
  portalContainer?: HoverCardPortalContainer | null
  disabled?: boolean
  content: ReactNode
}) {
  const triggerRef = useRef<HTMLElement | null>(null)
  const [side, setSide] = useState<HorizontalHoverCardSide>('right')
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

  if (disabled) {
    return <>{children}</>
  }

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
        className="w-84 max-w-(--radix-hover-card-content-available-width) p-0">
        {content}
      </HoverCardContent>
    </HoverCard>
  )
}
