import type {
  ReasoningEffort,
  ReasoningWireMode,
  ReasoningWireProfile,
  ReasoningWireTarget
} from '@cherrystudio/provider-registry'

import { noopLogger, type RuntimeLogger } from '../host'
import { DEFAULT_MAX_TOKENS, type ReasoningEffortOption } from '../types/aiSdk'
import type { RuntimeModel } from '../types/model'
import { nearestThinkingOption, resolveBudgetTokens } from '../types/reasoningBudget'

export type CanonicalReasoningSelection = ReasoningEffortOption

export type ResolvedReasoningKind = 'omit' | 'off' | 'auto' | 'effort' | 'budget'

export interface ResolvedReasoningEmission {
  target: ReasoningWireTarget
  value: string | number | boolean
}

export interface ResolvedReasoningInvocation {
  kind: ResolvedReasoningKind
  selection: CanonicalReasoningSelection
  effort?: ReasoningEffort
  budgetTokens?: number
  emissions: ResolvedReasoningEmission[]
}

export interface ResolveReasoningInvocationInput {
  selection: CanonicalReasoningSelection | undefined
  model: Pick<RuntimeModel, 'id' | 'reasoning' | 'userDefaultReasoningEffort'>
  profile: ReasoningWireProfile
  maxTokens?: number
  assistantSummary?: string | null
}

const OMIT: ResolvedReasoningInvocation = {
  kind: 'omit',
  selection: 'default',
  emissions: []
}

function omit(
  reason: string,
  model: Pick<RuntimeModel, 'id'>,
  selection: CanonicalReasoningSelection,
  logger: RuntimeLogger
): ResolvedReasoningInvocation {
  if (selection !== 'default') logger.info(`Reasoning '${selection}' not sent for ${model.id}: ${reason}`)
  return { ...OMIT, selection }
}

export function normalizeRequestedSelection(
  selection: CanonicalReasoningSelection,
  model: Pick<RuntimeModel, 'reasoning'>
): CanonicalReasoningSelection {
  if (selection !== 'auto') return selection
  return (model.reasoning?.selectableEfforts ?? []).includes(selection) ? selection : 'default'
}

function declaredEfforts(model: Pick<RuntimeModel, 'reasoning'>): Exclude<ReasoningEffort, 'none' | 'auto'>[] {
  return (model.reasoning?.selectableEfforts ?? []).filter(
    (effort): effort is Exclude<ReasoningEffort, 'none' | 'auto'> => effort !== 'none' && effort !== 'auto'
  )
}

export function resolveSelection(
  selection: ResolveReasoningInvocationInput['selection'],
  model: Pick<RuntimeModel, 'reasoning' | 'userDefaultReasoningEffort'>
): CanonicalReasoningSelection | undefined {
  if (!selection || selection === 'default') {
    if (model.userDefaultReasoningEffort === undefined) return 'default'
    selection = model.userDefaultReasoningEffort
  }
  const selectable = model.reasoning?.selectableEfforts ?? []
  if (selection === 'none') {
    return selectable.includes(selection) ? selection : undefined
  }

  const declared = declaredEfforts(model)
  if (selection === 'auto') {
    return selectable.includes(selection) || declared.length > 0 ? selection : undefined
  }
  // A toggle-only model has no tier to project onto; an explicit effort can only mean "on".
  if (declared.length === 0) return selectable.includes('auto') ? 'auto' : undefined

  return nearestThinkingOption(selection, declared)
}

function resolveMode(
  selection: CanonicalReasoningSelection,
  profile: ReasoningWireProfile
): ReasoningWireMode | undefined {
  if (profile.disabled) return undefined
  if (selection === 'default') return profile.default
  if (selection === 'none') return profile.off
  if (selection === 'auto') return profile.auto ?? profile.effort
  return profile.effort
}

function modeRequiresEffort(mode: ReasoningWireMode): boolean {
  return mode.operations.some((operation) => operation.value.source === 'effort')
}

function resolveModeEffort(
  selection: CanonicalReasoningSelection,
  mode: ReasoningWireMode,
  model: Pick<RuntimeModel, 'reasoning'>
): ReasoningEffort | undefined {
  if (selection === 'none') return undefined
  if (selection === 'default') {
    if (!modeRequiresEffort(mode)) return undefined
    const tier = model.reasoning?.defaultEffort
    if (tier === undefined || tier === 'auto' || tier === 'none') return undefined

    const declared = declaredEfforts(model)
    if (declared.length === 0) return mode.effortMap?.[tier] ?? tier

    const projected = nearestThinkingOption(tier, declared)
    const nearest = declared.find((effort) => effort === projected)
    return nearest ? (mode.effortMap?.[nearest] ?? nearest) : (mode.effortMap?.[tier] ?? tier)
  }
  const mapped = mode.effortMap?.[selection] ?? selection
  if (selection !== 'auto') return mapped

  const tier = mapped === 'auto' ? model.reasoning?.defaultEffort : mapped
  if (tier === undefined || tier === 'auto') return undefined

  const declared = declaredEfforts(model)
  const projected = nearestThinkingOption(tier, declared)
  const nearest = declared.find((effort) => effort === projected)
  return nearest ? (mode.effortMap?.[nearest] ?? nearest) : tier
}

