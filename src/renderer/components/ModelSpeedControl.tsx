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
import { type ComponentProps, type ReactNode, useCallback, useId, useMemo, useRef, useState } from 'react'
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
import { getDefaultReasoningEffort, resolveSupportedReasoningEffort } from '@shared/ai/reasoning'
import type { Model, ReasoningSummary, ServiceTierSelection } from '@shared/data/types/model'

import { ReasoningSliderVisual } from './ReasoningSliderVisual'

const SLIDER_EFFORT_ORDER = REASONING_EFFORT_ORDER

const SUMMARY_LABEL_KEYS: Record<ReasoningSummary, string> = {
  auto: 'agent.speed.summary.auto',
  concise: 'agent.speed.summary.concise',
  detailed: 'agent.speed.summary.detailed'
}

// Canonical tier order, used only to slot a stored-but-unsupported tier among the declared options.
const SERVICE_TIER_ORDER: readonly ServiceTierSelection[] = ['standard', 'auto', 'fast', 'flex']

const WHEEL_STEP_THRESHOLD = 40
const WHEEL_IDLE_RESET_MS = 120
const SPEED_TRIGGER_CLASS =
  'h-7 shrink-0 gap-1 rounded-md px-1.5 text-muted-foreground text-xs hover:text-foreground focus-visible:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground'

