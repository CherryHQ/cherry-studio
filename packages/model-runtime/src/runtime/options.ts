import type { AnthropicProviderOptions } from '@ai-sdk/anthropic'
import type { GoogleGenerativeAIProviderOptions } from '@ai-sdk/google'
import type { OpenAIResponsesProviderOptions } from '@ai-sdk/openai'
import type { ProviderOptions } from '@ai-sdk/provider-utils'
import type { JSONValue } from 'ai'

import { noopLogger, type RuntimeLogger } from '../host'
import { buildGeminiGenerateImageParams } from '../providers/image/imageOptions'
import {
  type AiSdkParam,
  isAiSdkParam,
  type ProviderCapabilities,
  type ResolvedServiceTierControl
} from '../types/aiSdk'
import { ENDPOINT_TYPE, type EndpointType, type RuntimeModel, type ServiceTierSelection } from '../types/model'
import { isClaude45ReasoningModel, isClaude4SeriesModel, isReasoningModel } from '../types/modelPredicates'
import type { RuntimeProvider } from '../types/provider'
import { SystemProviderIds } from '../types/systemProviderId'
import { resolveAnthropicBetaHeaders } from '../wire/anthropicHeaders'
import { encodeReasoningInvocation, type ResolvedReasoningInvocation } from './reasoningSerializers'
import { getWebSearchParams } from './websearch'

function isPlainRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function deepMergeObjects(target: Record<string, any>, source: Record<string, any>): Record<string, any> {
  const result = { ...target }
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    const current = result[key]
    if (isPlainRecord(current) && isPlainRecord(value)) {
      result[key] = deepMergeObjects(current, value)
    } else {
      result[key] = value
    }
  }
  return result
}

export function resolveServiceTierWireValue(
  control: ResolvedServiceTierControl,
  selection: ServiceTierSelection | undefined
): string {
  const effective = selection && control.options.includes(selection) ? selection : control.default
  const value = control.wire.values[effective]
  if (!value) throw new Error(`Missing wire value for service tier '${effective}'`)
  return value
}

export function applyServiceTierToProviderOptions<T extends ProviderOptions>(
  providerOptions: T,
  providerOptionsKey: string,
  control: ResolvedServiceTierControl,
  selection: ServiceTierSelection | undefined
): T {
  if (control.wire.delivery.type === 'request-body') {
    const namespace = providerOptions[providerOptionsKey]
    if (!namespace || !Object.hasOwn(namespace, control.wire.delivery.key)) return providerOptions
    const cleanedNamespace = { ...namespace }
    delete cleanedNamespace[control.wire.delivery.key]
    return { ...providerOptions, [providerOptionsKey]: cleanedNamespace }
  }
  return {
    ...providerOptions,
    [providerOptionsKey]: {
      ...providerOptions[providerOptionsKey],
      [control.wire.delivery.key]: resolveServiceTierWireValue(control, selection)
    }
  }
}

function shouldNormalizeOpenAICompatibleReasoning(providerId: string, endpointType: EndpointType | undefined): boolean {
  return (
    providerId === 'openai-compatible' ||
    providerId === 'github-copilot-openai-compatible' ||
    providerId === 'google-vertex-maas' ||
    (endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
      (providerId === 'aihubmix' || providerId === SystemProviderIds.dmxapi))
  )
}

export function extractAiSdkStandardParams(customParams: Record<string, any>): {
  standardParams: Partial<Record<AiSdkParam, any>>
  providerParams: Record<string, any>
} {
  const standardParams: Partial<Record<AiSdkParam, any>> = {}
  const providerParams: Record<string, any> = {}

  for (const [key, value] of Object.entries(customParams)) {
    if (isAiSdkParam(key)) {
      standardParams[key] = value
    } else {
      providerParams[key] = value
    }
  }
  return { standardParams, providerParams }
}

type OptionsModel = Pick<
  RuntimeModel,
  | 'id'
  | 'apiModelId'
  | 'providerId'
  | 'capabilities'
  | 'reasoning'
  | 'contextWindow'
  | 'endpointTypes'
  | 'inputModalities'
  | 'outputModalities'
