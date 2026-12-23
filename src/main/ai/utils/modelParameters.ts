/**
 * Sampling settings + Model/Provider capabilities → final `temperature` / `topP`
 * / `maxOutputTokens`. The settings come from an assistant, or from a feature
 * that keeps its own (translate).
 */

import type { ProviderOptions } from '@ai-sdk/provider-utils'

import { loggerService } from '@logger'
import type { SamplingSettings } from '@main/ai/types'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { AiSdkParam } from '@shared/types/aiSdk'
import {
  getRawModelId,
  isClaudeFixedSamplingModel,
  isClaudeReasoningModel,
  isGemini3Model,
  isGemini4Model,
  isMaxTemperatureOneModel,
  isQwenModel,
  isSupportTemperatureModel,
  isSupportTopPModel,
  isTemperatureTopPMutuallyExclusiveModel
} from '@shared/utils/model'
import { matchesPreset } from '@shared/utils/provider'

import type { ResolvedReasoningInvocation } from './reasoningSerializers'

const logger = loggerService.withContext('modelParameters')

/** The two sampling fields these gates read; `maxTokens` has no gate of its own. */
export type GatedSampling = Pick<SamplingSettings, 'temperature' | 'enableTemperature' | 'topP' | 'enableTopP'>

/** Registry support plus the existing family policies for omitting explicit sampling. */
function modelAcceptsSamplingParam(model: Model, key: 'temperature' | 'topP'): boolean {
  if (isGemini3Model(model) || isClaudeFixedSamplingModel(model)) return false
  return key === 'temperature' ? isSupportTemperatureModel(model) : isSupportTopPModel(model)
}

type SamplingParams = {
  standardParams: Record<string, unknown>
  providerOptions: ProviderOptions
  bodyParams: Record<string, unknown>
}

/** Sanitize model parameters after all request overrides have been merged. */
export function stripUnsupportedModelParams(
  params: SamplingParams,
  model: Model,
  provider?: Pick<Provider, 'id' | 'presetProviderId'>
): SamplingParams {
  const acceptsTemperature = modelAcceptsSamplingParam(model, 'temperature')
  const acceptsTopP = modelAcceptsSamplingParam(model, 'topP')
  const gemini4 = isGemini4Model(model)
  // Copied providers keep preset identity in presetProviderId rather than model.providerId.
  const providerIdentity = provider ?? { id: model.providerId }
  const normalizeTemperature = matchesPreset(providerIdentity, 'dashscope') && isQwenModel(model)
  // Older model records can lack the BigModel limit or carry a wider range.
  const clampGlm51Temperature = matchesPreset(providerIdentity, 'zhipu') && getRawModelId(model) === 'glm-5.1'
  const support = model.parameterSupport
  const temperatureRange = support?.temperature?.range ?? support?.temperature
  const topPRange = support?.topP?.range ?? support?.topP
  const acceptsFrequencyPenalty = !gemini4 && !isGemini3Model(model) && support?.frequencyPenalty !== false
  const acceptsPresencePenalty = !gemini4 && !isGemini3Model(model) && support?.presencePenalty !== false
  const hasSamplingRange =
    temperatureRange?.min !== undefined ||
    temperatureRange?.max !== undefined ||
    topPRange?.min !== undefined ||
    topPRange?.max !== undefined
  if (
    acceptsTemperature &&
    acceptsTopP &&
    acceptsFrequencyPenalty &&
    acceptsPresencePenalty &&
    !hasSamplingRange &&
    !normalizeTemperature &&
    !clampGlm51Temperature
  )
    return params

  function strip<T>(values: Record<string, T>): Record<string, T | number> {
    const cleaned: Record<string, T | number> = { ...values }
    if (!acceptsTemperature) delete cleaned.temperature
    if (!acceptsTopP) {
      delete cleaned.topP
      delete cleaned.top_p
    }
    if (!acceptsFrequencyPenalty) {
      delete cleaned.frequencyPenalty
      delete cleaned.frequency_penalty
    }
    if (!acceptsPresencePenalty) {
      delete cleaned.presencePenalty
      delete cleaned.presence_penalty
    }
    for (const key of ['temperature', 'topP', 'top_p'] as const) {
      const range = key === 'temperature' ? temperatureRange : topPRange
      const value = cleaned[key]
      if (typeof value !== 'number' || !Number.isFinite(value)) continue
      const clamped = Math.min(range?.max ?? Infinity, Math.max(range?.min ?? -Infinity, value))
      cleaned[key] = key === 'temperature' && clampGlm51Temperature ? Math.min(1, Math.max(0, clamped)) : clamped
    }
    if (gemini4 || isClaudeFixedSamplingModel(model)) {
      delete cleaned.topK
      delete cleaned.top_k
    }
    if (gemini4) {
      delete cleaned.cachedContent
      delete cleaned.cached_content
    }
    if (
      normalizeTemperature &&
      typeof cleaned.temperature === 'number' &&
      Number.isFinite(cleaned.temperature) &&
      cleaned.temperature >= 2
    ) {
      cleaned.temperature = 1.9
    }
    return cleaned
  }

  return {
    standardParams: strip(params.standardParams),
    providerOptions: Object.fromEntries(
      Object.entries(params.providerOptions).map(([namespace, options]) => [namespace, strip(options)])
    ),
    bodyParams: strip(params.bodyParams)
  }
}

