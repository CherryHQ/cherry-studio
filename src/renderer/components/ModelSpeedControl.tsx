/**
 * Speed popover for a model: reasoning effort, reasoning summary, service tier
 * and fast mode. Every row hides itself unless the model declares the knob;
 * the three optional ones also need a handler, so a surface with nowhere to
 * persist a selection is not offered it. The whole popover hides when no row
 * survives.
 */

import type { TFunction } from 'i18next'
import { ChevronDown, Circle, CircleCheck, Gauge, Zap } from 'lucide-react'
import { type ComponentProps, type ReactNode, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ControlRow,
  Popover,
  PopoverContent,
  PopoverTrigger,
  RadioGroup,
  RadioGroupItem,
  ScrollArea
} from '@cherrystudio/ui'
import type { ThinkingOption } from '@renderer/types/reasoning'
import {
  getOrderedThinkingOptions,
  REASONING_EFFORT_ORDER,
  reasoningEffortLabel,
  SERVICE_TIER_LABEL_KEYS
} from '@renderer/utils/reasoning'
import { cn } from '@renderer/utils/style'
import { resolveSupportedReasoningEffort } from '@shared/ai/reasoning'
import type { Model, ReasoningSummary, ServiceTierSelection } from '@shared/data/types/model'

const SUMMARY_LABEL_KEYS: Record<ReasoningSummary, string> = {
  auto: 'agent.speed.summary.auto',
  concise: 'agent.speed.summary.concise',
  detailed: 'agent.speed.summary.detailed'
}

// Shared order for provider tiers, Fast mode and unavailable saved tiers.
const SERVICE_TIER_ORDER: readonly ServiceTierSelection[] = ['standard', 'auto', 'fast', 'flex']

const SPEED_POPOVER_CLASS =
  'w-64 max-w-[calc(100vw-2rem)] max-h-[min(28rem,var(--radix-popover-content-available-height))] overflow-y-auto overscroll-contain p-2 text-xs'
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
}

export type ReasoningEffortPanelProps = Omit<ReasoningEffortControlProps, 'side'> & {
  className?: string
  compact?: boolean
}

