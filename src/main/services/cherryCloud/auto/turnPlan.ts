/**
 * Per-turn model selection for Cherry Cloud Auto, following the Cloud API protocol
 * `docs/protocol/auto-model-policy.md` (`buildTurnPlan` / `commitAutoChoice`).
 */
import type {
  CherryCloudAutoCandidate,
  CherryCloudAutoPolicy,
  CherryCloudAutoProfile
} from '@shared/ipc/schemas/cherryCloud'

export type AutoReasoning = 'required' | 'preferred' | 'avoid' | null

/** What one turn asks of the model that answers it. */
export interface AutoTurnNeeds {
  profile: CherryCloudAutoProfile
  sendsImages: boolean
  sendsFiles: boolean
  usesTools: boolean
  reasoning: AutoReasoning
  /** Estimated input tokens: system prompt, history, new content, tool definitions and attachments. */
  inputTokens: number
  /** The output limit the request asks for; undefined leaves each model's own default. */
  maxOutputTokens: number | undefined
}

/** A model the turn could run on, from the policy or resolved from the local catalog. */
export interface AutoModelSpec {
  modelId: string
  endpointType: string
  capabilities: readonly string[]
  contextWindow: number
  maxOutputTokens: number
}

/** The model a conversation last answered on under Auto, and the policy record it was chosen under. */
export interface AutoChoice {
  modelId: string
  version: string
}

export interface AutoTurnPlan {
  /** Cloud model IDs to try in order, at most `fallback.maxAttempts`. */
  attempts: string[]
  version: string
  stickyModelId: string | null
}

export interface BuildAutoTurnPlanOptions {
  supportsEndpoint: (endpointType: string) => boolean
  /** Whether this account can call the model right now; the catalog alone grants nothing. */
  isCallable: (modelId: string) => boolean
  /** Metadata for a fallback ID from the current catalog, or null when it cannot be confirmed. */
  resolveFallback: (modelId: string) => AutoModelSpec | null
  previousChoice: AutoChoice | null
  /** The output a model reserves when the request sets no limit, such as the Anthropic `max_tokens` default. */
  defaultOutputTokens?: (model: AutoModelSpec) => number | undefined
}

function requiredCapabilities(needs: AutoTurnNeeds): string[] {
  return [
    ...(needs.sendsImages ? ['image-recognition'] : []),
    ...(needs.sendsFiles ? ['file-input'] : []),
    ...(needs.usesTools ? ['function-call'] : []),
    ...(needs.reasoning === 'required' ? ['reasoning'] : [])
  ]
}

function uniqueById<T extends { modelId: string }>(models: T[]): T[] {
  const seen = new Set<string>()
  return models.filter((model) => !seen.has(model.modelId) && seen.add(model.modelId))
}

function selectProfile(policy: CherryCloudAutoPolicy, preferred: CherryCloudAutoProfile) {
  return (
    policy.profiles[preferred] ??
    (preferred === 'quick' ? policy.profiles.chat : undefined) ??
    policy.profiles[policy.defaultProfile]
  )
}

export function buildAutoTurnPlan(
  policy: CherryCloudAutoPolicy,
  needs: AutoTurnNeeds,
  options: BuildAutoTurnPlanOptions
): AutoTurnPlan {
  const version = policy.version
  const profile = selectProfile(policy, needs.profile)
  if (!profile) return { attempts: [], version, stickyModelId: null }

  const capabilities = requiredCapabilities(needs)
  const hardMatch = (model: AutoModelSpec): boolean =>
    options.supportsEndpoint(model.endpointType) &&
    options.isCallable(model.modelId) &&
    (needs.maxOutputTokens === undefined || needs.maxOutputTokens <= model.maxOutputTokens) &&
    needs.inputTokens + (needs.maxOutputTokens ?? options.defaultOutputTokens?.(model) ?? 0) <= model.contextWindow &&
    capabilities.every((capability) => model.capabilities.includes(capability))
  // Rule bounds are inclusive and limit the estimated input, not the total budget.
  const ruleMatch = (rule: CherryCloudAutoCandidate): boolean =>
    needs.inputTokens >= (rule.minContextTokens ?? 0) &&
    needs.inputTokens <= (rule.maxContextTokens ?? Number.POSITIVE_INFINITY) &&
    rule.requiredCapabilities.every((capability) => rule.capabilities.includes(capability)) &&
    (rule.whenReasoning === null || rule.whenReasoning === needs.reasoning)

  const callable = profile.candidates.filter(hardMatch)
  const strict = callable.filter(ruleMatch)
  const reserve = profile.fallbackModelIds.flatMap((modelId) => {
    const model = options.resolveFallback(modelId)
    return model && hardMatch(model) ? [model] : []
  })
  const ordered = uniqueById<AutoModelSpec>([...strict, ...callable, ...reserve])

  const previous = options.previousChoice
  const keepsPrevious =
    policy.stickiness.mode !== 'none' &&
    previous !== null &&
    (!policy.stickiness.resetOnRevisionChange || previous.version === version)
  const sticky = keepsPrevious ? (ordered.find((model) => model.modelId === previous.modelId) ?? null) : null
  const attempts = uniqueById(sticky ? [sticky, ...ordered] : ordered)
    .slice(0, policy.fallback.maxAttempts)
    .map((model) => model.modelId)
  return { attempts, version, stickyModelId: sticky?.modelId ?? null }
}

/**
 * The choice a conversation remembers after a turn succeeds on `actualModelId`. Under `upgrade_only`, a
 * turn that answered on a fallback still prefers the sticky model next time.
 */
export function nextAutoChoice(
  policy: CherryCloudAutoPolicy,
  plan: AutoTurnPlan,
  actualModelId: string
): AutoChoice | null {
  const mode = policy.stickiness.mode
  if (mode === 'none') return null
  if (mode === 'conversation' || plan.stickyModelId === null) return { modelId: actualModelId, version: plan.version }
  return { modelId: plan.stickyModelId, version: plan.version }
}