>
type OptionsProvider = Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'serverTools'>

export function buildCapabilityProviderOptions(
  model: OptionsModel,
  actualProvider: OptionsProvider,
  capabilities: Pick<ProviderCapabilities, 'enableReasoning' | 'enableWebSearch' | 'enableGenerateImage'>,
  context: {
    aiSdkProviderId: string
    runtimeProviderId: string
    providerOptionsKey: string
    endpointType: EndpointType | undefined
    reasoning: ResolvedReasoningInvocation
  },
  logger: RuntimeLogger = noopLogger
): Record<string, Record<string, JSONValue>> {
  const rawProviderId = context.runtimeProviderId
  const providerOptionsKey = context.providerOptionsKey
  const resolvedReasoningOptions = capabilities.enableReasoning
    ? encodeReasoningOptions(providerOptionsKey, context.reasoning)
    : {
        providerId: rawProviderId === 'openai-compatible' ? actualProvider.id : providerOptionsKey,
        options: {}
      }
  const reasoningOptions = shouldNormalizeOpenAICompatibleReasoning(rawProviderId, context.endpointType)
    ? { ...resolvedReasoningOptions, options: normalizeOpenAICompatibleParams(resolvedReasoningOptions.options) }
    : resolvedReasoningOptions

  let providerSpecificOptions: Record<string, any> = {}

  switch (rawProviderId) {
    case 'openai':
    case 'openai-chat':
    case 'azure':
    case 'azure-responses':
    case 'huggingface':
      providerSpecificOptions = buildOpenAIProviderOptions(model, capabilities, reasoningOptions.options)
      break
    case 'open-responses':
      providerSpecificOptions = buildOpenResponsesProviderOptions(reasoningOptions.options)
      break
    case 'anthropic':
    case 'azure-anthropic':
      providerSpecificOptions = buildAnthropicProviderOptions(reasoningOptions.options)
      break
    case 'google-vertex-anthropic':
      providerSpecificOptions = buildAnthropicProviderOptions(reasoningOptions.options, providerOptionsKey)
      break
    case 'google':
      providerSpecificOptions = buildGeminiProviderOptions(capabilities, reasoningOptions.options)
      break
    case 'google-vertex':
      providerSpecificOptions = buildGeminiProviderOptions(capabilities, reasoningOptions.options, providerOptionsKey)
      break
    case 'xai':
    case 'xai-responses':
      providerSpecificOptions = buildXAIProviderOptions(reasoningOptions.options)
      break
    case 'bedrock':
      providerSpecificOptions = buildBedrockProviderOptions(model, reasoningOptions.options)
      break
    case SystemProviderIds.ollama:
      providerSpecificOptions = buildOllamaProviderOptions(model, reasoningOptions.options)
      break
    case 'cherryin':
    case 'cherryin-chat':
    case 'newapi':
    case 'aihubmix':
    case SystemProviderIds.dmxapi:
    case SystemProviderIds.gateway:
      providerSpecificOptions = buildAIGatewayOptions(
        model,
        capabilities,
        actualProvider,
        context.endpointType,
        reasoningOptions
      )
      break
    case 'deepseek':
    case 'openrouter':
    case 'openai-compatible':
    case 'google-vertex-maas':
    default:
      providerSpecificOptions = buildGenericProviderOptions(
        reasoningOptions.providerId,
        model,
        actualProvider,
        capabilities,
        reasoningOptions.options
      )
      break
  }

  logger.debug('buildCapabilityProviderOptions', {
    rawProviderId,
    capabilities,
    providerSpecificOptions
  })
  return providerSpecificOptions
}

function encodeReasoningOptions(
  providerOptionsKey: string,
  invocation: ResolvedReasoningInvocation
): { providerId: string; options: Record<string, unknown> } {
  return { providerId: providerOptionsKey, options: encodeReasoningInvocation(invocation) }
}

