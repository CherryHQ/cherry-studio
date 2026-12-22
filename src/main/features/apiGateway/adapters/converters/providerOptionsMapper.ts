/**
 * Provider Options Mapper
 *
 * Normalizes reasoning controls from each gateway input dialect, then routes
 * them through the same descriptor-driven builders as Cherry's native chat
 * path. Native Anthropic and Gemini requests keep a lossless fast path when
 * the target speaks the same dialect.
 */

import type { ProviderOptions } from '@ai-sdk/provider-utils'
import type { MessageCreateParams } from '@anthropic-ai/sdk/resources/messages'

import type { ReasoningEffort } from '@cherrystudio/openai/resources'
import { projectRuntimeReasoning, providerRegistryService } from '@data/services/ProviderRegistryService'
import {
  resolveAiSdkProviderId,
  resolveEffectiveEndpoint,
  resolveEndpointProviderOptionsKey
} from '@main/ai/provider/endpoint'
import { buildResolvedReasoningProviderOptions } from '@main/ai/utils/options'
import { resolveReasoningInvocation } from '@main/ai/utils/reasoningSerializers'
import { nearestEffortForBudget } from '@shared/ai/reasoning'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { type ReasoningEffortOption, ReasoningEffortOptionSchema } from '@shared/types/aiSdk'

// Re-export for use by message converters.
export type { ReasoningEffort }

type GatewayReasoningEffort = ReasoningEffortOption
type GeminiThinkingConfig = { includeThoughts?: boolean; thinkingBudget?: number; thinkingLevel?: string | number }
type AnthropicThinkingConfig = NonNullable<MessageCreateParams['thinking']>

function resolveProviderReasoningContext(
  provider: Provider,
  model: Model,
  resolvedEndpoint = resolveEffectiveEndpoint(provider, model)
) {
  const { endpointType } = resolvedEndpoint
  const reasoningProfile = providerRegistryService.resolveReasoningProfile(provider, model, endpointType)
  return {
    aiSdkProviderId: resolveAiSdkProviderId(provider, endpointType),
    endpointType,
    invocationModel: reasoningProfile.support
      ? { ...model, reasoning: projectRuntimeReasoning(reasoningProfile.support, reasoningProfile.wire) }
      : model,
    providerOptionsKey: resolveEndpointProviderOptionsKey(provider, resolvedEndpoint),
    reasoningProfile
  }
}

type ProviderReasoningContext = ReturnType<typeof resolveProviderReasoningContext>

function buildProviderOptions(
  context: ProviderReasoningContext,
  effort: GatewayReasoningEffort,
  maxTokens?: number
): ProviderOptions {
  const reasoning = resolveReasoningInvocation({
    selection: effort,
    model: context.invocationModel,
    profile: context.reasoningProfile.wire,
    maxTokens
  })
  return buildResolvedReasoningProviderOptions({
    aiSdkProviderId: context.aiSdkProviderId,
    providerOptionsKey: context.providerOptionsKey,
    endpointType: context.endpointType,
    reasoning
  }) as ProviderOptions
}

/** Emit a native effort only when the resolved wire carries an effort field, projected through the descriptor pipeline. */
function resolveNativeAnthropicEffort(
  context: ProviderReasoningContext,
  effort: GatewayReasoningEffort | null | undefined,
  maxTokens?: number
): GatewayReasoningEffort | undefined {
  if (effort == null || effort === 'default') return undefined
  const invocation = resolveReasoningInvocation({
    selection: effort,
    model: context.invocationModel,
    profile: context.reasoningProfile.wire,
    maxTokens
  })
  const emission = invocation.emissions.find((candidate) => candidate.target === 'effort')
  return typeof emission?.value === 'string' ? (emission.value as GatewayReasoningEffort) : undefined
}

