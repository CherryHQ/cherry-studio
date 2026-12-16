import {
  REASONING_FORMAT_PROFILES,
  selectFormatWire,
  type EndpointType,
  type ReasoningWireProfile,
  type ReasoningWireTarget
} from '@cherrystudio/provider-registry'
import type { Model } from '@shared/data/types/model'
import {
  ConcreteReasoningEffortSchema,
  ReasoningOverridesSchema,
  ReasoningEndpointOverridesSchema,
  REASONING_ENDPOINTS,
  type ReasoningEndpointOverride,
  type ReasoningShape
} from '@shared/data/types/reasoningOverrides'

import type { ResolvedReasoningProfile } from '../ProviderRegistryService'

function compatibilityWire(
  shape: ReasoningShape,
  base: ResolvedReasoningProfile,
  endpoint: EndpointType
): ReasoningWireProfile {
  if (shape.type === 'adaptive') {
    return selectFormatWire(
      REASONING_FORMAT_PROFILES.anthropic,
      base.wireDialect === 'adaptive-always' || base.wireDialect === 'adaptive-between-tools'
        ? base.wireDialect
        : 'effort'
    )
  }
  if (shape.type === 'budget') {
    return selectFormatWire(
      REASONING_FORMAT_PROFILES[endpoint === 'anthropic-messages' ? 'anthropic' : 'gemini'],
      'budget'
    )
  }
  if (shape.type === 'level') return REASONING_FORMAT_PROFILES.gemini.wire
  if (shape.type === 'chat-template') {
    const target: ReasoningWireTarget = `chat_template_kwargs.${shape.flag}`
    return {
      off: { operations: [{ target, value: { source: 'literal', value: false } }] },
      auto: { operations: [{ target, value: { source: 'literal', value: true } }] }
    }
  }
  const target: ReasoningWireTarget = shape.type === 'flat-effort' ? 'reasoning_effort' : 'reasoning.effort'
  return {
    off: { operations: [{ target, value: { source: 'literal', value: 'none' } }] },
    auto: { operations: [{ target, value: { source: 'effort' } }], effortMap: { auto: 'medium' } },
    effort: { operations: [{ target, value: { source: 'effort' } }] }
  }
}

/** Resolve explicit intent after registry inference; never modify the catalog or saved selection. */
export function applyReasoningOverrides(
  model: Model,
  base: ResolvedReasoningProfile,
  endpoint: EndpointType | undefined,
  selectable: readonly string[]
): ResolvedReasoningProfile {
  const saved = model.reasoningOverrides == null ? undefined : ReasoningOverridesSchema.parse(model.reasoningOverrides)
  const key = REASONING_ENDPOINTS.find((candidate) => candidate === endpoint)
  const merged = { ...saved?.model, ...(key ? saved?.endpoints?.[key] : undefined) }
  const overrides: ReasoningEndpointOverride = key
    ? ReasoningEndpointOverridesSchema.shape[key].unwrap().parse(merged)
    : ReasoningOverridesSchema.shape.model.unwrap().parse(merged)
  if (!Object.keys(overrides).length) return base
  if (!key) throw new Error('Reasoning overrides require a reasoning endpoint')
  const active = { ...base, overrides }
  if (!model.capabilities.includes('reasoning') || overrides.sendParameters === false) {
    return { ...active, wire: { disabled: true }, support: base.support ?? { controls: [] } }
  }
  const wire: ReasoningWireProfile = {
    ...(overrides.shape ? compatibilityWire(overrides.shape, base, key) : base.wire)
  }
  const modes = [wire.default, wire.off, wire.auto, wire.effort]
  const usesBudget = modes.some((mode) => mode && 'budget' in mode)
  const usesEffort = wire.effort?.operations.some((operation) => operation.value.source === 'effort') ?? false
  const hasTiers = usesBudget || usesEffort
  const levels =
    overrides.levels ??
    (hasTiers
      ? selectable.flatMap((value) => {
          const parsed = ConcreteReasoningEffortSchema.safeParse(value)
          return parsed.success ? [parsed.data] : []
        })
      : [])
  const invalid = (field: string, message: string): never => {
    throw new Error(`reasoningOverrides.${field}: ${message}`)
  }
  if (levels.length && !hasTiers) invalid('levels', 'Selected format has no tiers')
  for (const operation of wire.effort?.operations ?? []) {
    if (operation.value.source !== 'effort') continue
    const accepted =
      operation.target === 'thinkingConfig.thinkingLevel'
        ? ['minimal', 'low', 'medium', 'high']
        : operation.target === 'effort'
          ? ['low', 'medium', 'high', 'xhigh', 'max']
          : undefined
    if (accepted && levels.some((level) => !accepted.includes(wire.effort?.effortMap?.[level] ?? level))) {
      invalid('levels', `Adapter field ${operation.target} accepts only ${accepted.join(', ')}`)
    }
  }
  if (overrides.offEnabled === true && !wire.off) invalid('offEnabled', 'Selected profile cannot encode Off')
  for (const [source, target] of Object.entries(overrides.effortMap ?? {})) {
    if (!levels.includes(target)) invalid(`effortMap.${source}`, 'Target is not an allowed tier')
  }
  if (overrides.budget) {
    if (!usesBudget) invalid('budget', 'Selected format has no token budget')
    const { min, max, byLevel } = overrides.budget
    const inheritedLimits =
      base.support?.thinkingTokenLimits ?? base.support?.controls?.find((control) => control.kind === 'budget')
    const hardMin = Math.max(key === 'anthropic-messages' ? 1024 : 0, inheritedLimits?.min ?? 0)
    if (min < hardMin || (inheritedLimits?.max !== undefined && max > inheritedLimits.max)) {
      invalid('budget', 'Limits exceed the model profile')
    }
    for (const level of Object.keys(byLevel ?? {}))
      if (!levels.some((candidate) => candidate === level)) {
        invalid(`budget.byLevel.${level}`, 'Budget key is not an allowed tier')
      }
  }
  if (overrides.offEnabled === false) delete wire.off
  if (overrides.auto?.mode === 'disabled') delete wire.auto
  else if (overrides.auto) {
    if (!wire.auto) invalid('auto', 'Selected profile cannot encode Auto')
    if (overrides.auto.mode === 'effort') {
      if (!wire.auto?.operations.some((operation) => operation.value.source === 'effort'))
        invalid('auto', 'Auto does not use a tier')
      if (!levels.includes(overrides.auto.effort)) invalid('auto.effort', 'Target is not an allowed tier')
      wire.auto = { ...wire.auto!, effortMap: { ...wire.auto?.effortMap, auto: overrides.auto.effort } }
    }
  }
  const off = overrides.offEnabled ?? selectable.includes('none')
  const auto = overrides.auto ? overrides.auto.mode !== 'disabled' : selectable.includes('auto')
  const values = [
    ...(off && wire.off ? ['none' as const] : []),
    ...levels,
    ...(auto && wire.auto ? ['auto' as const] : [])
  ]
  const support = {
    ...base.support,
    controls: [{ kind: 'effort' as const, values }],
    ...(overrides.budget
      ? {
          thinkingTokenLimits: {
            min: overrides.budget.min,
            max: overrides.budget.max,
            default: overrides.budget.default
          }
        }
      : {})
  }
  return { ...active, support, wire }
}
