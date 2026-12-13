/**
 * Speed popover for a model: reasoning effort, reasoning summary, service tier
 * and fast mode. Every row hides itself unless the model declares the knob;
 * the three optional ones also need a handler, so a surface with nowhere to
 * persist a selection is not offered it. The whole popover hides when no row
 * survives.
 */

import './ModelSpeedControl.css'
import type { TFunction } from 'i18next'
import { ChevronDown, Gauge, Zap } from 'lucide-react'
import { type ComponentProps, type KeyboardEvent, type ReactNode, useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ControlRow,
  Popover,
  PopoverContent,
  PopoverTrigger,
  RadioGroup,
  RadioGroupItem,
  ScrollArea,
  Slider,
  Tooltip
} from '@cherrystudio/ui'
import type { ThinkingOption } from '@renderer/types/reasoning'
import {
  getOrderedThinkingOptions,
  REASONING_EFFORT_ORDER,
  reasoningEffortLabel,
  SERVICE_TIER_LABEL_KEYS
} from '@renderer/utils/reasoning'
import { cn } from '@renderer/utils/style'
import { deriveThinkingOptions } from '@shared/ai/reasoning'
import { previewMappedReasoningEffort, type UserReasoningEffortMap } from '@shared/ai/reasoningEffortMappings'
import type { Model, ReasoningSummary, ServiceTierSelection } from '@shared/data/types/model'

const SLIDER_EFFORT_ORDER = REASONING_EFFORT_ORDER

const SUMMARY_LABEL_KEYS: Record<ReasoningSummary, string> = {
  auto: 'agent.speed.summary.auto',
  concise: 'agent.speed.summary.concise',
  detailed: 'agent.speed.summary.detailed'
}

const SERVICE_TIER_DESCRIPTION_KEYS: Record<ServiceTierSelection, string> = {
  standard: 'agent.speed.service_tier.standard.description',
  auto: 'agent.speed.service_tier.auto.description',
  fast: 'agent.speed.service_tier.fast.description',
  flex: 'agent.speed.service_tier.flex.description'
}

// Canonical tier order, used only to slot a stored-but-unsupported tier among the declared options.
const SERVICE_TIER_ORDER: readonly ServiceTierSelection[] = ['standard', 'auto', 'fast', 'flex']

const WHEEL_STEP_THRESHOLD = 40
const WHEEL_IDLE_RESET_MS = 120

export interface ModelSpeedControlProps {
  model: Model
  reasoningEffort: ThinkingOption
  serviceTier?: ServiceTierSelection
  fastMode?: boolean
  /** Which way the popover opens; defaults to 'top', but a top bar wants 'bottom'. */
  side?: ComponentProps<typeof PopoverContent>['side']
  align?: ComponentProps<typeof PopoverContent>['align']
  compact?: boolean
  /** Omit both to hide the summary row — surfaces where the selection has nowhere to persist. */
  reasoningSummary?: ReasoningSummary
  onReasoningEffortChange: (effort: ThinkingOption) => void
  onReasoningSummaryChange?: (summary: ReasoningSummary) => void
  onServiceTierChange?: (tier: ServiceTierSelection) => void
  /** Omitting the handler hides the fast toggle — a surface with nowhere to persist it. */
  onFastModeChange?: (enabled: boolean) => void
  /**
   * The user's effective effort mapping for this model (see `useUserReasoningEffortMap`), used only
   * to preview the mapped effort. The caller owns the preference read; omit for no preview.
   */
  userEffortMap?: UserReasoningEffortMap
}

export interface ModelSpeedSummary {
  supportsReasoning: boolean
  supportsServiceTier: boolean
  supportsFast: boolean
  fastActive: boolean
  hasControls: boolean
  label: string
  compactLabel: string
}

export type ModelSpeedControlPanelProps = Omit<ModelSpeedControlProps, 'side'> & {
  className?: string
  scrollClassName?: string
  contentClassName?: string
  compact?: boolean
  resetSignal?: number
}

export type ReasoningEffortPanelProps = Omit<ReasoningEffortControlProps, 'side'> & {
  className?: string
  compact?: boolean
  resetSignal?: number
}

export interface ReasoningEffortControlOption {
  value: string
  label: string
  /** Normalized tier key used for ordering and default/off quick buttons (e.g. 'default', 'none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'). */
  tier?: string
}

export interface ReasoningEffortControlProps {
  options: readonly ReasoningEffortControlOption[]
  currentValue: string
  disabled?: boolean
  readOnlyNotice?: string
  side?: ComponentProps<typeof PopoverContent>['side']
  align?: ComponentProps<typeof PopoverContent>['align']
  compact?: boolean
  onChange: (value: string) => void
}

interface OrderedEffortOption extends ReasoningEffortControlOption {
  normalizedTier?: string
}

function normalizeEffortTier(tier?: string): string | undefined {
  const normalized = tier?.trim().toLowerCase()
  if (!normalized) return undefined
  return normalized === 'off' ? 'none' : normalized
}

function sortEffortOptions(options: readonly ReasoningEffortControlOption[]): OrderedEffortOption[] {
  return options
    .map((option, originalIndex) => ({
      option: {
        ...option,
        normalizedTier: normalizeEffortTier(option.tier ?? option.value)
      },
      originalIndex
    }))
    .sort((a, b) => {
      const aRank = a.option.normalizedTier
        ? SLIDER_EFFORT_ORDER.indexOf(a.option.normalizedTier as ThinkingOption)
        : -1
      const bRank = b.option.normalizedTier
        ? SLIDER_EFFORT_ORDER.indexOf(b.option.normalizedTier as ThinkingOption)
        : -1
      const aOrder = aRank >= 0 ? aRank : SLIDER_EFFORT_ORDER.length + a.originalIndex
      const bOrder = bRank >= 0 ? bRank : SLIDER_EFFORT_ORDER.length + b.originalIndex
      return aOrder - bOrder
    })
    .map((entry) => entry.option)
}

