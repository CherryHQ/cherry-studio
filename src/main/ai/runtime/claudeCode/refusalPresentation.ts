import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { resolveEffectiveEndpoint } from '@main/ai/provider/endpoint'
import { t } from '@main/i18n'
import { parseClaudeCodeSyntheticRefusal, stripAnthropicAupAttribution } from '@shared/ai/providerError'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { formatApiHost, withoutTrailingApiVersion } from '@shared/utils/api'
import { isAnthropicModel } from '@shared/utils/model'
import { isExternalCliProvider } from '@shared/utils/provider'

import { isAnthropicOfficialHost } from './contextWindowSuffix'

export interface ClaudeRefusalSlotAttribution {
  readonly isFirstPartyAnthropic: boolean
  readonly providerId?: string
  readonly providerName?: string
  readonly modelId?: string
  readonly modelName?: string
}

export interface ClaudeRefusalAttribution {
  readonly primary: ClaudeRefusalSlotAttribution
  readonly slots?: Readonly<Record<string, ClaudeRefusalSlotAttribution>>
}

export interface ClaudeRefusalFormatInput {
  readonly text: string
  readonly attribution?: ClaudeRefusalAttribution
  readonly originalModel?: string
  readonly confirmedRefusal?: boolean
}

export interface ClaudeRefusalFormatResult {
  readonly text: string
  readonly isRefusal: boolean
  readonly rewritten: boolean
}

function strip1mContextSuffix(modelId: string): string {
  return modelId
    .trim()
    .replace(/\[1m\]$/i, '')
    .trim()
}

function normalizeRefusalModelKey(modelId: string): string {
  return strip1mContextSuffix(modelId).toLowerCase()
}

export function buildClaudeRefusalAttribution(
  primary: ClaudeRefusalSlotAttribution,
  slotEntries: ReadonlyArray<readonly [string | undefined, ClaudeRefusalSlotAttribution]> = []
): ClaudeRefusalAttribution {
  const slots: Record<string, ClaudeRefusalSlotAttribution> = {}
  for (const [alias, attribution] of slotEntries) {
    if (!alias) continue
    const key = normalizeRefusalModelKey(alias)
    if (key) slots[key] = attribution
  }
  return Object.keys(slots).length > 0 ? { primary, slots } : { primary }
}

/** Resolves a gateway `providerId:apiModelId` pair without assuming SQLite is initialized. */
function lookupGatewaySlotAttribution(providerId: string, rawApiModelId: string): ClaudeRefusalSlotAttribution {
  const modelId = strip1mContextSuffix(rawApiModelId)
  try {
    const provider = providerService.getByProviderId(providerId)
    let model: ReturnType<typeof modelService.getByKey> | undefined
    try {
      model = modelService.getByKey(providerId, modelId)
    } catch {
      model = undefined
    }
    const anthropicUrl =
      provider.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl ||
      (model ? resolveEffectiveEndpoint(provider, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES).baseUrl : undefined)
    const normalizedBaseUrl = anthropicUrl ? withoutTrailingApiVersion(formatApiHost(anthropicUrl, false)) : undefined
    const isFirstPartyAnthropic =
      isExternalCliProvider(provider) ||
      (Boolean(normalizedBaseUrl) &&
        isAnthropicOfficialHost(normalizedBaseUrl) &&
        Boolean(model && isAnthropicModel(model)))
    return {
      isFirstPartyAnthropic,
      providerId: provider.id,
      ...(provider.name ? { providerName: provider.name } : {}),
      modelId: model?.id ?? modelId,
      ...(model?.name ? { modelName: model.name } : {})
    }
  } catch {
    return {
      isFirstPartyAnthropic: false,
      providerId,
      ...(modelId ? { modelId } : {})
    }
  }
}

export function buildLocalClaudeRefusalAttribution(input: {
  modelBinding?: { model: string }
  baseUrl?: string
  model?: string
}): ClaudeRefusalAttribution {
  const boundModel = input.modelBinding?.model
  if (boundModel) {
    const cleaned = strip1mContextSuffix(boundModel)
    const colon = cleaned.indexOf(':')
    const primary =
      colon > 0
        ? lookupGatewaySlotAttribution(cleaned.slice(0, colon), cleaned.slice(colon + 1))
        : { isFirstPartyAnthropic: false, ...(cleaned ? { modelId: cleaned } : {}) }
    return buildClaudeRefusalAttribution(primary, [[boundModel, primary]])
  }
  const cleanedModel = input.model ? strip1mContextSuffix(input.model) : undefined
  return {
    primary: {
      isFirstPartyAnthropic: isAnthropicOfficialHost(input.baseUrl),
      ...(cleanedModel ? { modelId: cleanedModel } : {})
    }
  }
}