/** `undefined` falls back to the provider default. */
export function getTemperature(
  settings: GatedSampling,
  model: Model,
  reasoning: Pick<ResolvedReasoningInvocation, 'kind'>
): number | undefined {
  if (isGemini3Model(model)) {
    logger.info(`Gemini 3.x model ${model.id} uses default sampling settings, disabling temperature`)
    return undefined
  }

  if (!settings.enableTemperature) return undefined

  if (isClaudeFixedSamplingModel(model)) {
    logger.info(`Model ${model.id} rejects sampling parameters, disabling temperature`)
    return undefined
  }

  if (isClaudeReasoningModel(model) && reasoning.kind !== 'omit' && reasoning.kind !== 'off') {
    logger.info(`Model ${model.id} does not support reasoning with temperature, disabling temperature`)
    return undefined
  }

  if (!isSupportTemperatureModel(model)) {
    logger.info(`Model ${model.id} does not support temperature, disabling temperature`)
    return undefined
  }

  let temperature = settings.temperature

  if (isMaxTemperatureOneModel(model) && temperature > 1) {
    logger.info(`Model ${model.id} has max temperature of 1, clamping temperature from ${temperature} to 1`)
    temperature = 1
  }

  if (isTemperatureTopPMutuallyExclusiveModel(model) && settings.enableTopP) {
    logger.info(`Model ${model.id} only accepts one of temperature and topP, both enabled; keeping temperature`)
  }

  return temperature
}

/** Temperature wins when both are enabled on mutually-exclusive models. */
export function getTopP(
  settings: GatedSampling,
  model: Model,
  reasoning: Pick<ResolvedReasoningInvocation, 'kind'>
): number | undefined {
  if (isGemini3Model(model)) {
    logger.info(`Gemini 3.x model ${model.id} uses default sampling settings, disabling topP`)
    return undefined
  }

  if (!settings.enableTopP) return undefined

  if (isClaudeFixedSamplingModel(model)) {
    logger.info(`Model ${model.id} rejects sampling parameters, disabling topP`)
    return undefined
  }

  if (!isSupportTopPModel(model)) {
    logger.info(`Model ${model.id} does not support topP, disabling topP.`)
    return undefined
  }

  if (isTemperatureTopPMutuallyExclusiveModel(model) && settings.enableTemperature) {
    logger.info(`Model ${model.id} only accepts one of temperature and topP, disabling topP.`)
    return undefined
  }

  let topP = settings.topP

  if (isClaudeReasoningModel(model) && reasoning.kind !== 'omit' && reasoning.kind !== 'off') {
    const clampedTopP = Math.max(0.95, Math.min(topP, 1))
    if (clampedTopP !== topP) {
      logger.info(`Claude Model ${model.id} has reasoning enabled, clamping topP from ${topP} to ${clampedTopP}`)
    }
    topP = clampedTopP
  }

  return topP
}

export function filterStandardParams(
  standardParams: Partial<Record<AiSdkParam, any>>,
  model: Model
): Partial<Record<AiSdkParam, any>> {
  if ((isGemini3Model(model) || isGemini4Model(model)) && 'topK' in standardParams) {
    const { topK, ...rest } = standardParams
    logger.info(`Gemini model ${model.id} uses default sampling settings, dropping topK=${topK} from custom params`)
    return rest
  }

  if (isClaudeFixedSamplingModel(model) && 'topK' in standardParams) {
    const { topK, ...rest } = standardParams
    logger.info(`Model ${model.id} rejects sampling parameters, dropping topK=${topK} from custom params`)
    return rest
  }

  return standardParams
}

/** With a cap, materialize the SDK's implicit 1024 for enabled thinking or clamp a valid explicit budget to cap - 1.
 * Drop the block if cap - 1 cannot hold 1024; leave invalid explicit budgets untouched. */
export function normalizeAnthropicThinkingOptions(
  providerOptions: ProviderOptions,
  providerOptionsKey: string,
  providerOptionsName: string,
  cap: number | undefined
): { providerOptions: ProviderOptions; budgetTokens: number | undefined } {
  let normalized = providerOptions
  if (cap !== undefined) {
    normalized = Object.fromEntries(
      Object.entries(providerOptions).map(([namespace, options]) => {
        const thinking = options.thinking
        if (!thinking || typeof thinking !== 'object' || Array.isArray(thinking) || thinking.type !== 'enabled') {
          return [namespace, options]
        }
        const budget = thinking.budgetTokens
        // Invalid explicit budgets retain the SDK/provider's existing validation path.
        if (budget !== undefined && (typeof budget !== 'number' || !Number.isInteger(budget) || budget < 1024)) {
          return [namespace, options]
        }
        const updated = { ...options }
        if (cap - 1 < 1024) delete updated.thinking
        else updated.thinking = { ...thinking, budgetTokens: Math.min(budget ?? 1024, cap - 1) }
        return [namespace, updated]
      })
    )
  }
  const effective = { ...normalized[providerOptionsKey], ...normalized[providerOptionsName] }
  const thinking = effective.thinking
  const budgetTokens =
    thinking && typeof thinking === 'object' && !Array.isArray(thinking) && thinking.type === 'enabled'
      ? typeof thinking.budgetTokens === 'number'
        ? thinking.budgetTokens
        : thinking.budgetTokens === undefined
          ? 1024
          : undefined
      : undefined
  return { providerOptions: normalized, budgetTokens }
}

/**
 * Convert a total-token cap into the answer allowance for Anthropic-endpoint
 * paths without a serialized-body clamp, with a floor of 1.
 * Without a numeric budget, keep the cap unchanged.
 */
export function adjustMaxOutputTokensForReasoning(
  maxOutputTokens: number | undefined,
  endpointType: EndpointType | undefined,
  reasoning: Pick<ResolvedReasoningInvocation, 'budgetTokens'>
): number | undefined {
  if (maxOutputTokens === undefined || endpointType !== ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
    return maxOutputTokens
  }

  const budget = reasoning.budgetTokens
  return budget ? Math.max(1, maxOutputTokens - budget) : maxOutputTokens
}