interface WheelStepControlProps {
  children: ReactNode
  className?: string
  disabled?: boolean
  min: number
  max: number
  value: number
  onValueChange: (value: number) => void
}

function normalizeWheelDelta(event: WheelEvent): number {
  if (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL) return event.deltaY
  return Math.sign(event.deltaY) * WHEEL_STEP_THRESHOLD
}

function WheelStepControl({
  children,
  className,
  disabled = false,
  min,
  max,
  value,
  onValueChange
}: WheelStepControlProps) {
  const wheelDeltaRef = useRef(0)
  const wheelIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const handleWheel = useCallback(
    (event: WheelEvent) => {
      if (disabled || event.ctrlKey || event.metaKey || event.deltaY === 0) return

      const normalizedDelta = normalizeWheelDelta(event)
      const direction = normalizedDelta < 0 ? 1 : -1
      const nextValue = Math.min(Math.max(value + direction, min), max)

      if (nextValue === value) {
        wheelDeltaRef.current = 0
        return
      }

      event.preventDefault()
      event.stopPropagation()

      if (Math.sign(wheelDeltaRef.current) !== Math.sign(normalizedDelta)) wheelDeltaRef.current = 0
      wheelDeltaRef.current += normalizedDelta

      if (wheelIdleTimerRef.current) clearTimeout(wheelIdleTimerRef.current)
      wheelIdleTimerRef.current = setTimeout(() => {
        wheelDeltaRef.current = 0
      }, WHEEL_IDLE_RESET_MS)

      if (Math.abs(wheelDeltaRef.current) < WHEEL_STEP_THRESHOLD) return

      wheelDeltaRef.current = 0
      onValueChange(nextValue)
    },
    [disabled, max, min, onValueChange, value]
  )

  const setWheelTargetRef = useCallback(
    (wheelTarget: HTMLDivElement | null) => {
      if (!wheelTarget) return

      wheelTarget.addEventListener('wheel', handleWheel, { passive: false })
      return () => {
        wheelTarget.removeEventListener('wheel', handleWheel)
        wheelDeltaRef.current = 0
        if (wheelIdleTimerRef.current) clearTimeout(wheelIdleTimerRef.current)
        wheelIdleTimerRef.current = null
      }
    },
    [handleWheel]
  )

  return (
    <div ref={setWheelTargetRef} className={className}>
      {children}
    </div>
  )
}

/**
 * Coerce a selection to something this model declares, falling back to provider
 * Default rather than guessing a neighbouring effort. The control displays this
 * value; a caller that submits should send the same one so the wire matches the
 * UI. Whether the coerced value is written back is the caller's policy.
 */
export function resolveSupportedReasoningEffort(model: Model, effort: ThinkingOption): ThinkingOption {
  const reasoningOptions = deriveThinkingOptions(model) ?? []

  return reasoningOptions.includes(effort) ? effort : 'default'
}

/** Coerce a selection to one this model's endpoint declares — its default tier, or Standard when it declares no tiers at all. */
export function resolveSupportedServiceTier(model: Model, tier: ServiceTierSelection): ServiceTierSelection {
  const control = model.requestControls?.serviceTier
  if (!control) return 'standard'
  return control.options.includes(tier) ? tier : control.default
}

interface CompactSegmentedOption {
  value: string
  label: string
  disabled?: boolean
  tooltip?: ReactNode
}

interface CompactSegmentedRowProps {
  supportsControl: boolean
  controlLabel: string
  headerFallbackLabel?: string
  options: readonly CompactSegmentedOption[]
  currentValue?: string
  indicatorTestId?: string
  headerExtra?: ReactNode
  disabled?: boolean
  readOnlyNotice?: string
  onSelect: (value: string) => void
}