/** Reads `original_model` (SDK 0.3.355+) or `originalModel` (CLI 0.3.311 JSONL) from refusal notices. */
export function readRefusalOriginalModel(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const record = message as { type?: unknown; subtype?: unknown; original_model?: unknown; originalModel?: unknown }
  if (record.type !== 'system' || record.subtype !== 'model_refusal_no_fallback') return undefined
  const value = typeof record.original_model === 'string' ? record.original_model : record.originalModel
  if (typeof value !== 'string') return undefined
  const cleaned = strip1mContextSuffix(value)
  return cleaned || undefined
}

function formatRawTarget(rawModel: string | undefined): string | undefined {
  if (!rawModel) return undefined
  const cleaned = strip1mContextSuffix(rawModel)
  if (!cleaned) return undefined
  const colon = cleaned.indexOf(':')
  if (colon > 0) {
    const provider = cleaned.slice(0, colon).trim()
    const model = cleaned.slice(colon + 1).trim()
    if (provider && model) return `${provider} / ${model}`
  }
  return cleaned
}

function formatRefusalTarget(
  slot: ClaudeRefusalSlotAttribution | undefined,
  rawModel: string | undefined
): string | undefined {
  if (slot) {
    const provider = slot.providerName?.trim() || slot.providerId?.trim()
    const model = slot.modelName?.trim() || slot.modelId?.trim()
    if (provider && model) return `${provider} / ${model}`
    if (model) return model
    if (provider) return provider
  }
  return formatRawTarget(rawModel)
}

function matchesSlot(slot: ClaudeRefusalSlotAttribution, rawModel: string): boolean {
  const key = normalizeRefusalModelKey(rawModel)
  const candidates = [
    slot.modelId,
    slot.modelName,
    slot.providerId && slot.modelId ? `${slot.providerId}:${slot.modelId}` : undefined
  ]
  return candidates.some((candidate) => candidate && normalizeRefusalModelKey(candidate) === key)
}

function resolveRefusalSlot(
  attribution: ClaudeRefusalAttribution | undefined,
  rawModel: string | undefined
): ClaudeRefusalSlotAttribution | undefined {
  if (rawModel) {
    const key = normalizeRefusalModelKey(rawModel)
    const matched = attribution?.slots?.[key]
    if (matched) return matched
    if (attribution?.primary && matchesSlot(attribution.primary, rawModel)) {
      return attribution.primary
    }
    const colon = rawModel.indexOf(':')
    if (colon > 0) {
      return lookupGatewaySlotAttribution(rawModel.slice(0, colon), rawModel.slice(colon + 1))
    }
  }
  return attribution?.primary
}

export function formatClaudeRefusalMessage(input: ClaudeRefusalFormatInput): ClaudeRefusalFormatResult {
  const parsed = parseClaudeCodeSyntheticRefusal(input.text)
  const isRefusal = Boolean(input.confirmedRefusal || parsed)
  if (!isRefusal) {
    return { text: input.text, isRefusal: false, rewritten: false }
  }

  const rawModel = input.originalModel ? strip1mContextSuffix(input.originalModel) : parsed?.rawModel
  const slot = resolveRefusalSlot(input.attribution, rawModel)
  // Preserve direct first-party Anthropic text verbatim and avoid guessing when attribution is absent on non-gateway ids.
  const isFirstParty = slot ? slot.isFirstPartyAnthropic : !rawModel?.includes(':')
  if (isFirstParty) {
    return { text: input.text, isRefusal: true, rewritten: false }
  }

  const target = formatRefusalTarget(slot, rawModel)
  const body = target
    ? t('agent.session.claude.refusal_with_target', { target })
    : t('agent.session.claude.refusal_generic')
  const withId = parsed?.messageId ? `${body}\n\nMessage ID: ${parsed.messageId}` : body
  return {
    text: stripAnthropicAupAttribution(withId),
    isRefusal: true,
    rewritten: true
  }
}
