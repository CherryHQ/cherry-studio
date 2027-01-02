/**
 * Registry Service — merge-dependent operations that bridge registry data with SQLite.
 *
 * Responsibilities:
 * - resolveModels: resolve raw SDK model entries against registry
 * - lookupModel: runtime provider lookup followed by explicit-context model resolution
 * - resolveModel: registry resolution from caller-supplied provider context, without DB access
 * - mergePresetModel / createCustomModel / applyCapabilityOverride:
 *   pure functions exported for ModelService and the v2 migrator (which compose them
 *   with user-row overlay logic) — kept here because they belong to the registry domain
 *   (preset → override resolution, registry-derived reasoning resolution).
 *
 * Pure JSON loading, caching, and lookups live in @cherrystudio/provider-registry
 * (RegistryLoader, buildPersistedEndpointConfigs).
 */

import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import type {
  ProtoModelConfig,
  ProtoProviderConfig,
  ProtoProviderModelOverride,
  ProtoReasoningSupport,
  ProviderModelReasoningContract,
  ProviderReasoningFormat,
  ReasoningEffort as ReasoningEffortType,
  ReasoningFormatType,
  ReasoningWireDialect,
  ReasoningWireProfile,
  ServerToolConfig,
  ServiceTierRequestControl
} from '@cherrystudio/provider-registry'
import type { EndpointType, Modality, ModelCapability } from '@cherrystudio/provider-registry'
import {
  buildPersistedEndpointConfigs,
  configureOpenAIResponsesSummary,
  deriveLegacyReasoningFields,
  ENDPOINT_TYPE,
  inferAdapterFamily,
  inferReasoningControls,
  inferReasoningMembership,
  inferReasoningOwnedBy,
  MODEL_CAPABILITY,
  REASONING_EFFORT,
  REASONING_FORMAT_PROFILES,
  selectFormatWire,
  stripBedrockDottedVendorPrefix,
  stripBedrockRevision,
  stripDateSnapshot,
  stripVariantQuantDateSuffixes
} from '@cherrystudio/provider-registry'
import { bundledCatalog } from '@cherrystudio/provider-registry/data'
import { type RegistryFileName, RegistryLoader, type RegistryPaths } from '@cherrystudio/provider-registry/node'
import type { StoredEndpointConfigOverride } from '@data/db/schemas/userProvider'
import { loggerService } from '@logger'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { ProviderPreset, ProviderPresetField } from '@shared/data/api/schemas/providers'
import type {
  Currency,
  ImageGenerationSupport,
  Model,
  ReasoningSummary,
  RuntimeModelPricing,
  RuntimeReasoning,
  ServiceTierSelection
} from '@shared/data/types/model'
import { createUniqueModelId, CURRENCY, ReasoningSummarySchema } from '@shared/data/types/model'
import type { EndpointConfig, Provider, ProviderWebsites } from '@shared/data/types/provider'
import { projectModelParameterSupport } from '@shared/utils/model'

import { getDataService, registerDataService } from './dataServiceRegistry'
import { resolveRegistryPaths } from './utils/registryDataPaths'
import { describeRegistryLoadFailure } from './utils/registryLoadFailure'

const logger = loggerService.withContext('DataApi:ProviderRegistryService')
const REGISTRY_IDLE_TTL_MS = 30_000
const FALLBACK_LOG_INTERVAL_MS = 10 * 60_000

interface RegistryFallback {
  file: RegistryFileName
  path: string
  namespace: 'bundled' | 'override'
  message: string
  cause: string
}

export interface ProviderDisplayMetadata {
  description?: string
  websites?: ProviderWebsites
  /** Application editions that should offer the resolved preset. */
  availableInEditions?: Provider['availableInEditions']
  /** Registry capability: where the model list comes from (default `'api'`). */
  modelListSource?: 'api' | 'registry'
  /** Registry-owned opt-in for incomplete API model lists. */
  supplementModelsFromRegistry?: boolean
  /** Registry capability: accepted credential kinds (default `['api-key']`). */
  authMethods?: ('api-key' | 'oauth' | 'external-cli')[]
  /** Registry capability: serves requests without any credential (default false). */
  authOptional?: boolean
  /** Registry capability: provider-native tools served by this host. */
  serverTools?: ServerToolConfig[]
  /** Registry-owned currency for provider-reported cost amounts. */
  reportedCostCurrency?: Currency
  /** Registry-owned Fast request transport. */
  fastMode?: ProtoProviderConfig['fastMode']
  /** Whether usage responses carry the actual billed amount. */
  reportsActualCost?: boolean
  /** Registry default chat endpoint, used when the row stores no override. */
  defaultChatEndpoint?: EndpointType
}

export interface ListProviderRegistryModelsOptions {
  providerId?: string
  presetProviderId?: string | null
  disabled?: boolean
}

// ═══════════════════════════════════════════════════════════════════════════════
// Registry → Runtime Model merge functions
// ═══════════════════════════════════════════════════════════════════════════════

/** Endpoints that can carry reasoning. Order is the fallback priority for picking the chat endpoint. */
const CHAT_REASONING_ENDPOINT_PRIORITY: EndpointType[] = [
  ENDPOINT_TYPE.OPENAI_RESPONSES,
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
  ENDPOINT_TYPE.OLLAMA_CHAT,
  ENDPOINT_TYPE.OLLAMA_GENERATE,
  ENDPOINT_TYPE.OPENAI_TEXT_COMPLETIONS
]