function CompactSegmentedRow({
  supportsControl,
  controlLabel,
  headerFallbackLabel,
  options,
  currentValue,
  indicatorTestId = 'compact-reasoning-effort-indicator',
  headerExtra,
  disabled = false,
  readOnlyNotice,
  onSelect
}: CompactSegmentedRowProps) {
  const optionRefs = useRef(new Map<string, HTMLButtonElement>())
  const optionCount = options.length
  const activeIndex = currentValue ? options.findIndex((option) => option.value === currentValue) : -1
  const optionsKey = options.map((option) => option.value).join('\0')
  const enabledOptions = options.filter((option) => !(disabled || option.disabled))
  const tabStopValue = enabledOptions.some((option) => option.value === currentValue)
    ? currentValue
    : enabledOptions[0]?.value

  const handleRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, value: string) => {
    if (enabledOptions.length === 0) return

    const currentEnabledIndex = enabledOptions.findIndex((option) => option.value === value)
    if (currentEnabledIndex < 0) return

    let nextIndex: number | null = null
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        nextIndex = (currentEnabledIndex + 1) % enabledOptions.length
        break
      case 'ArrowLeft':
      case 'ArrowUp':
        nextIndex = (currentEnabledIndex - 1 + enabledOptions.length) % enabledOptions.length
        break
      case 'Home':
        nextIndex = 0
        break
      case 'End':
        nextIndex = enabledOptions.length - 1
        break
    }

    if (nextIndex === null) return

    const nextOption = enabledOptions[nextIndex]
    if (!nextOption) return

    event.preventDefault()
    event.stopPropagation()
    optionRefs.current.get(nextOption.value)?.focus()
    if (nextOption.value !== currentValue) {
      onSelect(nextOption.value)
    }
  }

  return (
    <>
      {readOnlyNotice ? (
        <p role="status" className="mb-1.5 text-[11px] text-muted-foreground">
          {readOnlyNotice}
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        {supportsControl || headerFallbackLabel ? (
          <span className="shrink-0 font-medium text-[11px] text-muted-foreground">
            {supportsControl ? controlLabel : headerFallbackLabel}
          </span>
        ) : null}
        {supportsControl ? (
          <div role="radiogroup" aria-label={controlLabel} className="min-w-0 flex-1 rounded-lg bg-muted/70 p-0.5">
            <div
              className="relative grid items-center"
              style={{ gridTemplateColumns: `repeat(${Math.max(optionCount, 1)}, minmax(0, 1fr))` }}>
              {activeIndex >= 0 && optionCount > 0 ? (
                <span
                  key={optionsKey}
                  aria-hidden="true"
                  data-testid={indicatorTestId}
                  className={cn(
                    'pointer-events-none absolute inset-y-0 left-0 z-0 rounded-md bg-background shadow-xs will-change-transform',
                    'transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
                    disabled && 'opacity-50'
                  )}
                  style={{
                    width: `${100 / optionCount}%`,
                    transform: `translateX(${activeIndex * 100}%)`
                  }}
                />
              ) : null}
              {options.map((option) => {
                const selected = option.value === currentValue
                const optionDisabled = disabled || option.disabled
                const isTabStop = !optionDisabled && option.value === tabStopValue
                const button = (
                  <button
                    key={option.tooltip ? undefined : option.value}
                    ref={(el) => {
                      if (el) optionRefs.current.set(option.value, el)
                      else optionRefs.current.delete(option.value)
                    }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={isTabStop ? 0 : -1}
                    disabled={optionDisabled}
                    title={option.tooltip ? undefined : option.label}
                    onKeyDown={(event) => handleRadioKeyDown(event, option.value)}
                    onClick={() => {
                      if (!optionDisabled && option.value !== currentValue) onSelect(option.value)
                    }}
                    className={cn(
                      'relative z-10 h-6 w-full min-w-0 cursor-pointer truncate rounded-md px-1.5 text-[11px] transition-colors duration-150 focus-visible:bg-accent/70 focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/50 disabled:cursor-not-allowed disabled:opacity-50',
                      selected
                        ? 'font-medium text-foreground'
                        : 'text-muted-foreground hover:bg-background/60 hover:text-foreground'
                    )}>
                    {option.label}
                  </button>
                )

                return option.tooltip ? (
                  <Tooltip key={option.value} content={option.tooltip} delay={300} fullWidthTrigger>
                    {button}
                  </Tooltip>
                ) : (
                  button
                )
              })}
            </div>
          </div>
        ) : null}
        {headerExtra ? <div className={cn('shrink-0', !supportsControl && 'ml-auto')}>{headerExtra}</div> : null}
      </div>
    </>
  )
}

interface ReasoningEffortSectionProps {
  supportsReasoning: boolean
  showEffortSlider: boolean
  effortControlLabel: string
  effortLabel: string
  headerFallbackLabel?: string
  defaultAction?: { label: string; onClick: () => void }
  disableAction?: { label: string; onClick: () => void }
  headerExtra?: ReactNode
  sliderOptions: readonly { value: string; label: string }[]
  currentIndex: number
  isPeakEffort: boolean
  peakBurst: number
  onSliderValueChange: (index: number) => void
  radioValue?: string
  radioOptions: readonly { value: string; label: string }[]
  onRadioValueChange: (value: string) => void
  disabled?: boolean
  readOnlyNotice?: string
}

function ReasoningEffortSection({
  supportsReasoning,
  showEffortSlider,
  effortControlLabel,
  effortLabel,
  headerFallbackLabel,
  defaultAction,
  disableAction,
  headerExtra,
  sliderOptions,
  currentIndex,
  isPeakEffort,
  peakBurst,
  onSliderValueChange,
  radioValue,
  radioOptions,
  onRadioValueChange,
  disabled = false,
  readOnlyNotice
}: ReasoningEffortSectionProps) {
  const { t } = useTranslation()
  const showHeaderActions = showEffortSlider || Boolean(headerExtra)

  return (
    <>
      {readOnlyNotice ? (
        <p role="status" className="mb-2 text-xs text-muted-foreground">
          {readOnlyNotice}
        </p>
      ) : null}
      {supportsReasoning || headerFallbackLabel ? (
        <div className="flex min-h-7 items-center gap-3">
          {supportsReasoning ? (
            <div className="flex min-w-0 items-baseline gap-1.5 text-xs">
              <span className="shrink-0 text-muted-foreground">{effortControlLabel}:</span>
              <span
                data-testid="model-speed-effort-label"
                aria-live="polite"
                className="truncate font-medium text-foreground">
                {effortLabel}
              </span>
            </div>
          ) : (
            <span className="text-muted-foreground">{headerFallbackLabel}</span>
          )}
          {showHeaderActions ? (
            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              {showEffortSlider && defaultAction ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  className="h-6 rounded-md bg-muted/60 px-2 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                  aria-pressed={false}
                  onClick={defaultAction.onClick}>
                  {defaultAction.label}
                </Button>
              ) : null}
              {disableAction ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  className="h-6 rounded-md bg-muted/60 px-2 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                  aria-pressed={false}
                  onClick={disableAction.onClick}>
                  {disableAction.label}
                </Button>
              ) : null}
              {headerExtra}
            </div>
          ) : null}
        </div>
      ) : null}
      {supportsReasoning && showEffortSlider ? (
        <div className="mt-2.5">
          <div className="flex items-center justify-between font-medium text-[11px] leading-none" aria-hidden="true">
            <span className="text-muted-foreground">{t('agent.speed.faster')}</span>
            <span className="text-primary">{t('agent.speed.smarter')}</span>
          </div>
          <WheelStepControl
            disabled={disabled}
            value={currentIndex}
            min={0}
            max={sliderOptions.length - 1}
            className="relative mt-1.5 h-7"
            onValueChange={onSliderValueChange}>
            <Slider
              value={[currentIndex]}
              min={0}
              max={sliderOptions.length - 1}
              step={1}
              snapOnRelease
              disabled={disabled || undefined}
              size="lg"
              getThumbAriaLabel={() => effortControlLabel}
              getThumbAriaValueText={() => effortLabel}
              className={cn(
                'model-speed-effort-slider h-7',
                isPeakEffort && 'model-speed-effort-slider-peak',
                'cursor-pointer [&_[data-slot=slider-track]]:h-6 [&_[data-slot=slider-track]]:bg-border [&_[data-slot=slider-track]]:ring-1 [&_[data-slot=slider-track]]:ring-border-subtle [&_[data-slot=slider-track]]:ring-inset',
                '[&_[data-slot=slider-thumb]]:cursor-grab data-[dragging=true]:cursor-grabbing data-[dragging=true]:[&_[data-slot=slider-thumb]]:cursor-grabbing',
                '[&_[data-slot=slider-range]]:bg-primary',
                '[&_[data-slot=slider-thumb]]:z-20 [&_[data-slot=slider-thumb]]:size-7 [&_[data-slot=slider-thumb]]:rounded-full',
                '[&_[data-slot=slider-thumb]]:border-0 [&_[data-slot=slider-thumb]]:bg-popover [&_[data-slot=slider-thumb]]:shadow-xs dark:[&_[data-slot=slider-thumb]]:bg-foreground',
                'not-dark:[&_[data-slot=slider-thumb]]:shadow-[0_0_3px] not-dark:[&_[data-slot=slider-thumb]]:shadow-foreground/25',
                '[&_[data-slot=slider-thumb]:hover]:ring-0 [&_[data-slot=slider-thumb]:focus-visible]:ring-0 [&_[data-slot=slider-thumb]:focus-visible]:brightness-85 motion-safe:[&_[data-slot=slider-thumb]:hover]:scale-115'
              )}
              onValueChange={([index]) => onSliderValueChange(index)}
            />
            {isPeakEffort && peakBurst > 0 ? (
              <span key={peakBurst} aria-hidden="true" className="model-speed-effort-splash">
                <span />
                <span />
                <span />
                <span />
                <span />
              </span>
            ) : null}
            <div className="pointer-events-none absolute inset-x-3.5 top-1/2 z-10 h-0">
              {sliderOptions.map((option, index) => (
                <span
                  key={option.value}
                  data-slot="model-speed-effort-step"
                  data-index={index}
                  className={cn(
                    '-translate-x-1/2 -translate-y-1/2 absolute size-1 rounded-full bg-muted-foreground/40 transition-opacity duration-100 dark:bg-muted-foreground/60 motion-reduce:transition-none',
                    index === currentIndex && 'opacity-0'
                  )}
                  style={{ left: `${(index / (sliderOptions.length - 1)) * 100}%` }}
                />
              ))}
            </div>
          </WheelStepControl>
        </div>
      ) : supportsReasoning ? (
        <RadioGroup
          value={radioValue}
          aria-label={effortControlLabel}
          className="mt-2 gap-0"
          onValueChange={(value) => {
            if (!disabled) onRadioValueChange(value)
          }}>
          {radioOptions.map((option) => (
            <ControlRow
              key={option.value}
              className={cn(
                'min-h-8 rounded-sm px-2 py-2 text-xs',
                disabled ? 'cursor-not-allowed opacity-60' : 'hover:bg-accent'
              )}
              control={<RadioGroupItem value={option.value} size="sm" disabled={disabled || undefined} />}>
              <span>{option.label}</span>
            </ControlRow>
          ))}
        </RadioGroup>
      ) : null}
    </>
  )
}