function canPassThroughAnthropicReasoning(
  context: ProviderReasoningContext,
  config: AnthropicThinkingConfig | undefined
): boolean {
  if (context.providerOptionsKey !== 'anthropic' || !config) return context.providerOptionsKey === 'anthropic'

  const matchesThinkingType = (mode: 'off' | 'auto' | 'effort') =>
    context.reasoningProfile.wire[mode]?.operations.some(
      (operation) =>
        operation.target === 'thinking.type' &&
        operation.value.source === 'literal' &&
        operation.value.value === config.type
    ) ?? false

  if (config.type === 'enabled') {
    return (
      matchesThinkingType('effort') &&
      context.reasoningProfile.wire.effort?.operations.some(
        (operation) => operation.target === 'thinking.budgetTokens' && operation.value.source === 'budget'
      ) === true
    )
  }
  return matchesThinkingType('off') || matchesThinkingType('auto') || matchesThinkingType('effort')
}

const ANTHROPIC_THINKING_DISPLAYS = new Set(['omitted', 'summarized', 'updates'])

function readAnthropicThinkingDisplay(config: AnthropicThinkingConfig): string | undefined {
  if (!('display' in config) || typeof config.display !== 'string') return undefined
  return ANTHROPIC_THINKING_DISPLAYS.has(config.display) ? config.display : undefined
}

/** Keep Anthropic-native thinking envelopes byte-for-byte equivalent; effort arrives pre-projected. */
function passThroughAnthropicReasoning(
  config: AnthropicThinkingConfig | undefined,
  effort: GatewayReasoningEffort | null | undefined
): ProviderOptions | undefined {
  if (!config && effort == null) return undefined
  const display = config ? readAnthropicThinkingDisplay(config) : undefined
  return {
    anthropic: {
      ...(config
        ? {
            thinking:
              config.type === 'enabled'
                ? { type: 'enabled', budgetTokens: config.budget_tokens, ...(display ? { display } : {}) }
                : { type: config.type, ...(display ? { display } : {}) }
          }
        : {}),
      ...(effort != null ? { effort } : {})
    }
  }
}

const GEMINI_NATIVE_THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh'])
const GEMINI_UNSPECIFIED_THINKING_LEVEL = 'thinking_level_unspecified'

/** Normalize Gemini enum names and ProtoJSON numbers while preserving unknown values for SDK validation. */
function normalizeGeminiThinkingLevel(level: string | number | undefined): string | number | undefined {
  if (typeof level === 'number') {
    switch (level) {
      case 0:
        return undefined
      case 1:
        return 'low'
      case 2:
        return 'medium'
      case 3:
        return 'high'
      case 4:
        return 'minimal'
      default:
        return level
    }
  }
  if (typeof level !== 'string') return undefined
  const normalized = level.trim().toLowerCase()
  if (normalized === GEMINI_UNSPECIFIED_THINKING_LEVEL) return undefined
  return GEMINI_NATIVE_THINKING_LEVELS.has(normalized) ? normalized : level
}

/** Keep Gemini sentinels and optional fields as supplied, normalizing wire enum case. */
function passThroughGeminiThinking(thinkingConfig: GeminiThinkingConfig): ProviderOptions | undefined {
  const { includeThoughts, thinkingBudget, thinkingLevel } = thinkingConfig
  const nativeThinkingConfig: GeminiThinkingConfig = {}
  if (typeof thinkingBudget === 'number') nativeThinkingConfig.thinkingBudget = thinkingBudget
  if (typeof includeThoughts === 'boolean') nativeThinkingConfig.includeThoughts = includeThoughts
  const normalizedLevel = normalizeGeminiThinkingLevel(thinkingLevel)
  if (normalizedLevel !== undefined) nativeThinkingConfig.thinkingLevel = normalizedLevel
  if (Object.keys(nativeThinkingConfig).length === 0) return undefined
  return { google: { thinkingConfig: nativeThinkingConfig } }
}