const DEFAULT_FORMAT_BY_ENDPOINT: Partial<Record<EndpointType, ReasoningFormatType>> = {
  [ENDPOINT_TYPE.OPENAI_RESPONSES]: 'openai-responses',
  [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: 'openai-chat',
  [ENDPOINT_TYPE.OPENAI_TEXT_COMPLETIONS]: 'openai-chat',
  [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: 'anthropic',
  [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: 'gemini',
  [ENDPOINT_TYPE.OLLAMA_CHAT]: 'ollama',
  [ENDPOINT_TYPE.OLLAMA_GENERATE]: 'ollama'
}

export interface ResolvedReasoningProfile {
  wireDialect?: ReasoningWireDialect
  format: ReasoningFormatType
  wire: ReasoningWireProfile
  support?: ProtoReasoningSupport
}

export interface ResolvedServiceTierControl {
  default: ServiceTierSelection
  options: ServiceTierSelection[]
  wire: ServiceTierRequestControl['wire']
}

type RuntimeServiceTierControl = Omit<ResolvedServiceTierControl, 'wire'> & {
  values?: ResolvedServiceTierControl['wire']['values']
}

function projectServiceTierControl(control: ResolvedServiceTierControl): RuntimeServiceTierControl {
  return { default: control.default, options: control.options, values: control.wire.values }
}

export interface ReasoningProviderContext {
  id: Provider['id']
  presetProviderId?: Provider['presetProviderId'] | null
  defaultChatEndpoint?: Provider['defaultChatEndpoint']
  endpointConfigs?: Provider['endpointConfigs']
}

function isEmptyPricingEcho(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const pricing = value as Partial<RuntimeModelPricing>
  const isEmptyTier = (tier: RuntimeModelPricing['input'] | undefined) =>
    tier?.perMillionTokens === null && (tier.currency ?? CURRENCY.USD) === CURRENCY.USD
  return (
    isEmptyTier(pricing.input) &&
    isEmptyTier(pricing.output) &&
    !pricing.cacheRead &&
    !pricing.cacheWrite &&
    !pricing.inputTokenTiers?.length &&
    !pricing.perImage &&
    !pricing.perMinute
  )
}

function normalizePricingForComparison(pricing: RuntimeModelPricing): RuntimeModelPricing {
  const normalizeTier = (tier: RuntimeModelPricing['input']): RuntimeModelPricing['input'] => ({
    perMillionTokens: tier.perMillionTokens,
    currency: tier.currency ?? CURRENCY.USD
  })

  return {
    input: normalizeTier(pricing.input),
    output: normalizeTier(pricing.output),
    ...(pricing.cacheRead ? { cacheRead: normalizeTier(pricing.cacheRead) } : {}),
    ...(pricing.cacheWrite ? { cacheWrite: normalizeTier(pricing.cacheWrite) } : {}),
    ...(pricing.inputTokenTiers?.length
      ? {
          inputTokenTiers: pricing.inputTokenTiers.map((tier) => ({
            minInputTokens: tier.minInputTokens,
            input: normalizeTier(tier.input),
            output: normalizeTier(tier.output),
            ...(tier.cacheRead ? { cacheRead: normalizeTier(tier.cacheRead) } : {}),
            ...(tier.cacheWrite ? { cacheWrite: normalizeTier(tier.cacheWrite) } : {})
          }))
        }
      : {}),
    ...(pricing.perImage ? { perImage: pricing.perImage } : {}),
    ...(pricing.perMinute ? { perMinute: pricing.perMinute } : {})
  }
}

/**
 * Unknown token rates in the default currency are equivalent to an absent registry price
 * only when there is no additional pricing.
 */
export function matchesModelPricingBaseline(value: unknown, baseline: unknown): boolean {
  if (baseline === undefined && isEmptyPricingEcho(value)) return true
  if (value && baseline) {
    return isEqual(
      normalizePricingForComparison(value as RuntimeModelPricing),
      normalizePricingForComparison(baseline as RuntimeModelPricing)
    )
  }
  return isEqual(value, baseline)
}

/** Resolve profile data without consulting model/provider ids or regexes. */
export function resolveReasoningProfileFromRegistry(input: {
  endpointType: EndpointType | undefined
  format?: ProviderReasoningFormat
  contract?: ProviderModelReasoningContract
  wireDialect?: ReasoningWireDialect
  reasoningSummary?: boolean
}): ResolvedReasoningProfile {
  const endpointDefault = input.endpointType ? DEFAULT_FORMAT_BY_ENDPOINT[input.endpointType] : undefined
  const formatType = input.format?.type ?? endpointDefault ?? 'openai-chat'
  const formatDefault = REASONING_FORMAT_PROFILES[formatType]
  // Priority is unchanged; only the last-resort default becomes dialect-aware,
  // so per-model contracts and endpoint-wide wires still win outright.
  const baseWire = input.contract?.wire ?? input.format?.wire ?? selectFormatWire(formatDefault, input.wireDialect)
  const wire =
    formatType === 'openai-responses' && input.reasoningSummary !== undefined
      ? configureOpenAIResponsesSummary(baseWire, input.reasoningSummary)
      : baseWire

  return {
    format: formatType,
    support: input.contract?.support,
    wire,
    ...(input.wireDialect !== undefined ? { wireDialect: input.wireDialect } : {})
  }
}

/**
 * Materialize the endpoint-projected vocabulary stored on every runtime model.
 * Renderer consumers read this result directly; they do not repeat capability/profile inference.
 */
function deriveSelectableEfforts(
  reasoning: ProtoReasoningSupport,
  profile: ReasoningWireProfile
): ReasoningEffortType[] {
  if (profile.disabled) return []

  const effortControl = reasoning.controls?.find((control) => control.kind === 'effort')
  const hasDeclaredControls = reasoning.controls !== undefined
  const hasBudget = reasoning.controls?.some((control) => control.kind === 'budget') ?? false
  const hasToggle = reasoning.controls?.some((control) => control.kind === 'toggle') ?? false

  let intrinsic: ReasoningEffortType[]
  if (effortControl?.kind === 'effort') {
    intrinsic = [
      ...effortControl.values,
      ...(hasToggle && !effortControl.values.includes(REASONING_EFFORT.NONE) ? [REASONING_EFFORT.NONE] : [])
    ]
  } else if (!hasDeclaredControls && reasoning.supportedEfforts?.length) {
    intrinsic = [...reasoning.supportedEfforts]
  } else if (hasBudget) {
    intrinsic = [
      ...(hasToggle ? [REASONING_EFFORT.NONE] : []),
      REASONING_EFFORT.LOW,
      REASONING_EFFORT.MEDIUM,
      REASONING_EFFORT.HIGH
    ]
  } else if (hasToggle) {
    intrinsic = [REASONING_EFFORT.NONE, REASONING_EFFORT.AUTO]
  } else {
    intrinsic = []
  }

  return intrinsic.filter((selection) => {
    if (selection === REASONING_EFFORT.NONE) return profile.off !== undefined
    if (selection === REASONING_EFFORT.AUTO) return profile.auto !== undefined || profile.effort !== undefined
    return profile.effort !== undefined
  })
}

/**
 * Summary verbosity is offered only where the endpoint's wire actually carries it —
 * third-party Responses hosts reject the field, so the control must not appear for them.
 */
function deriveSummaryOptions(profile: ReasoningWireProfile): ReasoningSummary[] | undefined {
  if (profile.disabled) return undefined
  const modes = [profile.default, profile.auto, profile.effort]
  const carriesSummary = modes.some((mode) =>
    mode?.operations.some((operation) => operation.value.source === 'assistant-summary')
  )
  return carriesSummary ? [...ReasoningSummarySchema.options] : undefined
}

/** Apply add/remove/force capability override on top of a base list. */
export function applyCapabilityOverride(
  base: ModelCapability[],
  override: { add?: ModelCapability[]; remove?: ModelCapability[]; force?: ModelCapability[] } | null | undefined
): ModelCapability[] {
  if (!override) {
    return [...base]
  }

  if (override.force && override.force.length > 0) {
    return [...override.force]
  }

  let result = [...base]

  if (override.add?.length) {
    result = Array.from(new Set([...result, ...override.add]))
  }

  if (override.remove?.length) {
    const removeSet = new Set(override.remove)
    result = result.filter((c) => !removeSet.has(c))
  }

  return result
}

/**
 * Infer a reasoning descriptor for a model the catalog doesn't know, from the
 * registry's ID-pattern heuristics (ingest-time only, #16598). The membership
 * gate is built in: pass `declaredReasoning: true` to skip it when the
 * model's REASONING capability is already declared.
 */
export function inferCustomModelReasoning(
  modelId: string,
  profile: ReasoningWireProfile = REASONING_FORMAT_PROFILES['openai-chat'].wire,
  options?: { declaredReasoning?: boolean }
): RuntimeReasoning | undefined {
  if (!options?.declaredReasoning && !inferReasoningMembership(modelId)) return undefined
  const controls = inferReasoningControls(modelId)
  if (!controls) return undefined
  const proto: ProtoReasoningSupport = { controls, ...deriveLegacyReasoningFields(controls) }
  return projectRuntimeReasoning(proto, profile)
}

/** Tokens that must stay upper-cased when a raw id is prettified (a lowercase word would mis-title-case). */
const MODEL_NAME_ACRONYMS: Record<string, string> = {
  api: 'API',
  asr: 'ASR',
  glm: 'GLM',
  gpt: 'GPT',
  hd: 'HD',
  llm: 'LLM',
  mt: 'MT',
  ocr: 'OCR',
  tts: 'TTS',
  vl: 'VL'
}

/** Title-case a single id token: acronyms upper-case, a leading lowercase letter capitalized, existing casing preserved. */
function titleCaseIdToken(token: string): string {
  const key = token.toLowerCase()
  const acronym = Object.hasOwn(MODEL_NAME_ACRONYMS, key) ? MODEL_NAME_ACRONYMS[key] : undefined
  if (acronym) return acronym
  if (/^[a-z]/.test(token)) return token.charAt(0).toUpperCase() + token.slice(1)
  return token
}

/** The trailing tokens `id` carries beyond `stem` (`stem` is a suffix-stripped prefix of `id`), separator trimmed. */
function trailingRemainder(id: string, stem: string): string {
  return id.length > stem.length ? id.slice(stem.length).replace(/^[-:@._]+/, '') : ''
}

/** Prettify one slash-less id segment: keep a trailing dated snapshot atomic in parens, split the rest on `-`, title-case each token. */
function prettifyIdSegment(segment: string): string {
  const stem = stripDateSnapshot(segment)
  const date = trailingRemainder(segment, stem)
  const pretty = stem.split('-').filter(Boolean).map(titleCaseIdToken).join(' ')
  return date ? `${pretty} (${date})` : pretty
}

/**
 * Display name for a model resolved against a provider's live `/models` list. The raw id is the only
 * per-SKU identity, so the name must stay distinguishable between sibling ids that share one canonical
 * catalog entry (`MiniMax-M2.1` vs `MiniMax/MiniMax-M2.1`, `qwen-plus` vs `qwen-plus-2025-12-01`).
 *
 * - Exact apiModelId match → the curated/override name verbatim (authoritative — never decorated).
 * - Fuzzy (normalized) match → curated name plus a distinguishing suffix for the tokens normalization
 *   stripped: a trailing dated snapshot / `:variant` / quant tag goes in parens (via the same canonical
 *   stripper the matcher uses), and a vendor-namespace prefix — slash (`MiniMax/…`) or dotted Bedrock
 *   ARN (`MiniMax.…`, `us.anthropic.…`) — is rendered `Prefix: `. A hyphen aggregator prefix
 *   (`aihubmix-…`) is a prefix, not a stripped suffix, so it leaves no remainder and keeps the clean
 *   curated name.
 * - No catalog match → the raw id prettified.
 */
function deriveResolvedModelName(rawId: string, curatedName: string | null, canonicalApiId: string | null): string {
  if (curatedName && canonicalApiId && rawId === canonicalApiId) return curatedName

  const slashIdx = rawId.lastIndexOf('/')
  const afterSlash = slashIdx >= 0 ? rawId.slice(slashIdx + 1) : rawId
  // Normalization folds the dotted vendor prefix away, so the decoration has to restore it — otherwise
  // `MiniMax.MiniMax-M2.1` and the bare `MiniMax-M2.1` resolve to the same name despite distinct ids.
  const tail = afterSlash.slice(afterSlash.length - stripBedrockDottedVendorPrefix(afterSlash.toLowerCase()).length)

  let name: string
  if (curatedName) {
    const suffix = trailingRemainder(tail, stripBedrockRevision(stripVariantQuantDateSuffixes(tail)))
    name = suffix ? `${curatedName} (${suffix})` : curatedName
  } else {
    name = prettifyIdSegment(tail)
  }

  const namespaces = [
    ...(slashIdx >= 0 ? rawId.slice(0, slashIdx).split('/').map(titleCaseIdToken) : []),
    ...(tail.length < afterSlash.length ? [afterSlash.slice(0, afterSlash.length - tail.length - 1)] : [])
  ]
  return namespaces.length > 0 ? `${namespaces.join(': ')}: ${name}` : name
}

/** Create a minimal custom model used when a model ID has no registry match. */
export function createCustomModel(
  providerId: string,
  modelId: string,
  profile: ReasoningWireProfile = REASONING_FORMAT_PROFILES['openai-chat'].wire,
  serviceTierControl?: ResolvedServiceTierControl
): Model {
  // Ingest-time heuristics: an unmatched model still gets its reasoning
  // descriptor when the id is recognizably a reasoning SKU, so custom rows
  // are descriptor-driven like catalog rows (#16598).
  const reasoning = inferCustomModelReasoning(modelId, profile)
  return {
    id: createUniqueModelId(providerId, modelId),
    providerId,
    apiModelId: modelId,
    name: modelId,
    ownedBy: inferReasoningOwnedBy(modelId),
    capabilities: [],
    reasoning,
    ...(serviceTierControl ? { requestControls: { serviceTier: projectServiceTierControl(serviceTierControl) } } : {}),
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  }
}

/**
 * Synthesize a minimal `ProtoModelConfig` from a provider-models override when
 * no `models.json` entry exists for that model id. Lets `provider-models.json`
 * carry vendor-exclusive models (ModelScope's `Tongyi-MAI/Z-Image-Turbo`, PPIO
 * bespoke endpoints, …) entirely on its own — no entry needed in the global
 * model catalog.
 *
 * Capability resolution favors `force` (the new-row case) over `add`. The
 * synthesized preset feeds straight into `applyPresetAndOverride`, where the
 * override's modality / capability / pricing arrays already merge correctly.
 */
export function synthesizePresetFromOverride(override: ProtoProviderModelOverride): ProtoModelConfig {
  const capabilities = override.capabilities?.force ?? override.capabilities?.add ?? []
  return {
    id: override.modelId,
    name: override.name ?? override.modelId,
    description: override.description,
    family: override.family,
    ownedBy: override.ownedBy,
    capabilities,
    inputModalities: override.inputModalities,
    outputModalities: override.outputModalities,
    pricing: override.pricing as ProtoModelConfig['pricing'],
    parameterSupport: override.parameterSupport as ProtoModelConfig['parameterSupport'],
    imageGeneration: override.imageGeneration
  }
}

/**
 * Two-layer merge: preset → override. No user data involved.
 *
 * Used by registry resolution, ModelService delta comparison/read hydration,
 * and the v2 migrator.
 */
export function mergePresetModel(
  presetModel: ProtoModelConfig,
  catalogOverride: ProtoProviderModelOverride | null,
  providerId: string,
  profile: ReasoningWireProfile = REASONING_FORMAT_PROFILES['openai-chat'].wire,
  reasoningSupport?: ProtoReasoningSupport,
  serviceTierControl?: ResolvedServiceTierControl
): Model {
  const {
    capabilities,
    inputModalities,
    outputModalities,
    endpointTypes,
    name,
    description,
    contextWindow,
    maxOutputTokens,
    maxInputTokens,
    pricing,
    parameterSupport,
    replaceWith
  } = applyPresetAndOverride(presetModel, catalogOverride)

  const reasoning = resolveReasoning(reasoningSupport ?? presetModel.reasoning, profile)
  const resolvedCapabilities = reasoningSupport
    ? Array.from(new Set([...capabilities, MODEL_CAPABILITY.REASONING]))
    : capabilities

  return {
    id: createUniqueModelId(providerId, presetModel.id),
    providerId,
    apiModelId: catalogOverride?.apiModelId ?? presetModel.id,
    name,
    description,
    family: presetModel.family,
    ownedBy: catalogOverride?.ownedBy ?? presetModel.ownedBy,
    capabilities: resolvedCapabilities,
    inputModalities,
    outputModalities,
    contextWindow,
    maxOutputTokens,
    maxInputTokens,
    endpointTypes,
    supportsStreaming: true,
    reasoning,
    ...(catalogOverride?.supportsFastMode ? { supportsFastMode: true } : {}),
    ...(serviceTierControl ? { requestControls: { serviceTier: projectServiceTierControl(serviceTierControl) } } : {}),
    parameterSupport: projectModelParameterSupport(parameterSupport),
    pricing,
    isEnabled: !(catalogOverride?.disabled ?? false),
    isHidden: false,
    replaceWith: replaceWith ? createUniqueModelId(providerId, replaceWith) : undefined
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers (not exported)
// ─────────────────────────────────────────────────────────────────────────────

function mergeCatalogPricing(base: ProtoModelConfig['pricing'], override: ProtoProviderModelOverride | null) {
  const offer = override?.pricing
  if (!offer) return base
  if (!base || override.providerId === 'cherryin') return offer

  // Free offers and different currencies cannot inherit the base model's cache rates or tiers.
  const free = offer.input?.perMillionTokens === 0 && offer.output?.perMillionTokens === 0
  const currencyChanged = offer.input?.currency && base.input.currency && offer.input.currency !== base.input.currency
  return free || currencyChanged ? offer : { ...base, ...offer }
}

/** Apply preset → override to all non-reasoning fields. */
function applyPresetAndOverride(presetModel: ProtoModelConfig, catalogOverride: ProtoProviderModelOverride | null) {
  let capabilities: ModelCapability[] = [...(presetModel.capabilities ?? [])]
  let inputModalities: Modality[] | undefined = presetModel.inputModalities?.length
    ? [...presetModel.inputModalities]
    : undefined
  let outputModalities: Modality[] | undefined = presetModel.outputModalities?.length
    ? [...presetModel.outputModalities]
    : undefined
  let endpointTypes: EndpointType[] | undefined = undefined
  const name = catalogOverride?.name ?? presetModel.name ?? presetModel.id
  const description = presetModel.description
  let contextWindow = presetModel.contextWindow
  let maxOutputTokens = presetModel.maxOutputTokens
  let maxInputTokens = presetModel.maxInputTokens
  const mergedPricing = mergeCatalogPricing(presetModel.pricing, catalogOverride)
  let pricing: RuntimeModelPricing | undefined
  const parameterSupport = presetModel.parameterSupport
    ? { ...presetModel.parameterSupport, ...catalogOverride?.parameterSupport }
    : catalogOverride?.parameterSupport
  let replaceWith: string | undefined

  if (mergedPricing?.input && mergedPricing.output) {
    pricing = {
      input: {
        perMillionTokens: mergedPricing.input.perMillionTokens ?? null,
        currency: mergedPricing.input.currency
      },
      output: {
        perMillionTokens: mergedPricing.output.perMillionTokens ?? null,
        currency: mergedPricing.output.currency
      },
      cacheRead: mergedPricing.cacheRead
        ? {
            perMillionTokens: mergedPricing.cacheRead.perMillionTokens ?? null,
            currency: mergedPricing.cacheRead.currency
          }
        : undefined,
      cacheWrite: mergedPricing.cacheWrite
        ? {
            perMillionTokens: mergedPricing.cacheWrite.perMillionTokens ?? null,
            currency: mergedPricing.cacheWrite.currency
          }
        : undefined,
      inputTokenTiers: mergedPricing.inputTokenTiers?.map((tier) => ({
        minInputTokens: tier.minInputTokens,
        input: {
          perMillionTokens: tier.input.perMillionTokens ?? null,
          currency: tier.input.currency
        },
        output: {
          perMillionTokens: tier.output.perMillionTokens ?? null,
          currency: tier.output.currency
        },
        cacheRead: tier.cacheRead
          ? { perMillionTokens: tier.cacheRead.perMillionTokens ?? null, currency: tier.cacheRead.currency }
          : undefined,
        cacheWrite: tier.cacheWrite
          ? { perMillionTokens: tier.cacheWrite.perMillionTokens ?? null, currency: tier.cacheWrite.currency }
          : undefined
      })),
      perImage: mergedPricing.perImage
        ? { price: mergedPricing.perImage.price, unit: mergedPricing.perImage.unit }
        : undefined,
      perMinute: mergedPricing.perMinute ? { price: mergedPricing.perMinute.price } : undefined
    }
  }

  if (catalogOverride) {
    if (catalogOverride.capabilities) capabilities = applyCapabilityOverride(capabilities, catalogOverride.capabilities)
    if (catalogOverride.limits?.contextWindow != null) contextWindow = catalogOverride.limits.contextWindow
    if (catalogOverride.limits?.maxOutputTokens != null) maxOutputTokens = catalogOverride.limits.maxOutputTokens
    if (catalogOverride.limits?.maxInputTokens != null) maxInputTokens = catalogOverride.limits.maxInputTokens
    if (contextWindow != null && maxInputTokens != null) maxInputTokens = Math.min(maxInputTokens, contextWindow)
    if (catalogOverride.endpointTypes?.length) endpointTypes = [...catalogOverride.endpointTypes]
    if (catalogOverride.inputModalities?.length) inputModalities = [...catalogOverride.inputModalities]
    if (catalogOverride.outputModalities?.length) outputModalities = [...catalogOverride.outputModalities]
    if (catalogOverride.replaceWith) replaceWith = catalogOverride.replaceWith
  }

  return {
    capabilities,
    inputModalities,
    outputModalities,
    endpointTypes,
    name,
    description,
    contextWindow,
    maxOutputTokens,
    maxInputTokens,
    pricing,
    parameterSupport,
    replaceWith
  }
}

function mergeReasoningSupport(
  preset: ProtoReasoningSupport | undefined,
  override: ProtoReasoningSupport | undefined
): ProtoReasoningSupport | undefined {
  if (!preset && !override) return undefined
  const presetDerived = preset?.controls ? deriveLegacyReasoningFields(preset.controls) : undefined
  const overrideDerived = override?.controls ? deriveLegacyReasoningFields(override.controls) : undefined
  return {
    controls: override?.controls ?? preset?.controls,
    supportedEfforts:
      override?.supportedEfforts ??
      overrideDerived?.supportedEfforts ??
      preset?.supportedEfforts ??
      presetDerived?.supportedEfforts,
    thinkingTokenLimits:
      override?.thinkingTokenLimits ??
      overrideDerived?.thinkingTokenLimits ??
      preset?.thinkingTokenLimits ??
      presetDerived?.thinkingTokenLimits,
    defaultEffort:
      override?.defaultEffort ??
      overrideDerived?.defaultEffort ??
      preset?.defaultEffort ??
      presetDerived?.defaultEffort,
    wireDialect: override?.wireDialect ?? preset?.wireDialect
  }
}

/** Resolve intrinsic reasoning data and project it through the active endpoint profile. */
function resolveReasoning(
  reasoningSupport: ProtoReasoningSupport | undefined,
  profile: ReasoningWireProfile
): RuntimeReasoning | undefined {
  if (!reasoningSupport) return undefined
  return projectRuntimeReasoning(reasoningSupport, profile)
}

function isChatReasoningEndpointType(endpointType: EndpointType): boolean {
  return CHAT_REASONING_ENDPOINT_PRIORITY.includes(endpointType)
}

function resolveChatEndpointType(
  endpointTypes: EndpointType[] | undefined,
  defaultChatEndpoint: EndpointType | undefined
): EndpointType | undefined {
  const candidates = (endpointTypes ?? []).filter(isChatReasoningEndpointType)

  if (candidates.length === 1) {
    return candidates[0]
  }

  if (defaultChatEndpoint !== undefined && isChatReasoningEndpointType(defaultChatEndpoint)) {
    if (candidates.length === 0 || candidates.includes(defaultChatEndpoint)) {
      return defaultChatEndpoint
    }
  }

  for (const endpointType of CHAT_REASONING_ENDPOINT_PRIORITY) {
    if (candidates.includes(endpointType)) {
      return endpointType
    }
  }

  return undefined
}

/** Convert proto reasoning data to the provider-neutral runtime form. */
export function projectRuntimeReasoning(
  reasoning: ProtoReasoningSupport,
  profile: ReasoningWireProfile
): RuntimeReasoning {
  const derived = reasoning.controls ? deriveLegacyReasoningFields(reasoning.controls) : undefined
  return {
    controls: reasoning.controls,
    selectableEfforts: deriveSelectableEfforts(reasoning, profile),
    summaryOptions: deriveSummaryOptions(profile),
    thinkingTokenLimits: reasoning.thinkingTokenLimits ?? derived?.thinkingTokenLimits,
    defaultEffort: reasoning.defaultEffort ?? derived?.defaultEffort
  }
}

/** Narrow official image metadata to the selected Desktop adapter's executable options. */
function projectImageGenerationSupport(
  support: ImageGenerationSupport | null,
  endpointConfigs: Provider['endpointConfigs']
): ImageGenerationSupport | null {
  if (!support) return null
  const modes = { ...support.modes }
  for (const mode of ['generate', 'edit'] as const) {
    const endpoint = mode === 'generate' ? 'openai-image-generation' : 'openai-image-edit'
    const descriptor = modes[mode]
    if (endpointConfigs?.[endpoint]?.adapterFamily !== 'openai' || !descriptor?.supports) continue
    const supports = { ...descriptor.supports }
    if (mode === 'edit') {
      const format = supports.outputFormat
      if (format?.type === 'enum') {
        supports.outputFormat = { ...format, options: format.options.filter((option) => option !== 'gif') }
      }
      delete supports.frameCount
      delete supports.frameDurationMs
    } else if (supports.frameDurationMs?.type === 'range') {
      supports.frameDurationMs = {
        ...supports.frameDurationMs,
        max: Math.min(supports.frameDurationMs.max ?? 2000, 2000)
      }
    }
    modes[mode] = { ...descriptor, supports }
  }
  return { ...support, modes }
}

/**
 * Bridges the read-only provider registry (JSON) with SQLite user data.
 *
 * This service handles operations that require merging preset model/provider
 * data from the registry package with user-specific connection facts stored
 * in the database (for example, the active endpoint type).
 *
 * It does **not** own any database table and does **not** access the
 * database directly. User data is obtained via `ProviderService`.
 *
 * @see {@link RegistryLoader} for JSON loading, caching, and O(1) indexed lookups
 * @see {@link mergePresetModel} for the two-layer merge (preset → override)
 * @see {@link mergeModelWithUser} for the three-layer merge (preset → override → user)
 */
class ProviderRegistryService {
  private bundledLoader: RegistryLoader | null = null
  private overrideLoader: RegistryLoader | null = null
  private overridePaths: RegistryPaths | null = null
  private retryOverrideAt = 0
  private readonly registryFallbacks = new Map<string, RegistryFallback>()
  private readonly fallbackLogTimes = new Map<RegistryFileName, number>()

  private createLoader(paths: RegistryPaths, namespace: RegistryFallback['namespace']): RegistryLoader {
    return new RegistryLoader(paths, {
      idleTtlMs: REGISTRY_IDLE_TTL_MS,
      fallbacks: bundledCatalog,
      onDiskLoad: ({ path }) => this.registryFallbacks.delete(path),
      onFallback: ({ file, path, error }) => {
        const failure = { file, path, namespace, ...describeRegistryLoadFailure(error) }
        this.registryFallbacks.set(path, failure)
        const now = Date.now()
        const lastLog = this.fallbackLogTimes.get(file)
        if (lastLog === undefined || now - lastLog >= FALLBACK_LOG_INTERVAL_MS) {
          this.fallbackLogTimes.set(file, now)
          logger.warn('Using the in-bundle provider registry', failure)
        }
      }
    })
  }

  private getBundledLoader(): RegistryLoader {
    if (!this.bundledLoader) {
      const paths = resolveRegistryPaths()
      const models = application.getPath('feature.provider_registry.data', 'models.json')
      this.overridePaths = paths.models === models ? null : paths
      this.bundledLoader = this.createLoader(
        {
          models,
          providers: paths.providers,
          localModels: application.getPath('feature.provider_registry.data', 'local-models.json'),
          providerModels: application.getPath('feature.provider_registry.data', 'provider-models.json')
        },
        'bundled'
      )
    }
    return this.bundledLoader
  }

  private getModelLoader(): RegistryLoader {
    const bundled = this.getBundledLoader()
    const paths = this.overridePaths
    if (!paths || Date.now() < this.retryOverrideAt) return bundled

    const override = (this.overrideLoader ??= this.createLoader(paths, 'override'))
    // Activate the complete snapshot together.
    override.loadModels()
    override.loadProviderModels()
    if (paths.localRuntimes) override.loadLocalRuntimes()
    if (paths.localModels) override.loadLocalModels()
    if (
      this.registryFallbacks.has(paths.models) ||
      this.registryFallbacks.has(paths.providerModels) ||
      (paths.localRuntimes && this.registryFallbacks.has(paths.localRuntimes)) ||
      (paths.localModels && this.registryFallbacks.has(paths.localModels)) ||
      (this.retryOverrideAt !== 0 && resolveRegistryPaths().models !== paths.models)
    ) {
      override.invalidate()
      this.overrideLoader = null
      this.retryOverrideAt = Date.now() + REGISTRY_IDLE_TTL_MS
      return bundled
    }
    this.retryOverrideAt = 0
    return override
  }

  clearCache(): void {
    this.bundledLoader?.invalidate()
    this.overrideLoader?.invalidate()
    this.bundledLoader = null
    this.overrideLoader = null
    this.overridePaths = null
    this.retryOverrideAt = 0
    this.registryFallbacks.clear()
  }

  /** Active fallbacks, cleared when their source becomes readable again. */
  getRegistryFallbacks(): RegistryFallback[] {
    return [...this.registryFallbacks.values()].filter(
      ({ file, namespace }) => !this.overrideLoader || namespace === 'override' || file === 'providers.json'
    )
  }

  /**
   * Current version string of a registry file as the loader sees it
   * (override, packaged file, or in-bundle fallback), or `null` if unavailable.
   */
  getCatalogVersion(file: RegistryFileName): string | null {
    try {
      switch (file) {
        case 'local-runtimes.json':
          return this.getModelLoader().loadLocalRuntimes()?.version ?? null
        case 'local-models.json':
          return this.getLocalModels()?.version ?? null
        case 'models.json':
          return this.getModelLoader().getModelsVersion()
        case 'providers.json':
          return this.getBundledLoader().getProvidersVersion()
        case 'provider-models.json':
          return this.getModelLoader().getProviderModelsVersion()
      }
    } catch {
      return null
    }
  }

  getLocalRuntimes() {
    return this.getModelLoader().loadLocalRuntimes()
  }

  getLocalModels() {
    return this.getModelLoader().loadLocalModels()
  }

  private findRegistryProvider(providerId: string): ProtoProviderConfig | undefined {
    return this.getBundledLoader()
      .loadProviders()
      .find((provider) => provider.id === providerId)
  }

  /**
   * Resolve the registry preset that owns defaults for a runtime provider.
   * Canonical registry providers resolve to themselves; custom providers fall
   * back through their persisted `presetProviderId`.
   */
  private resolveProviderPreset(providerId: string, presetProviderId?: string | null): ProtoProviderConfig | null {
    // A persisted null is authoritative provenance for a fully custom
    // provider. Do not let a future registry entry with the same id silently
    // reclassify the row as a preset.
    if (presetProviderId === null) return null

    const direct = this.findRegistryProvider(providerId)
    if (direct) return direct

    return presetProviderId ? (this.findRegistryProvider(presetProviderId) ?? null) : null
  }

  /**
   * True when `providerId` is a canonical registry preset row (seeded from
   * providers.json), regardless of its `presetProviderId`. Used to keep
   * preset rows undeletable even when they declare a grouping preset
   * different from their own id (e.g. zai → zhipu).
   */
  isRegistryProvider(providerId: string): boolean {
    try {
      return this.findRegistryProvider(providerId) !== undefined
    } catch (error) {
      // Registry unavailable — fall back to the caller's primary guard
      // rather than throwing inside a delete transaction.
      logger.warn('Failed to check registry provider', { providerId, error })
      return false
    }
  }

  getProviderDisplayMetadata(providerId: string, presetProviderId?: string | null): ProviderDisplayMetadata {
    try {
      const provider = this.resolveProviderPreset(providerId, presetProviderId)

      return {
        description: provider?.description,
        websites: provider?.metadata?.website,
        availableInEditions: provider?.availableInEditions,
        modelListSource: provider?.modelListSource,
        supplementModelsFromRegistry: provider?.supplementModelsFromRegistry,
        authMethods: provider?.authMethods,
        authOptional: provider?.authOptional,
        serverTools: provider?.serverTools,
        reportedCostCurrency: provider?.reportedCostCurrency,
        fastMode: provider?.fastMode,
        reportsActualCost: provider?.reportsActualCost,
        defaultChatEndpoint: provider?.defaultChatEndpoint ?? undefined
      }
    } catch (error) {
      logger.warn('Failed to load provider display metadata', { providerId, presetProviderId, error })
      return {}
    }
  }

  /**
   * Merge persisted endpoint configs with the CURRENT registry at read time
   * (#17096). The seeder is insert-only, so a row's endpoint set freezes at
   * first seed — registry additions (new endpoint types, changed
   * adapterFamily/modelsApiUrls) would otherwise never reach existing rows.
   *
   * Ownership per field: `adapterFamily` / `modelsApiUrls` are registry-owned
   * (registry wins, row is a legacy fallback); `baseUrl` is user-owned (row
   * wins); `dialect` merges key by key, the row stating only its deviations.
   * Registry and row endpoint keys are unioned, so additions need no migration.
   *
   * Custom providers (no registry preset) keep their row configs, with
   * `adapterFamily` inferred from the endpoint type when absent — mirroring
   * the historical write-path backfill. Outputs are rebuilt field by field,
   * so legacy registry-only row fields (e.g. `reasoningFormatType`) never
   * cross into runtime state.
   */
  mergeEndpointConfigs(
    rowConfigs: Partial<Record<EndpointType, StoredEndpointConfigOverride>> | null | undefined,
    providerId: string,
    presetProviderId?: string | null
  ): Partial<Record<EndpointType, EndpointConfig>> | null {
    try {
      // Provider rows already supply their preset identity; reading them again
      // here would recurse through rowToRuntimeProvider.
      const preset = this.resolveProviderPreset(providerId, presetProviderId)
      const presetConfigs = preset
        ? (buildPersistedEndpointConfigs(preset.endpointConfigs) as Partial<
            Record<EndpointType, EndpointConfig>
          > | null)
        : null

      if (!rowConfigs && !presetConfigs) return null

      const keys = new Set([...Object.keys(presetConfigs ?? {}), ...Object.keys(rowConfigs ?? {})]) as Set<EndpointType>
      const merged: Partial<Record<EndpointType, EndpointConfig>> = {}
      for (const ep of keys) {
        const presetConfig = presetConfigs?.[ep]
        const rowConfig = rowConfigs?.[ep]
        if (!presetConfig && !rowConfig) continue
        const config: EndpointConfig = {
          adapterFamily: presetConfig?.adapterFamily ?? rowConfig?.adapterFamily ?? inferAdapterFamily(ep)
        }
        const baseUrl = rowConfig?.baseUrl ?? presetConfig?.baseUrl
        if (baseUrl !== undefined) config.baseUrl = baseUrl
        if (presetConfig?.modelsApiUrls !== undefined) config.modelsApiUrls = presetConfig.modelsApiUrls
        // Dialect merges per key: the row states only the deviations the user found.
        const dialect = { ...presetConfig?.dialect, ...rowConfig?.dialect }
        if (Object.keys(dialect).length > 0) config.dialect = dialect
        merged[ep] = config
      }
      return Object.keys(merged).length > 0 ? merged : null
    } catch (error) {
      logger.warn('Failed to merge registry endpoint configs', { providerId, presetProviderId, error })
      return rowConfigs ?? null
    }
  }

  /**
   * Return only the requested provider-level preset fields. The effective
   * registry preset is selected once; models retain the runtime provider ID.
   */
  getProviderPreset(
    providerId: string,
    fields: readonly ProviderPresetField[],
    presetProviderId?: string | null
  ): ProviderPreset {
    const presetProvider = this.resolveProviderPreset(providerId, presetProviderId)
    const result: ProviderPreset = {}

    for (const field of new Set(fields)) {
      if (field === 'endpointConfigs') {
        result.endpointConfigs = presetProvider ? buildPersistedEndpointConfigs(presetProvider.endpointConfigs) : null
      } else if (field === 'models') {
        result.models = presetProvider ? this.listProviderPresetModels(providerId, presetProvider) : []
      }
    }

    return result
  }

  /** Resolve effective provider context once so batch callers can reuse it across `resolveModel` calls. */
  getEffectiveProviderContext(providerId: string): ReasoningProviderContext {
    const registryProvider = this.findRegistryProvider(providerId)
    try {
      const provider = getDataService('ProviderService').getByProviderId(providerId)
      const presetProviderId = provider.presetProviderId ?? null
      return {
        id: provider.id,
        presetProviderId,
        endpointConfigs: provider.endpointConfigs,
        defaultChatEndpoint:
          provider.defaultChatEndpoint ??
          (presetProviderId === null ? undefined : (registryProvider?.defaultChatEndpoint ?? undefined))
      }
    } catch (error) {
      if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
        return {
          id: providerId,
          presetProviderId: registryProvider?.presetProviderId,
          defaultChatEndpoint: registryProvider?.defaultChatEndpoint ?? undefined
        }
      }
      logger.error('Failed to fetch provider for reasoning profile', error as Error)
      throw error
    }
  }

  private findProfileProvider(context: Pick<ReasoningProviderContext, 'id' | 'presetProviderId'>) {
    if (context.presetProviderId === null) return undefined
    return (
      this.findRegistryProvider(context.id) ??
      (context.presetProviderId ? this.findRegistryProvider(context.presetProviderId) : undefined)
    )
  }

  private resolveProfileForModelData(
    context: ReasoningProviderContext,
    presetModel: ProtoModelConfig | null,
    registryOverride: ProtoProviderModelOverride | null,
    fallbackModelId: string,
    modelEndpointTypes?: EndpointType[]
  ): ResolvedReasoningProfile {
    const profileProvider = this.findProfileProvider(context)
    const endpointType = resolveChatEndpointType(
      modelEndpointTypes?.length ? modelEndpointTypes : registryOverride?.endpointTypes,
      context.defaultChatEndpoint ?? profileProvider?.defaultChatEndpoint ?? undefined
    )
    const contract = endpointType ? registryOverride?.reasoningContracts?.[endpointType] : undefined
    const inferredControls =
      presetModel?.reasoning || contract?.support || !inferReasoningMembership(fallbackModelId)
        ? undefined
        : inferReasoningControls(fallbackModelId)
    const reasoning =
      mergeReasoningSupport(presetModel?.reasoning, contract?.support) ??
      (inferredControls ? { controls: inferredControls } : undefined)
    const resolved = resolveReasoningProfileFromRegistry({
      endpointType,
      format: endpointType ? profileProvider?.endpointConfigs?.[endpointType]?.reasoningFormat : undefined,
      contract,
      wireDialect: reasoning?.wireDialect,
      reasoningSummary: endpointType ? context.endpointConfigs?.[endpointType]?.dialect?.reasoningSummary : undefined
    })
    return { ...resolved, support: reasoning }
  }

  private resolveServiceTierControlForModelData(
    context: ReasoningProviderContext,
    registryOverride: ProtoProviderModelOverride | null
  ): ResolvedServiceTierControl | undefined {
    const profileProvider = this.findProfileProvider(context)
    const endpointType = resolveChatEndpointType(
      registryOverride?.endpointTypes,
      context.defaultChatEndpoint ?? profileProvider?.defaultChatEndpoint ?? undefined
    )
    const endpointControl = endpointType
      ? profileProvider?.endpointConfigs?.[endpointType]?.requestControls?.serviceTier
      : undefined
    if (!endpointControl) return undefined

    return {
      default: endpointControl.default,
      options: registryOverride?.requestControls?.serviceTier?.options ?? endpointControl.options,
      wire: endpointControl.wire
    }
  }

  /** Resolve the main-only wire profile for one already materialized request model. */
  resolveReasoningProfile(
    provider: ReasoningProviderContext,
    model: Model,
    endpointType?: EndpointType
  ): ResolvedReasoningProfile {
    const profileProvider = this.findProfileProvider(provider)
    if (profileProvider?.modelResolution?.source === 'provider')
      return resolveReasoningProfileFromRegistry({ endpointType: undefined, format: { type: 'none' } })
    const effectiveEndpoint = endpointType ?? resolveChatEndpointType(model.endpointTypes, provider.defaultChatEndpoint)
    const providerIds = Array.from(
      new Set([provider.id, profileProvider?.id, provider.presetProviderId].filter((value): value is string => !!value))
    )
    const modelIds = Array.from(
      new Set([model.apiModelId, model.presetModelId].filter((value): value is string => !!value))
    )
    const loader = this.getModelLoader()
    let contract: ProviderModelReasoningContract | undefined
    let matchedOverride: ProtoProviderModelOverride | null = null
    for (const providerId of providerIds) {
      for (const modelId of modelIds) {
        const candidate = loader.findOverride(providerId, modelId)
        contract = effectiveEndpoint ? candidate?.reasoningContracts?.[effectiveEndpoint] : undefined
        if (contract) matchedOverride = candidate
        if (contract) break
      }
      if (contract) break
    }

    const catalogReasoning = loader.findModel(model.apiModelId ?? '')?.reasoning
    const presetReasoning = loader.findModel(matchedOverride?.modelId ?? model.presetModelId ?? '')?.reasoning
    const support = mergeReasoningSupport(presetReasoning ?? model.reasoning, contract?.support)
    if (support && model.userDefaultReasoningEffort !== undefined) {
      support.defaultEffort = model.userDefaultReasoningEffort
    } else if (support && support.defaultEffort === undefined && catalogReasoning) {
      // Backfill catalog defaultEffort on runtime support only; never mutate userDefaultReasoningEffort.
      const catalogDefaultEffort =
        catalogReasoning.defaultEffort ??
        (catalogReasoning.controls ? deriveLegacyReasoningFields(catalogReasoning.controls).defaultEffort : undefined)
      if (catalogDefaultEffort !== undefined) {
        support.defaultEffort = catalogDefaultEffort
      }
    }

    // The dialect is a CATALOG fact that is deliberately not persisted on the
    // row (`projectRuntimeReasoning` drops it), so a catalog-backed CUSTOM row —
    // resolvable `apiModelId`, no `presetModelId` — must re-resolve it here.
    // Without this the row silently takes the newer wire and Claude <=4.5 /
    // Gemini 2.x emit a dialect their API rejects.
    const wireDialect = support?.wireDialect ?? catalogReasoning?.wireDialect

    const resolved = resolveReasoningProfileFromRegistry({
      endpointType: effectiveEndpoint,
      format: effectiveEndpoint ? profileProvider?.endpointConfigs?.[effectiveEndpoint]?.reasoningFormat : undefined,
      contract,
      wireDialect,
      reasoningSummary: effectiveEndpoint
        ? provider.endpointConfigs?.[effectiveEndpoint]?.dialect?.reasoningSummary
        : undefined
    })
    return { ...resolved, support }
  }

  /** Resolve the main-only native service-tier mapping for one request model. */
  resolveServiceTierControl(
    provider: ReasoningProviderContext,
    model: Model,
    endpointType?: EndpointType
  ): ResolvedServiceTierControl | undefined {
    const profileProvider = this.findProfileProvider(provider)
    const effectiveEndpoint = endpointType ?? resolveChatEndpointType(model.endpointTypes, provider.defaultChatEndpoint)
    if (!effectiveEndpoint) return undefined

    const endpointControl = profileProvider?.endpointConfigs?.[effectiveEndpoint]?.requestControls?.serviceTier
    if (!endpointControl) return undefined

    const providerIds = Array.from(
      new Set([provider.id, profileProvider?.id, provider.presetProviderId].filter((value): value is string => !!value))
    )
    const modelIds = Array.from(
      new Set([model.apiModelId, model.presetModelId].filter((value): value is string => !!value))
    )
    const loader = this.getModelLoader()
    let override: ProtoProviderModelOverride | null = null
    for (const providerId of providerIds) {
      for (const modelId of modelIds) {
        const candidate = loader.findOverride(providerId, modelId)
        if (candidate?.requestControls?.serviceTier) {
          override = candidate
          break
        }
      }
      if (override) break
    }

    return {
      default: endpointControl.default,
      options: override?.requestControls?.serviceTier?.options ?? endpointControl.options,
      wire: endpointControl.wire
    }
  }

  resolveRegistryModelProfile(
    providerId: string,
    presetModel: ProtoModelConfig,
    registryOverride: ProtoProviderModelOverride | null,
    defaultChatEndpoint?: EndpointType
  ): ResolvedReasoningProfile {
    const registryProvider = this.findRegistryProvider(providerId)
    return this.resolveProfileForModelData(
      {
        id: providerId,
        presetProviderId: registryProvider?.presetProviderId,
        defaultChatEndpoint: defaultChatEndpoint ?? registryProvider?.defaultChatEndpoint ?? undefined
      },
      presetModel,
      registryOverride,
      registryOverride?.apiModelId ?? presetModel.id
    )
  }

  findPresetModel(modelId: string) {
    return this.getModelLoader().findModel(modelId)
  }

  /** Runtime convenience lookup; transaction callers must supply context to resolveModel instead. */
  lookupModel(providerId: string, modelId: string) {
    return this.resolveModel(this.getEffectiveProviderContext(providerId), modelId)
  }

  /** Resolve registry metadata from explicit provider context without querying SQLite. */
  resolveModel(
    providerContext: ReasoningProviderContext,
    modelId: string,
    modelEndpointTypes?: EndpointType[]
  ): {
    providerModel?: Model
    presetModel: ProtoModelConfig | null
    registryOverride: ProtoProviderModelOverride | null
    reasoningProfile: ResolvedReasoningProfile
    serviceTierControl?: ResolvedServiceTierControl
  } {
    const presetProvider = this.resolveProviderPreset(providerContext.id, providerContext.presetProviderId)
    if (presetProvider?.modelResolution?.source === 'provider') {
      return {
        presetModel: null,
        registryOverride: null,
        providerModel: {
          ...presetProvider.modelResolution.defaults,
          id: createUniqueModelId(providerContext.id, modelId),
          providerId: providerContext.id,
          apiModelId: modelId,
          presetModelId: null,
          name: modelId.split('/').pop() ?? modelId,
          ownedBy: presetProvider.id,
          isEnabled: true,
          isHidden: false
        },
        reasoningProfile: resolveReasoningProfileFromRegistry({ endpointType: undefined, format: { type: 'none' } })
      }
    }
    const loader = this.getModelLoader()
    const registryOverride = presetProvider ? loader.findOverride(presetProvider.id, modelId) : null
    const presetModel =
      loader.findModel(registryOverride?.modelId ?? modelId) ??
      (registryOverride ? synthesizePresetFromOverride(registryOverride) : null)

    return {
      presetModel,
      registryOverride,
      reasoningProfile: this.resolveProfileForModelData(
        providerContext,
        presetModel,
        registryOverride,
        modelId,
        modelEndpointTypes
      ),
      serviceTierControl: this.resolveServiceTierControlForModelData(providerContext, registryOverride)
    }
  }

  /**
   * Resolve raw model IDs (e.g. from provider SDK listModels) against the registry.
   *
   * For each model ID, looks up its preset data and provider override from
   * the registry, then merges (preset → override). All data comes from
   * the registry — SDK only provides the model ID for matching.
   * Models not found in the registry are returned as minimal custom models.
   * Registry merge failures are fatal so callers do not persist or preview
   * incomplete results as a successful sync.
   * Duplicates (by modelId) are deduplicated — first occurrence wins.
   *
   * Used by: `GET /providers/:providerId/models:resolve?ids=...`
   *
   * @param providerId - The provider context
   * @param modelIds - Model IDs from SDK listModels()
   * @returns Array of fully resolved Model objects
   */
  resolveModels(providerId: string, modelIds: string[]): Model[] {
    getDataService('ProviderService').assertAvailable(providerId)
    const providerContext = this.getEffectiveProviderContext(providerId)

    const results: Model[] = []
    const seen = new Set<string>()

    for (const modelId of modelIds) {
      if (!modelId || seen.has(modelId)) continue
      seen.add(modelId)

      const { providerModel, presetModel, registryOverride, reasoningProfile, serviceTierControl } = this.resolveModel(
        providerContext,
        modelId
      )

      if (providerModel) {
        results.push(providerModel)
      } else if (presetModel) {
        const model = mergePresetModel(
          presetModel,
          registryOverride,
          providerId,
          reasoningProfile.wire,
          reasoningProfile.support,
          serviceTierControl
        )
        // The raw fetched id IS the exact model the provider serves, so it must be the `apiModelId` that
        // gets sent on the wire and the identity the unique `id` is built from — otherwise a fuzzy
        // (normalized) match would collapse distinct SKUs onto the canonical spelling (`MiniMax/MiniMax-M2.1`
        // → `MiniMax-M2.1`, `qwen-plus-2025-12-01` → `qwen-plus`), mis-routing the request and colliding
        // ids. `presetModelId` keeps the canonical link for metadata; `deriveResolvedModelName` keeps the
        // display name distinguishable between siblings that share one canonical entry.
        const canonicalApiId = model.apiModelId ?? registryOverride?.apiModelId ?? null
        results.push({
          ...model,
          id: createUniqueModelId(providerId, modelId),
          apiModelId: modelId,
          name: deriveResolvedModelName(modelId, model.name, canonicalApiId),
          presetModelId: presetModel.id
        })
      } else {
        const custom = createCustomModel(providerId, modelId, reasoningProfile.wire, serviceTierControl)
        results.push({ ...custom, name: deriveResolvedModelName(modelId, null, null) })
      }
    }

    return results
  }

  private listProviderPresetModels(
    providerId: string,
    presetProvider: ProtoProviderConfig,
    includeDisabled = false
  ): Model[] {
    const loader = this.getModelLoader()
    const overrides = loader.getOverridesForProvider(presetProvider.id)
    const providerContext: ReasoningProviderContext = {
      id: providerId,
      presetProviderId: presetProvider.id,
      defaultChatEndpoint: presetProvider.defaultChatEndpoint ?? undefined
    }
    const results: Model[] = []

    for (const override of overrides) {
      if ((override.disabled ?? false) !== includeDisabled) continue

      const presetModel = loader.findModel(override.modelId) ?? synthesizePresetFromOverride(override)
      const reasoningProfile = this.resolveProfileForModelData(
        providerContext,
        presetModel,
        override,
        override.apiModelId ?? override.modelId
      )
      const serviceTierControl = this.resolveServiceTierControlForModelData(providerContext, override)
      const model = mergePresetModel(
        presetModel,
        override,
        providerId,
        reasoningProfile.wire,
        reasoningProfile.support,
        serviceTierControl
      )
      const apiModelId = model.apiModelId ?? override.apiModelId ?? override.modelId
      results.push({
        ...model,
        id: createUniqueModelId(providerId, apiModelId),
        providerId,
        apiModelId,
        presetModelId: presetModel.id
      })
    }

    return results
  }

  listProviderRegistryModels(options: ListProviderRegistryModelsOptions = {}): Model[] {
    const includeDisabled = options.disabled ?? false

    if (options.providerId) {
      const presetProviderId =
        options.presetProviderId === undefined && !this.findRegistryProvider(options.providerId)
          ? this.getEffectiveProviderContext(options.providerId).presetProviderId
          : options.presetProviderId
      const presetProvider = this.resolveProviderPreset(options.providerId, presetProviderId)
      return presetProvider ? this.listProviderPresetModels(options.providerId, presetProvider, includeDisabled) : []
    }

    const loader = this.getModelLoader()
    const overrides = loader.loadProviderModels()
    const providerContextByProvider = new Map<string, ReasoningProviderContext>()
    const results: Model[] = []

    for (const override of overrides) {
      if ((override.disabled ?? false) !== includeDisabled) continue

      // Synthesize a preset when models.json has no entry — vendor-exclusive
      // models (modelscope's Tongyi-MAI/*, ppio bespoke endpoints, …) live
      // entirely inside provider-models.json with their imageGeneration
      // block declared inline. Reduces models.json clutter from
      // single-provider entries.
      const presetModel = loader.findModel(override.modelId) ?? synthesizePresetFromOverride(override)

      let providerContext = providerContextByProvider.get(override.providerId)
      if (!providerContext) {
        const registryProvider = this.findRegistryProvider(override.providerId)
        providerContext = {
          id: override.providerId,
          presetProviderId: registryProvider?.presetProviderId,
          defaultChatEndpoint: registryProvider?.defaultChatEndpoint ?? undefined
        }
        providerContextByProvider.set(override.providerId, providerContext)
      }

      const reasoningProfile = this.resolveProfileForModelData(
        providerContext,
        presetModel,
        override,
        override.apiModelId ?? override.modelId
      )
      const serviceTierControl = this.resolveServiceTierControlForModelData(providerContext, override)
      const model = mergePresetModel(
        presetModel,
        override,
        override.providerId,
        reasoningProfile.wire,
        reasoningProfile.support,
        serviceTierControl
      )

      const apiModelId = model.apiModelId ?? override.apiModelId ?? override.modelId
      results.push({
        ...model,
        id: createUniqueModelId(override.providerId, apiModelId),
        apiModelId,
        presetModelId: presetModel.id
      })
    }

    return results
  }

  /**
   * Read the painting-page metadata block the registry exposes for a
   * (provider, model) pair. Drives the generic painting form: providers
   * opting into `useRegistryForm` derive their field set from this block
   * instead of a hand-rolled `fields.ts`.
   *
   * Resolution order:
   *  1. Per-(provider, model) `imageGeneration` override from the
   *     provider-model registry (vendor-exclusive UI).
   *  2. Model-level `imageGeneration` from `models.json` (per-model UI).
   *  3. `null` — renderer falls back to the provider's `fields.byTab`.
   *
   * Used by: GET /providers/:providerId/models/:modelId/image-generation-support
   * (greedy `:modelId` capture for HuggingFace-style ids containing `/`).
   */
  getImageGenerationSupport(providerId: string, modelId: string): ImageGenerationSupport | null {
    getDataService('ProviderService').assertAvailable(providerId)
    const context = this.getEffectiveProviderContext(providerId)
    const { providerModel, presetModel, registryOverride } = this.resolveModel(context, modelId)
    const preset = this.resolveProviderPreset(context.id, context.presetProviderId)
    const support = providerModel
      ? providerModel.imageGeneration
      : (registryOverride?.imageGeneration ??
        // A fully custom provider (no preset) has no provider override of its own; its
        // models.json entry carries the parameter form but not the vendor transport.
        (preset ? undefined : this.findRegistryImageGeneration(modelId, context)) ??
        presetModel?.imageGeneration)
    return projectImageGenerationSupport(
      support ?? null,
      context.endpointConfigs ??
        (preset ? buildPersistedEndpointConfigs(preset.endpointConfigs) : undefined) ??
        undefined
    )
  }

  /**
   * Borrow the `imageGeneration` block (vendor transport included) from a registry provider
   * override that declares this model on the DashScope-family image transport (`/api/v1/services/aigc/*`
   * — the family the `qwencloud` preset serves). Used only for custom providers, which have no
   * registry preset to resolve an override from — without it their image models never receive a
   * `modelDescriptor` and the job transport fails.
   *
   * Other vendors' overrides are ignored: they often carry a generation-only block (AiHubMix's
   * `/v1/models/ideogram/V3/predictions`, …) that would replace the model's own creator block.
   * When several DashScope-family overrides declare the model (dashscope, qwencloud and token plan
   * differ in their sync/async endpoint), the one whose registry host matches the host the image
   * origin is derived from — `getBaseUrl(provider, openai-chat-completions)` — wins; catalog order
   * alone is not a vendor hint. A DashScope-family subdomain of a registry host counts as that
   * host, and a Token Plan host (e.g. `token-plan.maas.qianwenaiapi.com`) prefers the Token Plan
   * provider's descriptor over DashScope's asynchronous one. Without a match (a generic
   * OpenAI-compatible gateway, say) nothing is borrowed — the transport would be built against the
   * wrong origin.
   */
  private findRegistryImageGeneration(
    modelId: string,
    context: ReasoningProviderContext
  ): ImageGenerationSupport | null {
    const loader = this.getModelLoader()
    const host = imageOriginHost(context)
    if (host === undefined) return null
    // A Token Plan host (token-plan.* or *.token-plan.*) serves the Token Plan descriptor — e.g. the
    // synchronous multimodal-generation transport for wan2.7-image — even when the hostname is a
    // subdomain of DashScope's own host (token-plan.maas.qianwenaiapi.com).
    const tokenPlanHost = host.split('.').includes('token-plan')
    let hostMatched: ImageGenerationSupport | undefined
    for (const provider of loader.loadProviders()) {
      const imageGeneration = loader.findOverride(provider.id, modelId)?.imageGeneration
      const modes = imageGeneration?.modes
      if (!modes) continue
      const dashscopeFamily = Object.values(modes).some((mode) =>
        mode?.vendorTransport?.endpoint?.startsWith(DASHSCOPE_IMAGE_TRANSPORT_PREFIX)
      )
      if (!dashscopeFamily) continue
      if (tokenPlanHost && provider.id.includes('token-plan')) return imageGeneration
      const providerHosts = Object.values(provider.endpointConfigs ?? {})
        .map((endpoint) => endpointHost(endpoint?.baseUrl))
        .filter((h): h is string => h !== undefined)
      if (!providerHosts.some((providerHost) => hostMatchesRegistryHost(host, providerHost))) continue
      if (!tokenPlanHost) return imageGeneration
      hostMatched ??= imageGeneration
    }
    return hostMatched ?? null
  }
}

const DASHSCOPE_IMAGE_TRANSPORT_PREFIX = '/api/v1/services/aigc/'
/** Same fallback order as `getBaseUrl` in `@main/ai/utils/provider`. */
const CHAT_ENDPOINT_FALLBACK_ORDER: readonly EndpointType[] = [
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.OPENAI_RESPONSES,
  ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
  ENDPOINT_TYPE.OLLAMA_CHAT
]

/** The host `getBaseUrl(provider, openai-chat-completions)` would pick — where the image origin is derived from. */
function imageOriginHost(context: ReasoningProviderContext): string | undefined {
  const configs = context.endpointConfigs
  if (!configs) return undefined
  const chatCompletions = configs[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.baseUrl
  if (chatCompletions) return endpointHost(chatCompletions)
  const preferred = context.defaultChatEndpoint
  if (preferred && configs[preferred]?.baseUrl) return endpointHost(configs[preferred].baseUrl)
  for (const candidate of CHAT_ENDPOINT_FALLBACK_ORDER) {
    const url = configs[candidate]?.baseUrl
    if (url) return endpointHost(url)
  }
  for (const config of Object.values(configs)) {
    if (config?.baseUrl) return endpointHost(config.baseUrl)
  }
  return undefined
}

function hostMatchesRegistryHost(host: string, registryHost: string): boolean {
  return host === registryHost || host.endsWith(`.${registryHost}`)
}

function endpointHost(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return undefined
  }
}

export const providerRegistryService = new ProviderRegistryService()

registerDataService('ProviderRegistryService', providerRegistryService)