function computeModelSpeedState(
  {
    model,
    reasoningEffort,
    serviceTier = 'standard',
    fastMode = false,
    onServiceTierChange,
    onFastModeChange,
    userEffortMap
  }: Pick<
    ModelSpeedControlProps,
    | 'model'
    | 'reasoningEffort'
    | 'serviceTier'
    | 'fastMode'
    | 'onServiceTierChange'
    | 'onFastModeChange'
    | 'userEffortMap'
  >,
  t: TFunction
) {
  const reasoningOptions = getOrderedThinkingOptions(model)
  const supportsReasoning = reasoningOptions.length > 1
  const supportsFast = onFastModeChange !== undefined && model.supportsFastMode === true
  const serviceTierOptions = onServiceTierChange ? (model.requestControls?.serviceTier?.options ?? []) : []
  const supportsServiceTier = serviceTierOptions.length > 0
  // The saved tier stays visible (disabled) when the active model does not declare it.
  const storedServiceTier = serviceTier
  const serviceTierValues = onServiceTierChange ? model.requestControls?.serviceTier?.values : undefined
  const displayedServiceTiers = serviceTierOptions.includes(storedServiceTier)
    ? serviceTierOptions
    : SERVICE_TIER_ORDER.filter((tier) => serviceTierOptions.includes(tier) || tier === storedServiceTier)

  const sliderEfforts = reasoningOptions.filter((effort) => effort !== 'default')
  const supportsDisableThinking = sliderEfforts.includes('none')
  const showEffortSlider = sliderEfforts.filter((effort) => effort !== 'none' && effort !== 'auto').length > 1

  // A model swap reconciles in an effect owned by the caller. During that one render, preserve
  // provider Default rather than displaying an explicit value the new model rejects.
  const effectiveReasoningEffort = resolveSupportedReasoningEffort(model, reasoningEffort)
  const selectedOption = supportsReasoning ? effectiveReasoningEffort : undefined
  const defaultSliderEffort = model.reasoning?.defaultEffort
  const sliderSelection =
    effectiveReasoningEffort === 'default' &&
    defaultSliderEffort !== undefined &&
    sliderEfforts.includes(defaultSliderEffort)
      ? defaultSliderEffort
      : effectiveReasoningEffort
  const selectedIndex = sliderSelection === 'default' ? -1 : sliderEfforts.indexOf(sliderSelection)
  const currentIndex = selectedIndex >= 0 ? selectedIndex : 0
  const isPeakEffort = effectiveReasoningEffort !== 'default' && currentIndex === sliderEfforts.length - 1
  const displayedEffort = showEffortSlider ? effectiveReasoningEffort : selectedOption
  const mappedEffort =
    displayedEffort && displayedEffort !== 'default'
      ? previewMappedReasoningEffort(displayedEffort, model, userEffortMap)
      : displayedEffort
  const effortLabel = displayedEffort ? reasoningEffortLabel(displayedEffort, t) : ''
  const mappedEffortLabel =
    mappedEffort && mappedEffort !== displayedEffort ? reasoningEffortLabel(mappedEffort, t) : undefined
  const effortControlLabel = t('agent.speed.effort')
  const serviceTierControlLabel = t('agent.speed.service_tier.label')
  const effectiveServiceTier = resolveSupportedServiceTier(model, serviceTier)
  const serviceTierDiffers = storedServiceTier !== effectiveServiceTier
  const defaultServiceTier = model.requestControls?.serviceTier?.default ?? 'standard'
  const hasNonDefaultServiceTier =
    supportsServiceTier && (serviceTierDiffers || effectiveServiceTier !== defaultServiceTier)
  const serviceTierLabel = serviceTierDiffers
    ? `${t(SERVICE_TIER_LABEL_KEYS[storedServiceTier])} → ${t(SERVICE_TIER_LABEL_KEYS[effectiveServiceTier])}`
    : t(SERVICE_TIER_LABEL_KEYS[effectiveServiceTier])
  // Preview the user's mapped effort next to the selected one (e.g. High -> Minimal).
  const displayEffortLabel = mappedEffortLabel ? `${effortLabel} → ${mappedEffortLabel}` : effortLabel
  const fastActive = supportsFast && fastMode
  const triggerLabel = fastMode ? t('agent.speed.fast') : t('agent.speed.label')
  const hasControls = supportsReasoning || supportsServiceTier || supportsFast
  const compactLabel = !hasControls
    ? ''
    : supportsReasoning
      ? [displayEffortLabel, hasNonDefaultServiceTier ? serviceTierLabel : null].filter(Boolean).join(' · ')
      : supportsServiceTier
        ? serviceTierLabel
        : triggerLabel
  const label = !hasControls
    ? ''
    : supportsReasoning
      ? [
          displayEffortLabel,
          hasNonDefaultServiceTier ? serviceTierLabel : null,
          fastActive ? t('agent.speed.fast') : null
        ]
          .filter(Boolean)
          .join(' · ')
      : supportsServiceTier
        ? serviceTierLabel
        : triggerLabel

  return {
    reasoningOptions,
    supportsReasoning,
    supportsFast,
    fastActive,
    serviceTierOptions,
    supportsServiceTier,
    storedServiceTier,
    serviceTierValues,
    displayedServiceTiers,
    sliderEfforts,
    supportsDisableThinking,
    showEffortSlider,
    effectiveReasoningEffort,
    currentIndex,
    isPeakEffort,
    displayedEffort,
    effortLabel,
    effectiveServiceTier,
    serviceTierDiffers,
    serviceTierLabel,
    hasControls,
    label,
    compactLabel
  }
}