function resolveModeBudget(
  selection: CanonicalReasoningSelection,
  model: Pick<RuntimeModel, 'reasoning'>,
  policy: Extract<ReasoningWireMode, { budget: unknown }>['budget'],
  maxTokens: number | undefined,
  defaultMaxTokens: number
): number | undefined | null {
  let budget = selection === 'auto' ? policy.autoValue : undefined
  budget ??= resolveBudgetTokens(selection, model.reasoning)

  if (budget === undefined && policy.missing.type === 'fallback') {
    budget = policy.missing.value
  }
  if (budget === undefined) return undefined

  if (policy.min !== undefined) {
    budget = Math.max(policy.min, budget)
  }

  if (policy.clampToMaxTokens) {
    const minimum = policy.min ?? 1024
    const outputLimit = maxTokens ?? defaultMaxTokens
    const maximumBudget = outputLimit - 1
    if (maximumBudget < minimum) return null
    budget = Math.min(Math.max(minimum, budget), maximumBudget)
  }

  return Math.floor(budget)
}

export function resolveReasoningInvocation(
  input: ResolveReasoningInvocationInput,
  logger: RuntimeLogger = noopLogger,
  defaultMaxTokens = DEFAULT_MAX_TOKENS
): ResolvedReasoningInvocation {
  const requested = input.selection ?? 'default'
  if (!input.model.reasoning || input.profile.disabled) {
    return omit('the model declares no reasoning, or its profile is disabled', input.model, requested, logger)
  }

  const selection = resolveSelection(input.selection, input.model)
  if (!selection) return omit('the model does not declare this effort', input.model, requested, logger)

  const mode = resolveMode(selection, input.profile)
  if (!mode) return omit('the profile has no wire mode for this effort', input.model, selection, logger)

  const requiresEffort = modeRequiresEffort(mode)
  const effort = resolveModeEffort(selection, mode, input.model)
  const budgetTokens =
    'budget' in mode
      ? resolveModeBudget(selection, input.model, mode.budget, input.maxTokens, defaultMaxTokens)
      : undefined

  if (budgetTokens === null) {
    return omit("the request's output cap cannot satisfy the wire's budget contract", input.model, selection, logger)
  }

  if ('budget' in mode && mode.budget.missing.type === 'omit-mode' && budgetTokens === undefined) {
    return omit('the wire requires a thinking budget and none could be derived', input.model, selection, logger)
  }

  if (selection === 'default' && requiresEffort && effort === undefined) {
    return omit('the default wire mode requires an effort and the model declares none', input.model, selection, logger)
  }

  const emissions: ResolvedReasoningEmission[] = []
  for (const operation of mode.operations) {
    let value: string | number | boolean | undefined
    switch (operation.value.source) {
      case 'literal':
        value = operation.value.value
        break
      case 'effort':
        value = effort
        break
      case 'budget':
        value = budgetTokens
        break
      case 'assistant-summary':
        value = input.assistantSummary ?? undefined
        break
    }
    if (value !== undefined) emissions.push({ target: operation.target, value })
  }

  if (emissions.length === 0) return omit('the mode produced no wire values', input.model, selection, logger)

  const kind: ResolvedReasoningKind =
    budgetTokens !== undefined ? 'budget' : selection === 'none' ? 'off' : selection === 'auto' ? 'auto' : 'effort'

  return {
    kind,
    selection,
    effort,
    budgetTokens,
    emissions
  }
}

function encodeEmissions(invocation: ResolvedReasoningInvocation): Record<string, unknown> {
  const result: Record<string, unknown> = {}

  for (const emission of invocation.emissions) {
    const path = emission.target.split('.')
    let cursor = result
    for (let index = 0; index < path.length - 1; index += 1) {
      const key = path[index]
      cursor[key] ??= {}
      cursor = cursor[key] as Record<string, unknown>
    }
    cursor[path[path.length - 1]] = emission.value
  }

  return result
}

export function encodeReasoningInvocation(invocation: ResolvedReasoningInvocation): Record<string, unknown> {
  return encodeEmissions(invocation)
}