/** Map an Anthropic thinking configuration to the resolved model's target dialect. */
export function mapAnthropicThinkingToProviderOptions(
  provider: Provider,
  model: Model,
  config: MessageCreateParams['thinking'],
  effort?: GatewayReasoningEffort | null,
  maxTokens?: number
): ProviderOptions | undefined {
  const resolvedEndpoint = resolveEffectiveEndpoint(provider, model)
  const { endpointType } = resolvedEndpoint
  let context: ProviderReasoningContext | undefined
  if (endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
    context = resolveProviderReasoningContext(provider, model, resolvedEndpoint)
    if (canPassThroughAnthropicReasoning(context, config)) {
      return passThroughAnthropicReasoning(config, resolveNativeAnthropicEffort(context, effort, maxTokens))
    }
  }
  // Ollama's ChatHandler 400s when `think` is true for a model that lacks
  // thinking capability. The SDK default ({type:'adaptive'}) would map to
  // think:true, breaking agent mode for non-thinking models. Only emit think
  // when the user explicitly enabled thinking or set a reasoning effort.
  if (endpointType === ENDPOINT_TYPE.OLLAMA_CHAT) {
    if (config?.type !== 'disabled' && effort == null && config?.type !== 'enabled') return undefined
    const context = resolveProviderReasoningContext(provider, model, resolvedEndpoint)
    if (config?.type === 'disabled') return buildProviderOptions(context, 'none', maxTokens)
    if (effort != null) return buildProviderOptions(context, effort, maxTokens)
    if (config?.type === 'enabled') {
      const budgetEffort =
        nearestEffortForBudget(config.budget_tokens, context.invocationModel.reasoning?.thinkingTokenLimits) ?? 'high'
      return buildProviderOptions(context, budgetEffort, maxTokens)
    }
    return undefined
  }

  if (effort != null) {
    return buildProviderOptions(
      context ?? resolveProviderReasoningContext(provider, model, resolvedEndpoint),
      effort,
      maxTokens
    )
  }
  if (!config) return undefined
  context ??= resolveProviderReasoningContext(provider, model, resolvedEndpoint)
  if (config.type === 'disabled') return buildProviderOptions(context, 'none', maxTokens)
  if (config.type !== 'enabled') return buildProviderOptions(context, 'auto', maxTokens)

  const budgetEffort =
    nearestEffortForBudget(config.budget_tokens, context.invocationModel.reasoning?.thinkingTokenLimits) ?? 'high'
  return buildProviderOptions(context, budgetEffort, maxTokens)
}

/** Map a Gemini-native thinking configuration to the resolved model's target dialect. */
export function mapGeminiThinkingToProviderOptions(
  provider: Provider,
  model: Model,
  thinkingConfig: GeminiThinkingConfig,
  maxTokens?: number
): ProviderOptions | undefined {
  const resolvedEndpoint = resolveEffectiveEndpoint(provider, model)
  const { endpointType } = resolvedEndpoint
  if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) return passThroughGeminiThinking(thinkingConfig)

  const { includeThoughts, thinkingBudget, thinkingLevel } = thinkingConfig
  const normalizedLevel = normalizeGeminiThinkingLevel(thinkingLevel)
  let effort: GatewayReasoningEffort | undefined
  let context: ProviderReasoningContext | undefined
  if (normalizedLevel !== undefined) {
    const parsed = ReasoningEffortOptionSchema.safeParse(normalizedLevel)
    if (parsed.success) effort = parsed.data
  } else if (thinkingBudget === -1) effort = 'auto'
  else if (thinkingBudget === 0) effort = 'none'
  else if (typeof thinkingBudget === 'number' && thinkingBudget > 0) {
    context = resolveProviderReasoningContext(provider, model, resolvedEndpoint)
    effort = nearestEffortForBudget(thinkingBudget, context.invocationModel.reasoning?.thinkingTokenLimits) ?? 'high'
  } else if (includeThoughts === true) effort = 'auto'
  else if (includeThoughts === false) effort = 'none'

  if (effort === undefined) return undefined
  return buildProviderOptions(
    context ?? resolveProviderReasoningContext(provider, model, resolvedEndpoint),
    effort,
    maxTokens
  )
}

/** Map OpenAI-style reasoning_effort to the resolved model's target dialect. */
export function mapReasoningEffortToProviderOptions(
  provider: Provider,
  model: Model,
  reasoningEffort?: ReasoningEffort,
  maxTokens?: number
): ProviderOptions | undefined {
  return reasoningEffort == null
    ? undefined
    : buildProviderOptions(resolveProviderReasoningContext(provider, model), reasoningEffort, maxTokens)
}