export function buildResolvedReasoningProviderOptions(context: {
  aiSdkProviderId: string
  providerOptionsKey: string
  endpointType: EndpointType | undefined
  reasoning: ResolvedReasoningInvocation
}): Record<string, Record<string, unknown>> {
  const encoded = encodeReasoningOptions(context.providerOptionsKey, context.reasoning)
  const options = shouldNormalizeOpenAICompatibleReasoning(context.aiSdkProviderId, context.endpointType)
    ? normalizeOpenAICompatibleParams(encoded.options)
    : encoded.options
  if (Object.keys(options).length === 0) return {}

  return {
    [encoded.providerId]: {
      ...options,
      ...(context.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES &&
        encoded.providerId === 'openai' && { forceReasoning: true })
    }
  }
}

export function isCustomProviderNamespace(
  key: string,
  providerOptions: Record<string, unknown>,
  rawProviderId: string
): boolean {
  return Object.hasOwn(providerOptions, key) || key === rawProviderId
}

export function mergeCustomProviderParameters(
  providerOptions: Record<string, Record<string, JSONValue>>,
  providerParams: Record<string, any>,
  rawProviderId: string,
  adapterFamily: string = rawProviderId
): Record<string, Record<string, JSONValue>> {
  const actualAiSdkProviderIds = Object.keys(providerOptions)
  const primaryAiSdkProviderId = actualAiSdkProviderIds[0]
  const normalizedProviderParams =
    adapterFamily === 'openai-compatible' || adapterFamily === 'github-copilot-openai-compatible'
      ? normalizeOpenAICompatibleParams(providerParams)
      : providerParams

  let result = providerOptions
  for (const key of Object.keys(normalizedProviderParams)) {
    const isProviderNamespace = isCustomProviderNamespace(key, providerOptions, rawProviderId)
    const value =
      (adapterFamily === 'openai-compatible' || adapterFamily === 'github-copilot-openai-compatible') &&
      isProviderNamespace &&
      normalizedProviderParams[key] !== null &&
      typeof normalizedProviderParams[key] === 'object' &&
      !Array.isArray(normalizedProviderParams[key])
        ? normalizeOpenAICompatibleParams(normalizedProviderParams[key])
        : normalizedProviderParams[key]
    if (actualAiSdkProviderIds.includes(key)) {
      result = {
        ...result,
        [key]: {
          ...result[key],
          ...value
        }
      }
    } else if (key === rawProviderId && !actualAiSdkProviderIds.includes(rawProviderId)) {
      if (key === SystemProviderIds.gateway) {
        result = {
          ...result,
          [key]: {
            ...result[key],
            ...value
          }
        }
      } else {
        result = {
          ...result,
          [primaryAiSdkProviderId]: {
            ...result[primaryAiSdkProviderId],
            ...value
          }
        }
      }
    } else {
      result = {
        ...result,
        [primaryAiSdkProviderId]: {
          ...result[primaryAiSdkProviderId],
          [key]: value
        }
      }
    }
  }
  return result
}

function normalizeOpenAICompatibleParams(params: Record<string, any>): Record<string, any> {
  if (!('reasoning_effort' in params)) return params

  const normalized = { ...params }
  if (!('reasoningEffort' in normalized)) normalized.reasoningEffort = normalized.reasoning_effort
  delete normalized.reasoning_effort
  return normalized
}

function buildOpenAIProviderOptions(
  model: OptionsModel,
  capabilities: Pick<ProviderCapabilities, 'enableReasoning' | 'enableWebSearch' | 'enableGenerateImage'>,
  reasoningOptions: Record<string, unknown>
): Record<string, OpenAIResponsesProviderOptions> {
  const { enableReasoning } = capabilities
  let providerOptions: OpenAIResponsesProviderOptions = {}
  if (enableReasoning) {
    providerOptions = {
      ...providerOptions,
      ...reasoningOptions,
      ...(isReasoningModel(model) && { forceReasoning: true })
    }
  }

  return { openai: { ...providerOptions, store: false } }
}

function buildOpenResponsesProviderOptions(
  reasoningOptions: Record<string, unknown>
): Record<string, Record<string, unknown>> {
  return { openai: { ...reasoningOptions } }
}