export interface ReasoningEffortControlOption {
  value: string
  label: string
  /** Normalized tier key used for ordering and icons (e.g. 'default', 'none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'). */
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

function normalizeEffortTier(tier?: string): string | undefined {
  const normalized = tier?.trim().toLowerCase()
  if (!normalized) return undefined
  return normalized === 'off' ? 'none' : normalized
}

function sortEffortOptions(options: readonly ReasoningEffortControlOption[]): ReasoningEffortControlOption[] {
  const rank = (tier?: string) => {
    const index = REASONING_EFFORT_ORDER.indexOf(tier as ThinkingOption)
    return index === -1 ? REASONING_EFFORT_ORDER.length : index
  }
  return options
    .map((option) => ({ ...option, tier: normalizeEffortTier(option.tier ?? option.value) }))
    .sort((a, b) => rank(a.tier) - rank(b.tier))
}

export { resolveSupportedReasoningEffort } from '@shared/ai/reasoning'

/** Coerce a selection to one this model's endpoint declares — its default tier, or Standard when it declares no tiers at all. */
export function resolveSupportedServiceTier(model: Model, tier: ServiceTierSelection): ServiceTierSelection {
  const control = model.requestControls?.serviceTier
  if (!control) return 'standard'
  return control.options.includes(tier) ? tier : control.default
}

const EFFORT_DASHES: Partial<Record<ThinkingOption, string>> = {
  minimal: '1 7',
  low: '10 5.7',
  medium: '6 4.47',
  high: '3 4.85',
  xhigh: '0.5 4.73'
}

function SpeedOptionGroup({
  label,
  options,
  value,
  disabled,
  onChange
}: {
  label: string
  options: readonly (ReasoningEffortControlOption & { disabledReason?: string; displayLabel?: ReactNode })[]
  value: string
  disabled?: boolean
  onChange: (value: string) => void
}) {
  return (
    <div>
      <div className="px-2 py-1 font-medium text-muted-foreground text-xs">{label}</div>
      <RadioGroup aria-label={label} value={value} onValueChange={onChange} className="gap-0">
        {options.map((option) => (
          <ControlRow
            key={option.value}
            title={option.disabledReason}
            className={cn(
              'min-h-9 rounded-md px-2 py-2 text-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring',
              disabled || option.disabledReason ? 'opacity-60' : 'hover:bg-accent'
            )}
            control={
              <>
                <RadioGroupItem
                  value={option.value}
                  aria-label={option.label}
                  className="sr-only"
                  disabled={disabled || Boolean(option.disabledReason)}
                  aria-description={option.disabledReason}
                />
                {value === option.value ? (
                  <CircleCheck className="text-foreground" size={16} aria-hidden />
                ) : (
                  <Circle
                    className="text-foreground"
                    size={16}
                    aria-hidden
                    strokeDasharray={EFFORT_DASHES[(option.tier ?? option.value) as ThinkingOption]}
                  />
                )}
              </>
            }>
            <span className="min-w-0 wrap-anywhere">{option.displayLabel ?? option.label}</span>
          </ControlRow>
        ))}
      </RadioGroup>
    </div>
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
  const fastActive = supportsFast && fastMode
  const fastViaToggle = supportsFast && !serviceTierOptions.includes('fast')
  const effectiveServiceTier = resolveSupportedServiceTier(model, serviceTier)
  const hasSpeedControl = supportsServiceTier || supportsFast
  const serviceTierDiffers =
    onServiceTierChange !== undefined && hasSpeedControl && serviceTier !== effectiveServiceTier
  // Keep the saved tier outside the radio group when it has no native row or would select temporary Fast.
  const separateFallback = serviceTierDiffers && (!supportsServiceTier || (fastViaToggle && serviceTier === 'fast'))
  const selectedTier = separateFallback ? effectiveServiceTier : serviceTier
  const displayedServiceTiers = SERVICE_TIER_ORDER.filter(
    (tier) =>
      (supportsServiceTier ? serviceTierOptions.includes(tier) || tier === selectedTier : tier === 'standard') ||
      (fastViaToggle && tier === 'fast')
  )

  // Keep an explicit Default checked even when request resolution falls back to a concrete grade.
  const displayedEffort = reasoningOptions.includes(reasoningEffort)
    ? reasoningEffort
    : resolveSupportedReasoningEffort(model, reasoningEffort, unavailableReasoningEfforts)
  const effortLabel = supportsReasoning ? reasoningEffortLabel(displayedEffort, t) : ''
  const defaultServiceTier = model.requestControls?.serviceTier?.default ?? 'standard'
  const hasNonDefaultServiceTier =
    !fastActive && (serviceTierDiffers || (supportsServiceTier && effectiveServiceTier !== defaultServiceTier))
  const serviceTierLabel = serviceTierDiffers
    ? `${t(SERVICE_TIER_LABEL_KEYS[serviceTier])} → ${t(SERVICE_TIER_LABEL_KEYS[effectiveServiceTier])}`
    : t(SERVICE_TIER_LABEL_KEYS[effectiveServiceTier])
  const hasControls = supportsReasoning || hasSpeedControl
  const speedLabel = fastActive
    ? t('agent.speed.fast')
    : supportsServiceTier || serviceTierDiffers
      ? serviceTierLabel
      : t('agent.speed.label')
  const compactLabel = supportsReasoning
    ? [effortLabel, hasNonDefaultServiceTier ? serviceTierLabel : null].filter(Boolean).join(' · ')
    : hasControls
      ? speedLabel
      : ''
  const label = supportsReasoning && fastActive ? `${compactLabel} · ${speedLabel}` : compactLabel

  return {
    reasoningOptions,
    supportsReasoning,
    supportsFast,
    fastActive,
    fastViaToggle,
    supportsServiceTier,
    selectedTier,
    displayedServiceTiers,
    displayedEffort,
    effectiveServiceTier,
    serviceTierDiffers,
    separateFallback,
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
  compact = false
}: ModelSpeedControlPanelProps) {
  const { t } = useTranslation()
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
    selectedTier,
    displayedServiceTiers,
    displayedEffort,
    effectiveServiceTier,
    serviceTierDiffers
  } = state
  const fallbackReason = serviceTierDiffers
    ? t('agent.speed.service_tier.unsupported', { effective: t(SERVICE_TIER_LABEL_KEYS[effectiveServiceTier]) })
    : undefined
  const selectedSpeed = state.fastActive ? 'fast' : supportsServiceTier ? selectedTier : 'standard'
  const handleSpeedChange = (speed: string) => {
    if (speed === 'fast' && state.fastViaToggle) {
      onFastModeChange?.(true)
      return
    }
    // Fast overrides service_tier on the wire. Release it even when returning to the saved tier.
    if (state.fastActive) onFastModeChange?.(false)
    if (supportsServiceTier && speed !== serviceTier) onServiceTierChange?.(speed as ServiceTierSelection)
  }
  const panelContent = (
    <>
      {supportsReasoning ? (
        <SpeedOptionGroup
          label={t('assistants.settings.reasoning_effort.label')}
          options={reasoningOptions.map((effort) => ({ value: effort, label: reasoningEffortLabel(effort, t) }))}
          value={displayedEffort}
          onChange={(effort) => onReasoningEffortChange(effort as ThinkingOption)}
        />
      ) : null}
      {supportsFast || supportsServiceTier ? (
        <div className={supportsReasoning ? 'mt-2 border-frame-border border-t pt-2' : undefined}>
          <SpeedOptionGroup
            label={t('agent.speed.response_speed')}
            options={displayedServiceTiers.map((tier) => {
              if (tier === 'fast' && state.fastViaToggle) {
                const label = t('agent.speed.fast')
                return {
                  value: tier,
                  label,
                  displayLabel: (
                    <span className="flex items-center gap-1">
                      {label}
                      <Zap size={12} aria-hidden className="shrink-0 text-muted-foreground" />
                    </span>
                  )
                }
              }
              const label = t(SERVICE_TIER_LABEL_KEYS[tier])
              if (tier === serviceTier && fallbackReason && !state.separateFallback) {
                return { value: tier, label, displayLabel: state.serviceTierLabel, disabledReason: fallbackReason }
              }
              return { value: tier, label }
            })}
            value={selectedSpeed}
            onChange={handleSpeedChange}
          />
          {state.separateFallback ? (
            <div
              role="status"
              className="mt-1.5 rounded-md bg-muted/50 px-2 py-1.5 text-[11px] text-muted-foreground leading-snug">
              <div className="flex flex-wrap justify-between gap-x-2">
                <span>{t('agent.speed.service_tier.label')}</span>
                <span>{state.serviceTierLabel}</span>
              </div>
              <div>{fallbackReason}</div>
            </div>
          ) : null}
        </div>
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
  const summary = useMemo(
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

  if (!summary.hasControls) return null

  return (
    <Popover>
      <PopoverTrigger asChild>
        {compact ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="model-speed-trigger"
            className={SPEED_TRIGGER_CLASS}
            aria-label={t('agent.speed.title')}>
            {!summary.supportsReasoning &&
            !summary.supportsServiceTier &&
            !summary.serviceTierDiffers &&
            !summary.fastActive ? (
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
      <PopoverContent side={side} align={align} sideOffset={8} className={SPEED_POPOVER_CLASS}>
        <ModelSpeedControlPanel
          model={model}
          reasoningEffort={reasoningEffort}
          unavailableReasoningEfforts={unavailableReasoningEfforts}
          reasoningSummary={reasoningSummary}
          serviceTier={serviceTier}
          fastMode={fastMode}
          compact={compact}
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
  className
}: ReasoningEffortPanelProps) {
  const { t } = useTranslation()
  const orderedOptions = useMemo(() => sortEffortOptions(options), [options])
  if (orderedOptions.length <= 1) return null

  return (
    <div className={className}>
      {disabled && readOnlyNotice ? (
        <p role="status" className="mb-2 px-2 text-xs text-muted-foreground">
          {readOnlyNotice}
        </p>
      ) : null}
      <SpeedOptionGroup
        label={t('assistants.settings.reasoning_effort.label')}
        options={orderedOptions}
        value={currentValue}
        disabled={disabled}
        onChange={onChange}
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
  if (options.length <= 1) return null
  const currentOption = options.find((option) => option.value === currentValue)
  const effortLabel = currentOption?.label ?? currentValue

  return (
    <Popover>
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
      <PopoverContent side={side} align={align} sideOffset={8} className={SPEED_POPOVER_CLASS}>
        <ReasoningEffortPanel
          options={options}
          currentValue={currentValue}
          disabled={disabled}
          readOnlyNotice={readOnlyNotice}
          onChange={onChange}
        />
      </PopoverContent>
    </Popover>
  )
}