export interface ModelSpeedControlProps {
  model: Model
  reasoningEffort: ThinkingOption
  /** Efforts unavailable for the active request tools; stored selection is retained. */
  unavailableReasoningEfforts?: readonly ThinkingOption[]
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

export { resolveSupportedReasoningEffort } from '@shared/ai/reasoning'

/** Coerce a selection to one this model's endpoint declares — its default tier, or Standard when it declares no tiers at all. */
export function resolveSupportedServiceTier(model: Model, tier: ServiceTierSelection): ServiceTierSelection {
  const control = model.requestControls?.serviceTier
  if (!control) return 'standard'
  return control.options.includes(tier) ? tier : control.default
}

interface ReasoningEffortSectionProps {
  supportsReasoning: boolean
  showEffortSlider: boolean
  effortControlLabel: string
  effortLabel: string
  headerFallbackLabel?: string
  headerExtra?: ReactNode
  sliderOptions: readonly { value: string; label: string; isDefault?: boolean }[]
  currentIndex: number
  ultraActive: boolean
  ultraBurst: number
  onSliderValueChange: (index: number) => void
  onRestoreDefault?: () => void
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
  headerExtra,
  sliderOptions,
  currentIndex,
  ultraActive,
  ultraBurst,
  onSliderValueChange,
  onRestoreDefault,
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
        <div className="relative flex min-h-8 items-center justify-center gap-3">
          {supportsReasoning ? (
            <div className="flex min-w-0 items-baseline gap-1.5 px-9 text-sm">
              <span className="sr-only">{effortControlLabel}:</span>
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
            <div className="absolute right-0 flex shrink-0 items-center gap-0.5">{headerExtra}</div>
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
            className="relative mt-2 h-12"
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
                'model-speed-effort-slider h-12',
                'cursor-pointer [&_[data-slot=slider-track]]:h-10 [&_[data-slot=slider-track]]:bg-border [&_[data-slot=slider-track]]:ring-1 [&_[data-slot=slider-track]]:ring-border-subtle [&_[data-slot=slider-track]]:ring-inset',
                '[&_[data-slot=slider-thumb]]:cursor-grab data-[dragging=true]:cursor-grabbing data-[dragging=true]:[&_[data-slot=slider-thumb]]:cursor-grabbing',
                '[&_[data-slot=slider-range]]:bg-primary',
                '[&_[data-slot=slider-thumb]]:z-20 [&_[data-slot=slider-thumb]]:size-12 [&_[data-slot=slider-thumb]]:rounded-full',
                '[&_[data-slot=slider-thumb]]:border-0 [&_[data-slot=slider-thumb]]:bg-popover [&_[data-slot=slider-thumb]]:shadow-xs dark:[&_[data-slot=slider-thumb]]:bg-foreground',
                'not-dark:[&_[data-slot=slider-thumb]]:shadow-[0_0_3px] not-dark:[&_[data-slot=slider-thumb]]:shadow-foreground/25',
                '[&_[data-slot=slider-thumb]:hover]:ring-0 motion-safe:[&_[data-slot=slider-thumb]:hover]:scale-115'
              )}
              onValueChange={([index]) => onSliderValueChange(index)}
            />
            <ReasoningSliderVisual steps={sliderOptions.length - 1} ultraActive={ultraActive} ultraBurst={ultraBurst} />
          </WheelStepControl>
          <div
            className="mt-2 grid gap-1"
            style={{ gridTemplateColumns: `repeat(${sliderOptions.length}, minmax(0, 1fr))` }}>
            {sliderOptions.map((option, index) => (
              <Button
                key={option.value}
                variant="ghost"
                size="sm"
                disabled={disabled}
                aria-pressed={index === currentIndex}
                title={option.label}
                onClick={() => (option.isDefault && onRestoreDefault ? onRestoreDefault() : onSliderValueChange(index))}
                className={cn(
                  'h-auto min-h-8 min-w-0 flex-col gap-0.5 px-0.5 py-1 text-[10px]',
                  index === currentIndex ? 'text-primary' : 'text-muted-foreground'
                )}>
                <span className="max-w-full truncate">{option.label}</span>
                {option.isDefault ? (
                  <span className="text-[9px]">{t('assistants.settings.reasoning_effort.default')}</span>
                ) : null}
              </Button>
            ))}
          </div>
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
    unavailableReasoningEfforts,
    serviceTier = 'standard',
    fastMode = false,
    onServiceTierChange,
    onFastModeChange
  }: Pick<
    ModelSpeedControlProps,
    | 'model'
    | 'reasoningEffort'
    | 'unavailableReasoningEfforts'
    | 'serviceTier'
    | 'fastMode'
    | 'onServiceTierChange'
    | 'onFastModeChange'
  >,
  t: TFunction
) {
  const declaredReasoningOptions = getOrderedThinkingOptions(model)
  const reasoningOptions = declaredReasoningOptions.filter((effort) => !unavailableReasoningEfforts?.includes(effort))
  const supportsReasoning = reasoningOptions.length > 1
  const supportsFast = onFastModeChange !== undefined && model.supportsFastMode === true
  const serviceTierOptions = onServiceTierChange ? (model.requestControls?.serviceTier?.options ?? []) : []
  const supportsServiceTier = serviceTierOptions.length > 0
  // The saved tier stays visible (disabled) when the active model does not declare it.
  const storedServiceTier = serviceTier
  const displayedServiceTiers = serviceTierOptions.includes(storedServiceTier)
    ? serviceTierOptions
    : SERVICE_TIER_ORDER.filter((tier) => serviceTierOptions.includes(tier) || tier === storedServiceTier)

  const sliderEfforts = reasoningOptions.filter((effort) => effort !== 'default')
  const showEffortSlider =
    sliderEfforts.length > 0 &&
    declaredReasoningOptions.filter((effort) => effort !== 'default' && effort !== 'none' && effort !== 'auto').length >
      1

  // A model swap reconciles in an effect owned by the caller. During that one render, preserve
  // provider Default rather than displaying an explicit value the new model rejects.
  const effectiveReasoningEffort = resolveSupportedReasoningEffort(model, reasoningEffort, unavailableReasoningEfforts)
  const selectedOption = supportsReasoning ? effectiveReasoningEffort : undefined
  const defaultSliderEffort = getDefaultReasoningEffort(model, unavailableReasoningEfforts)
  const sliderSelection =
    effectiveReasoningEffort === 'default' &&
    defaultSliderEffort !== undefined &&
    sliderEfforts.includes(defaultSliderEffort)
      ? defaultSliderEffort
      : effectiveReasoningEffort
  const selectedIndex = sliderSelection === 'default' ? -1 : sliderEfforts.indexOf(sliderSelection)
  const currentIndex = selectedIndex >= 0 ? selectedIndex : 0
  const ultraActive = sliderSelection === 'ultra' && sliderEfforts.includes('ultra')
  const displayedEffort = showEffortSlider ? effectiveReasoningEffort : selectedOption
  const effortLabel = displayedEffort ? reasoningEffortLabel(displayedEffort, t) : ''
  const effectiveServiceTier = resolveSupportedServiceTier(model, serviceTier)
  const serviceTierDiffers = storedServiceTier !== effectiveServiceTier
  const defaultServiceTier = model.requestControls?.serviceTier?.default ?? 'standard'
  const hasNonDefaultServiceTier =
    supportsServiceTier && (serviceTierDiffers || effectiveServiceTier !== defaultServiceTier)
  const serviceTierLabel = serviceTierDiffers
    ? `${t(SERVICE_TIER_LABEL_KEYS[storedServiceTier])} → ${t(SERVICE_TIER_LABEL_KEYS[effectiveServiceTier])}`
    : t(SERVICE_TIER_LABEL_KEYS[effectiveServiceTier])
  const fastActive = supportsFast && fastMode
  const triggerLabel = fastMode ? t('agent.speed.fast') : t('agent.speed.label')
  const hasControls = supportsReasoning || supportsServiceTier || supportsFast
  const compactLabel = !hasControls
    ? ''
    : supportsReasoning
      ? [effortLabel, hasNonDefaultServiceTier ? serviceTierLabel : null].filter(Boolean).join(' · ')
      : supportsServiceTier
        ? serviceTierLabel
        : triggerLabel
  const label = !hasControls
    ? ''
    : supportsReasoning
      ? [effortLabel, hasNonDefaultServiceTier ? serviceTierLabel : null, fastActive ? t('agent.speed.fast') : null]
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
    displayedServiceTiers,
    sliderEfforts,
    defaultSliderEffort,
    showEffortSlider,
    effectiveReasoningEffort,
    currentIndex,
    ultraActive,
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
    | 'model'
    | 'reasoningEffort'
    | 'unavailableReasoningEfforts'
    | 'serviceTier'
    | 'fastMode'
    | 'onServiceTierChange'
    | 'onFastModeChange'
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
  unavailableReasoningEfforts,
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
  const unsupportedTierDescriptionId = useId()
  const [ultraBurstState, setUltraBurstState] = useState<{ resetSignal: number; count: number }>({
    resetSignal,
    count: 0
  })
  const ultraBurst = ultraBurstState.resetSignal === resetSignal ? ultraBurstState.count : 0
  const [serviceTierOpen, setServiceTierOpen] = useState(false)
  const state = useMemo(
    () =>
      computeModelSpeedState(
        {
          model,
          reasoningEffort,
          unavailableReasoningEfforts,
          serviceTier,
          fastMode,
          onServiceTierChange,
          onFastModeChange
        },
        t
      ),
    [
      fastMode,
      model,
      onFastModeChange,
      onServiceTierChange,
      reasoningEffort,
      unavailableReasoningEfforts,
      serviceTier,
      t
    ]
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
    displayedServiceTiers,
    sliderEfforts,
    defaultSliderEffort,
    showEffortSlider,
    currentIndex,
    ultraActive,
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
      if (effort === 'ultra' && !ultraActive) {
        setUltraBurstState((prev) => ({
          resetSignal,
          count: prev.resetSignal === resetSignal ? prev.count + 1 : 1
        }))
      }
      onReasoningEffortChange(effort === model.reasoning?.defaultEffort ? 'default' : effort)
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

  const panelContent = (
    <>
      {supportsReasoning || supportsFast ? (
        <ReasoningEffortSection
          key={model.id}
          supportsReasoning={supportsReasoning}
          showEffortSlider={showEffortSlider}
          effortControlLabel={effortControlLabel}
          effortLabel={effortLabel}
          headerFallbackLabel={t('agent.speed.label')}
          headerExtra={fastToggle}
          sliderOptions={sliderEfforts.map((effort) => ({
            value: effort,
            label: reasoningEffortLabel(effort, t),
            isDefault: effort === defaultSliderEffort
          }))}
          currentIndex={currentIndex}
          ultraActive={ultraActive}
          ultraBurst={ultraBurst}
          onSliderValueChange={handleSliderValueChange}
          radioValue={displayedEffort}
          radioOptions={compactEffortOptions}
          onRadioValueChange={(effort) => onReasoningEffortChange(effort as ThinkingOption)}
        />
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
        <div className="mt-4 flex items-center justify-between gap-3">
          <span className="text-xs text-muted-foreground">{serviceTierControlLabel}</span>
          <Popover open={serviceTierOpen} onOpenChange={setServiceTierOpen}>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="sm" aria-label={serviceTierControlLabel} className="h-8 gap-1 px-2 text-xs">
                {state.serviceTierLabel}
                <ChevronDown size={13} />
              </Button>
            </PopoverTrigger>
            <PopoverContent side="bottom" align="end" sideOffset={6} collisionPadding={12} className="w-40 p-1">
              <RadioGroup
                value={storedServiceTier}
                aria-label={serviceTierControlLabel}
                className="gap-0"
                onValueChange={(tier) => {
                  onServiceTierChange?.(tier as ServiceTierSelection)
                  setServiceTierOpen(false)
                }}>
                {displayedServiceTiers.map((tier) => {
                  const isUnsupportedStoredTier = tier === storedServiceTier && serviceTierDiffers
                  return (
                    <ControlRow
                      key={tier}
                      title={
                        isUnsupportedStoredTier
                          ? t('agent.speed.service_tier.unsupported', {
                              effective: t(SERVICE_TIER_LABEL_KEYS[effectiveServiceTier])
                            })
                          : undefined
                      }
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
                          aria-describedby={isUnsupportedStoredTier ? unsupportedTierDescriptionId : undefined}
                        />
                      }>
                      <span>{isUnsupportedStoredTier ? state.serviceTierLabel : t(SERVICE_TIER_LABEL_KEYS[tier])}</span>
                      {isUnsupportedStoredTier ? (
                        <span id={unsupportedTierDescriptionId} className="sr-only">
                          {t('agent.speed.service_tier.unsupported', {
                            effective: t(SERVICE_TIER_LABEL_KEYS[effectiveServiceTier])
                          })}
                        </span>
                      ) : null}
                    </ControlRow>
                  )
                })}
              </RadioGroup>
            </PopoverContent>
          </Popover>
        </div>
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
  unavailableReasoningEfforts,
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
          unavailableReasoningEfforts,
          serviceTier,
          fastMode,
          onServiceTierChange,
          onFastModeChange
        },
        t
      ),
    [
      fastMode,
      model,
      onFastModeChange,
      onServiceTierChange,
      reasoningEffort,
      unavailableReasoningEfforts,
      serviceTier,
      t
    ]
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
            className={SPEED_TRIGGER_CLASS}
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
            <ChevronDown size={12} aria-hidden className="shrink-0" />
          </Button>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn(SPEED_TRIGGER_CLASS, 'dark:text-foreground')}
            aria-label={t('agent.speed.title')}>
            <Gauge size={14} className="shrink-0" />
            <span>{summary.label}</span>
            <ChevronDown size={13} className="shrink-0" />
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent side={side} align={align} sideOffset={8} className="w-80 max-w-[calc(100vw-2rem)] p-4 text-xs">
        <ModelSpeedControlPanel
          model={model}
          reasoningEffort={reasoningEffort}
          unavailableReasoningEfforts={unavailableReasoningEfforts}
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
  resetSignal = 0
}: ReasoningEffortPanelProps) {
  const { t } = useTranslation()
  const [ultraBurstState, setUltraBurstState] = useState<{ resetSignal: number; count: number }>({
    resetSignal,
    count: 0
  })
  const ultraBurst = ultraBurstState.resetSignal === resetSignal ? ultraBurstState.count : 0
  const orderedOptions = useMemo(() => sortEffortOptions(options), [options])

  if (orderedOptions.length <= 1) return null

  const defaultOption = orderedOptions.find((option) => option.normalizedTier === 'default')
  const sliderOptions = orderedOptions.filter((option) => option.normalizedTier !== 'default')
  const showEffortSlider =
    sliderOptions.filter((option) => option.normalizedTier !== 'none' && option.normalizedTier !== 'auto').length > 1
  const gradedOptions = sliderOptions.filter(
    (option) => option.normalizedTier !== 'none' && option.normalizedTier !== 'auto'
  )
  const defaultSliderOption = gradedOptions[Math.floor((gradedOptions.length - 1) / 2)] ?? sliderOptions[0]
  const currentOption = orderedOptions.find((option) => option.value === currentValue)
  const effortLabel = currentOption?.label ?? currentValue
  const effortControlLabel = t('agent.speed.effort')
  const selectedIndex =
    currentOption?.normalizedTier === 'default'
      ? sliderOptions.findIndex((option) => option.value === defaultSliderOption?.value)
      : sliderOptions.findIndex((option) => option.value === currentValue)
  const currentIndex = selectedIndex >= 0 ? selectedIndex : 0
  const ultraActive = currentOption?.normalizedTier === 'ultra'

  const selectValue = (nextValue: string) => {
    if (disabled || nextValue === currentValue) return
    onChange(nextValue)
  }

  const handleSliderValueChange = (index: number) => {
    if (disabled) return
    const nextOption = sliderOptions[index]
    if (!nextOption || nextOption.value === currentValue) return
    if (nextOption.normalizedTier === 'ultra' && !ultraActive) {
      setUltraBurstState((prev) => ({
        resetSignal,
        count: prev.resetSignal === resetSignal ? prev.count + 1 : 1
      }))
    }
    onChange(nextOption.value)
  }

  return (
    <div className={className}>
      <ReasoningEffortSection
        supportsReasoning
        showEffortSlider={showEffortSlider}
        effortControlLabel={effortControlLabel}
        effortLabel={effortLabel}
        sliderOptions={sliderOptions.map((option) => ({
          ...option,
          isDefault: Boolean(defaultOption) && option.value === defaultSliderOption?.value
        }))}
        currentIndex={currentIndex}
        ultraActive={ultraActive}
        ultraBurst={ultraBurst}
        onSliderValueChange={handleSliderValueChange}
        onRestoreDefault={defaultOption ? () => selectValue(defaultOption.value) : undefined}
        radioValue={currentValue}
        radioOptions={orderedOptions}
        onRadioValueChange={selectValue}
        disabled={disabled}
        readOnlyNotice={disabled ? readOnlyNotice : undefined}
      />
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
            className={SPEED_TRIGGER_CLASS}
            aria-label={t('agent.speed.title')}>
            <span>{effortLabel}</span>
            <ChevronDown size={12} aria-hidden className="shrink-0" />
          </Button>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={SPEED_TRIGGER_CLASS}
            aria-label={t('agent.speed.title')}>
            <Gauge size={14} className="shrink-0" />
            <span>{effortLabel}</span>
            <ChevronDown size={13} className="shrink-0" />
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