function buildAnthropicProviderOptions(
  reasoningOptions: Record<string, unknown>,
  providerOptionsKey = 'anthropic'
): Record<string, AnthropicProviderOptions> {
  const providerOptions = { ...reasoningOptions } as AnthropicProviderOptions
  return { [providerOptionsKey]: { ...providerOptions } }
}

function buildGeminiProviderOptions(
  capabilities: Pick<ProviderCapabilities, 'enableReasoning' | 'enableWebSearch' | 'enableGenerateImage'>,
  reasoningOptions: Record<string, unknown>,
  providerOptionsKey = 'google'
): Record<string, GoogleGenerativeAIProviderOptions> {
  const { enableGenerateImage } = capabilities
  let providerOptions: GoogleGenerativeAIProviderOptions = {
    safetySettings: [
      { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_CIVIC_INTEGRITY', threshold: 'BLOCK_NONE' }
    ]
  }
  providerOptions = { ...providerOptions, ...reasoningOptions }
  if (enableGenerateImage) {
    providerOptions = { ...providerOptions, ...buildGeminiGenerateImageParams() }
  }
  return { [providerOptionsKey]: { ...providerOptions } }
}

function buildXAIProviderOptions(reasoningOptions: Record<string, unknown>): Record<string, Record<string, unknown>> {
  return { xai: { ...reasoningOptions } }
}

function buildBedrockProviderOptions(
  model: Pick<RuntimeModel, 'id' | 'apiModelId'>,
  reasoningOptions: Record<string, unknown>
): Record<string, Record<string, unknown>> {
  const providerOptions: Record<string, unknown> = { ...reasoningOptions }
  const betaHeaders = resolveAnthropicBetaHeaders({
    isClaude45Reasoning: isClaude45ReasoningModel(model),
    isClaude4Series: isClaude4SeriesModel(model)
  })
  if (betaHeaders.length > 0) {
    providerOptions.anthropicBeta = betaHeaders
  }
  return { bedrock: providerOptions }
}

function buildOllamaProviderOptions(
  model: Pick<RuntimeModel, 'contextWindow'>,
  reasoningOptions: Record<string, unknown>
): Record<string, Record<string, unknown>> {
  return {
    ollama: {
      ...reasoningOptions,
      ...(model.contextWindow ? { options: { num_ctx: model.contextWindow } } : {})
    }
  }
}

function buildGenericProviderOptions(
  providerId: string,
  model: OptionsModel,
  provider: OptionsProvider,
  capabilities: Pick<ProviderCapabilities, 'enableReasoning' | 'enableWebSearch' | 'enableGenerateImage'>,
  reasoningOptions: Record<string, unknown>
): Record<string, any> {
  const { enableWebSearch } = capabilities
  let providerOptions: Record<string, any> = { ...reasoningOptions }

  if (enableWebSearch) {
    providerOptions = deepMergeObjects(providerOptions, getWebSearchParams(model, provider))
  }

  return { [providerId]: providerOptions }
}

function buildAIGatewayOptions(
  model: OptionsModel,
  capabilities: Pick<ProviderCapabilities, 'enableReasoning' | 'enableWebSearch' | 'enableGenerateImage'>,
  provider: OptionsProvider,
  endpointType: EndpointType | undefined,
  reasoning: { providerId: string; options: Record<string, unknown> }
): Record<string, any> {
  switch (endpointType) {
    case ENDPOINT_TYPE.ANTHROPIC_MESSAGES:
      return buildAnthropicProviderOptions(reasoning.options)
    case ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT:
      return buildGeminiProviderOptions(capabilities, reasoning.options)
    case ENDPOINT_TYPE.OPENAI_RESPONSES:
      return buildOpenAIProviderOptions(model, capabilities, reasoning.options)
    case ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS:
    case ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION:
      return buildGenericProviderOptions(reasoning.providerId, model, provider, capabilities, reasoning.options)
  }
  return { [reasoning.providerId]: reasoning.options }
}