export function getModelSpeedSummary(
  params: Pick<
    ModelSpeedControlProps,
    'model' | 'reasoningEffort' | 'serviceTier' | 'fastMode' | 'onServiceTierChange' | 'onFastModeChange'
  >,
  t: TFunction
): ModelSpeedSummary {
  const state = computeModelSpeedState(params, t)
  return {
    supportsReasoning: state.supportsReasoning,
    supportsServiceTier: state.supportsServiceTier,
    supportsFast: state.supportsFast,
    fastActive: state.fastActive,
    hasControls: state.hasControls,
    label: state.label,
    compactLabel: state.compactLabel
  }
}

export function ModelSpeedControlPanel({
  model,
  reasoningEffort,
  reasoningSummary,
  serviceTier = 'standard',
  fastMode = false,
  onReasoningEffortChange,
  onReasoningSummaryChange,
  onServiceTierChange,
  onFastModeChange,
  className,
  scrollClassName,
  contentClassName,
  compact = false,
  resetSignal = 0
}: ModelSpeedControlPanelProps) {
  const { t } = useTranslation()
  const [peakBurstState, setPeakBurstState] = useState<{ resetSignal: number; count: number }>({
    resetSignal,
    count: 0
  })
  const peakBurst = peakBurstState.resetSignal === resetSignal ? peakBurstState.count : 0
  const [showServiceTierDetails, setShowServiceTierDetails] = useState(false)
  const state = useMemo(
    () =>
      computeModelSpeedState(
        {
          model,
          reasoningEffort,
          serviceTier,
          fastMode,
          onServiceTierChange,
          onFastModeChange
        },
        t
      ),
    [fastMode, model, onFastModeChange, onServiceTierChange, reasoningEffort, serviceTier, t]
  )
  // Only endpoints whose wire carries a summary knob project these; the wire's own default is 'auto'.
  const summaryOptions = onReasoningSummaryChange ? (model.reasoning?.summaryOptions ?? []) : []
  const selectedSummary: ReasoningSummary = reasoningSummary ?? 'auto'

  if (!state.hasControls) return null

  const {
    reasoningOptions,
    supportsReasoning,
    supportsFast,
    supportsServiceTier,
    storedServiceTier,
    serviceTierValues,
    displayedServiceTiers,
    sliderEfforts,
    supportsDisableThinking,
    showEffortSlider,
    effectiveReasoningEffort,
    currentIndex,
    isPeakEffort,
    displayedEffort,
    effortLabel,
    effectiveServiceTier,
    serviceTierDiffers
  } = state
  const effortControlLabel = t('agent.speed.effort')
  const serviceTierControlLabel = t('agent.speed.service_tier.label')
  const handleSliderValueChange = (index: number) => {
    const effort = sliderEfforts[index]
    if (effort) {
      if (index === sliderEfforts.length - 1 && !isPeakEffort) {
        setPeakBurstState((prev) => ({
          resetSignal,
          count: prev.resetSignal === resetSignal ? prev.count + 1 : 1
        }))
      }
      onReasoningEffortChange(effort)
    }
  }

  const fastToggle = supportsFast ? (
    <Tooltip content={t('agent.speed.fast')} delay={300}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className={cn(
          compact ? 'h-6 w-6 rounded-md' : 'rounded-full',
          compact
            ? fastMode
              ? 'bg-primary/12 text-primary hover:bg-primary/16 hover:text-primary'
              : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
            : fastMode && 'text-primary hover:text-primary'
        )}
        aria-label={t('agent.speed.fast')}
        aria-pressed={fastMode}
        onClick={() => onFastModeChange?.(!fastMode)}>
        <Zap size={compact ? 13 : 14} fill={fastMode ? 'currentColor' : 'none'} />
      </Button>
    </Tooltip>
  ) : null

  const compactEffortOptions = reasoningOptions.map((effort) => ({
    value: effort,
    label: reasoningEffortLabel(effort, t)
  }))

  const compactServiceTierOptions: CompactSegmentedOption[] = displayedServiceTiers.map((tier) => {
    const isUnsupportedStoredTier = tier === storedServiceTier && serviceTierDiffers
    const providerValue = serviceTierValues?.[tier]
    return {
      value: tier,
      label: t(SERVICE_TIER_LABEL_KEYS[tier]),
      disabled: isUnsupportedStoredTier,
      tooltip: (
        <div className="max-w-56 space-y-1 text-xs">
          <p>{t(SERVICE_TIER_DESCRIPTION_KEYS[tier])}</p>
          {isUnsupportedStoredTier ? (
            <p className="opacity-80">
              {t('agent.speed.service_tier.unsupported', {
                effective: t(SERVICE_TIER_LABEL_KEYS[effectiveServiceTier])
              })}
            </p>
          ) : null}
          {providerValue ? (
            <p className="opacity-80">{t('agent.speed.service_tier.provider_value', { value: providerValue })}</p>
          ) : null}
        </div>
      )
    }
  })

  const panelContent = (
    <>
      {supportsReasoning || supportsFast ? (
        compact ? (
          <CompactSegmentedRow
            supportsControl={supportsReasoning}
            controlLabel={effortControlLabel}
            headerFallbackLabel={t('agent.speed.label')}
            options={compactEffortOptions}
            currentValue={effectiveReasoningEffort}
            headerExtra={fastToggle}
            onSelect={(effort) => onReasoningEffortChange(effort as ThinkingOption)}
          />
        ) : (
          <ReasoningEffortSection
            supportsReasoning={supportsReasoning}
            showEffortSlider={showEffortSlider}
            effortControlLabel={effortControlLabel}
            effortLabel={effortLabel}
            headerFallbackLabel={t('agent.speed.label')}
            defaultAction={
              effectiveReasoningEffort !== 'default'
                ? { label: reasoningEffortLabel('default', t), onClick: () => onReasoningEffortChange('default') }
                : undefined
            }
            disableAction={
              supportsDisableThinking && effectiveReasoningEffort !== 'none'
                ? { label: reasoningEffortLabel('none', t), onClick: () => onReasoningEffortChange('none') }
                : undefined
            }
            headerExtra={fastToggle}
            sliderOptions={sliderEfforts.map((effort) => ({ value: effort, label: reasoningEffortLabel(effort, t) }))}
            currentIndex={currentIndex}
            isPeakEffort={isPeakEffort}
            peakBurst={peakBurst}
            onSliderValueChange={handleSliderValueChange}
            radioValue={displayedEffort}
            radioOptions={compactEffortOptions}
            onRadioValueChange={(effort) => onReasoningEffortChange(effort as ThinkingOption)}
          />
        )
      ) : null}
      {summaryOptions.length > 0 ? (
        <div className={cn('border-frame-border border-t', compact ? 'mt-2 pt-2' : 'mt-3 pt-3')}>
          <span className="mb-2 block font-medium text-[11px] text-muted-foreground leading-none">
            {t('agent.speed.summary.label')}
          </span>
          <div
            role="group"
            aria-label={t('agent.speed.summary.label')}
            className="grid grid-cols-3 gap-1 rounded-lg bg-muted/70 p-1">
            {summaryOptions.map((summary) => (
              <Button
                key={summary}
                type="button"
                variant="ghost"
                size="sm"
                className={cn(
                  'min-w-0 rounded-md px-2 text-muted-foreground transition-colors',
                  compact ? 'h-6 text-[11px]' : 'h-8 text-xs',
                  selectedSummary === summary
                    ? 'bg-background text-foreground shadow-sm hover:bg-background hover:text-foreground'
                    : 'hover:bg-background/60 hover:text-foreground'
                )}
                aria-pressed={selectedSummary === summary}
                onClick={() => onReasoningSummaryChange?.(summary)}>
                {t(SUMMARY_LABEL_KEYS[summary])}
              </Button>
            ))}
          </div>
        </div>
      ) : null}
      {supportsServiceTier ? (
        compact ? (
          <div
            className={cn(
              (supportsReasoning || supportsFast || summaryOptions.length > 0) &&
                'mt-2 border-frame-border border-t pt-2'
            )}>
            <CompactSegmentedRow
              supportsControl
              controlLabel={serviceTierControlLabel}
              options={compactServiceTierOptions}
              currentValue={storedServiceTier}
              indicatorTestId="compact-service-tier-indicator"
              onSelect={(tier) => onServiceTierChange?.(tier as ServiceTierSelection)}
            />
            <div className="mt-1.5 space-y-0.5 text-[11px] text-muted-foreground leading-snug">
              <p>{t(SERVICE_TIER_DESCRIPTION_KEYS[storedServiceTier])}</p>
              {serviceTierDiffers ? (
                <p>
                  {t('agent.speed.service_tier.unsupported', {
                    effective: t(SERVICE_TIER_LABEL_KEYS[effectiveServiceTier])
                  })}
                </p>
              ) : null}
              {serviceTierValues?.[storedServiceTier] ? (
                <p>{t('agent.speed.service_tier.provider_value', { value: serviceTierValues[storedServiceTier] })}</p>
              ) : null}
            </div>
          </div>
        ) : (
          <div
            className={cn(
              (supportsReasoning || supportsFast || summaryOptions.length > 0) &&
                'mt-3 border-frame-border border-t pt-3'
            )}>
            <div className="mb-2 flex items-center justify-between leading-none">
              <span className="font-medium text-[11px] text-muted-foreground">{serviceTierControlLabel}</span>
              {serviceTierValues && Object.values(serviceTierValues).some(Boolean) ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-expanded={showServiceTierDetails}
                  className="h-5 px-1 text-[11px] text-muted-foreground hover:text-foreground"
                  onClick={() => setShowServiceTierDetails((shown) => !shown)}>
                  {t('agent.speed.service_tier.details')}
                </Button>
              ) : null}
            </div>
            <RadioGroup
              value={storedServiceTier}
              aria-label={serviceTierControlLabel}
              className="gap-0"
              onValueChange={(tier) => onServiceTierChange?.(tier as ServiceTierSelection)}>
              {displayedServiceTiers.map((tier) => {
                const isUnsupportedStoredTier = tier === storedServiceTier && serviceTierDiffers
                return (
                  <ControlRow
                    key={tier}
                    className={cn(
                      'min-h-8 rounded-md px-2 py-1 text-xs transition-colors',
                      isUnsupportedStoredTier ? 'cursor-not-allowed opacity-60' : 'hover:bg-accent'
                    )}
                    control={
                      <RadioGroupItem
                        value={tier}
                        size="sm"
                        disabled={isUnsupportedStoredTier}
                        aria-label={t(SERVICE_TIER_LABEL_KEYS[tier])}
                      />
                    }>
                    <span className="flex min-w-0 flex-col">
                      <span>{t(SERVICE_TIER_LABEL_KEYS[tier])}</span>
                      <span className="text-muted-foreground">{t(SERVICE_TIER_DESCRIPTION_KEYS[tier])}</span>
                      {isUnsupportedStoredTier ? (
                        <span className="text-muted-foreground">
                          {t('agent.speed.service_tier.unsupported', {
                            effective: t(SERVICE_TIER_LABEL_KEYS[effectiveServiceTier])
                          })}
                        </span>
                      ) : null}
                      {showServiceTierDetails && serviceTierValues?.[tier] ? (
                        <span className="text-muted-foreground">
                          {t('agent.speed.service_tier.provider_value', { value: serviceTierValues[tier] })}
                        </span>
                      ) : null}
                    </span>
                  </ControlRow>
                )
              })}
            </RadioGroup>
          </div>
        )
      ) : null}
    </>
  )

  return (
    <div className={className}>
      {scrollClassName ? (
        <ScrollArea
          className={scrollClassName}
          viewportProps={{ className: cn(scrollClassName, 'overflow-x-hidden') }}
          contentProps={contentClassName ? { className: contentClassName } : undefined}>
          {panelContent}
        </ScrollArea>
      ) : (
        panelContent
      )}
    </div>
  )
}

export function ModelSpeedControl({
  model,
  reasoningEffort,
  reasoningSummary,
  serviceTier = 'standard',
  fastMode = false,
  side = 'top',
  align = 'end',
  compact = false,
  onReasoningEffortChange,
  onReasoningSummaryChange,
  onServiceTierChange,
  onFastModeChange
}: ModelSpeedControlProps) {
  const { t } = useTranslation()
  const [resetSignal, setResetSignal] = useState(0)
  const summary = useMemo(
    () =>
      getModelSpeedSummary(
        {
          model,
          reasoningEffort,
          serviceTier,
          fastMode,
          onServiceTierChange,
          onFastModeChange
        },
        t
      ),
    [fastMode, model, onFastModeChange, onServiceTierChange, reasoningEffort, serviceTier, t]
  )

  if (!summary.hasControls) return null

  return (
    <Popover onOpenChange={() => setResetSignal((signal) => signal + 1)}>
      <PopoverTrigger asChild>
        {compact ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="model-speed-trigger"
            className="h-7 shrink-0 gap-1 rounded-md px-1.5 text-muted-foreground text-xs hover:text-foreground focus-visible:text-foreground dark:text-foreground dark:hover:text-foreground dark:focus-visible:text-foreground"
            aria-label={t('agent.speed.title')}>
            {!summary.supportsReasoning && !summary.supportsServiceTier && !summary.fastActive ? (
              <Zap size={12} aria-hidden className="shrink-0" />
            ) : null}
            <span>{summary.compactLabel}</span>
            {summary.fastActive ? (
              <Zap
                size={12}
                fill="currentColor"
                aria-label={t('agent.speed.fast')}
                data-testid="model-speed-trigger-fast"
                className="shrink-0 text-primary"
              />
            ) : null}
            <ChevronDown size={12} aria-hidden className="shrink-0 text-muted-foreground" />
          </Button>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 rounded-md px-1.5 text-muted-foreground text-xs hover:text-foreground focus-visible:text-foreground dark:text-foreground dark:hover:text-foreground dark:focus-visible:text-foreground"
            aria-label={t('agent.speed.title')}>
            <Gauge size={14} className="shrink-0" />
            <span>{summary.label}</span>
            <ChevronDown size={13} className="shrink-0 text-muted-foreground dark:text-current" />
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        sideOffset={8}
        className={compact ? 'w-80 p-2.5 text-xs' : 'w-72 p-3 text-xs'}>
        <ModelSpeedControlPanel
          model={model}
          reasoningEffort={reasoningEffort}
          reasoningSummary={reasoningSummary}
          serviceTier={serviceTier}
          fastMode={fastMode}
          compact={compact}
          resetSignal={resetSignal}
          onReasoningEffortChange={onReasoningEffortChange}
          onReasoningSummaryChange={onReasoningSummaryChange}
          onServiceTierChange={onServiceTierChange}
          onFastModeChange={onFastModeChange}
        />
      </PopoverContent>
    </Popover>
  )
}

export function ReasoningEffortPanel({
  options,
  currentValue,
  disabled = false,
  readOnlyNotice,
  onChange,
  className,
  compact = false,
  resetSignal = 0
}: ReasoningEffortPanelProps) {
  const { t } = useTranslation()
  const [peakBurstState, setPeakBurstState] = useState<{ resetSignal: number; count: number }>({
    resetSignal,
    count: 0
  })
  const peakBurst = peakBurstState.resetSignal === resetSignal ? peakBurstState.count : 0
  const orderedOptions = useMemo(() => sortEffortOptions(options), [options])

  if (orderedOptions.length <= 1) return null

  const defaultOption = orderedOptions.find((option) => option.normalizedTier === 'default')
  const disableOption = orderedOptions.find((option) => option.normalizedTier === 'none')
  const sliderOptions = orderedOptions.filter((option) => option.normalizedTier !== 'default')
  const showEffortSlider =
    sliderOptions.filter((option) => option.normalizedTier !== 'none' && option.normalizedTier !== 'auto').length > 1
  const currentOption = orderedOptions.find((option) => option.value === currentValue)
  const effortLabel = currentOption?.label ?? currentValue
  const effortControlLabel = t('agent.speed.effort')
  const selectedIndex =
    currentOption?.normalizedTier === 'default'
      ? -1
      : sliderOptions.findIndex((option) => option.value === currentValue)
  const currentIndex = selectedIndex >= 0 ? selectedIndex : 0
  const isPeakEffort =
    currentOption?.normalizedTier !== 'default' && sliderOptions.length > 0 && currentIndex === sliderOptions.length - 1

  const selectValue = (nextValue: string) => {
    if (disabled || nextValue === currentValue) return
    onChange(nextValue)
  }

  const handleSliderValueChange = (index: number) => {
    if (disabled) return
    const nextOption = sliderOptions[index]
    if (!nextOption || nextOption.value === currentValue) return
    if (index === sliderOptions.length - 1 && !isPeakEffort) {
      setPeakBurstState((prev) => ({
        resetSignal,
        count: prev.resetSignal === resetSignal ? prev.count + 1 : 1
      }))
    }
    onChange(nextOption.value)
  }

  return (
    <div className={className}>
      {compact ? (
        <CompactSegmentedRow
          supportsControl
          controlLabel={effortControlLabel}
          options={orderedOptions}
          currentValue={currentValue}
          disabled={disabled}
          readOnlyNotice={disabled ? readOnlyNotice : undefined}
          onSelect={selectValue}
        />
      ) : (
        <ReasoningEffortSection
          supportsReasoning
          showEffortSlider={showEffortSlider}
          effortControlLabel={effortControlLabel}
          effortLabel={effortLabel}
          defaultAction={
            defaultOption && currentValue !== defaultOption.value
              ? { label: defaultOption.label, onClick: () => selectValue(defaultOption.value) }
              : undefined
          }
          disableAction={
            disableOption && currentValue !== disableOption.value
              ? { label: disableOption.label, onClick: () => selectValue(disableOption.value) }
              : undefined
          }
          sliderOptions={sliderOptions}
          currentIndex={currentIndex}
          isPeakEffort={isPeakEffort}
          peakBurst={peakBurst}
          onSliderValueChange={handleSliderValueChange}
          radioValue={currentValue}
          radioOptions={orderedOptions}
          onRadioValueChange={selectValue}
          disabled={disabled}
          readOnlyNotice={disabled ? readOnlyNotice : undefined}
        />
      )}
    </div>
  )
}

export function ReasoningEffortControl({
  options,
  currentValue,
  disabled = false,
  readOnlyNotice,
  side = 'top',
  align = 'end',
  compact = false,
  onChange
}: ReasoningEffortControlProps) {
  const { t } = useTranslation()
  const [resetSignal, setResetSignal] = useState(0)
  const orderedOptions = useMemo(() => sortEffortOptions(options), [options])

  if (orderedOptions.length <= 1) return null

  const currentOption = orderedOptions.find((option) => option.value === currentValue)
  const effortLabel = currentOption?.label ?? currentValue

  return (
    <Popover onOpenChange={() => setResetSignal((signal) => signal + 1)}>
      <PopoverTrigger asChild>
        {compact ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="reasoning-effort-trigger"
            className="h-7 shrink-0 gap-1 rounded-md px-1.5 text-muted-foreground text-xs hover:text-foreground focus-visible:text-foreground dark:text-foreground dark:hover:text-foreground dark:focus-visible:text-foreground"
            aria-label={t('agent.speed.title')}>
            <span>{effortLabel}</span>
            <ChevronDown size={12} aria-hidden className="shrink-0 text-muted-foreground" />
          </Button>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 rounded-md px-1.5 text-muted-foreground text-xs hover:text-foreground focus-visible:text-foreground dark:text-foreground dark:hover:text-foreground dark:focus-visible:text-foreground"
            aria-label={t('agent.speed.title')}>
            <Gauge size={14} className="shrink-0" />
            <span>{effortLabel}</span>
            <ChevronDown size={13} className="shrink-0 text-muted-foreground dark:text-current" />
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        sideOffset={8}
        className={compact ? 'w-72 p-2.5 text-xs' : 'w-72 p-3 text-xs'}>
        <ReasoningEffortPanel
          options={orderedOptions}
          currentValue={currentValue}
          disabled={disabled}
          readOnlyNotice={readOnlyNotice}
          compact={compact}
          resetSignal={resetSignal}
          onChange={onChange}
        />
      </PopoverContent>
    </Popover>
  )
}
