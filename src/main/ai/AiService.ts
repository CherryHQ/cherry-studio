import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { NoSuchModelError } from '@ai-sdk/provider'
import type { CreateMessageRequestParamsBase, CreateMessageResult } from '@modelcontextprotocol/client'
import {
  APICallError,
  type EmbeddingModelUsage,
  type FinishReason,
  isToolUIPart,
  JSONParseError,
  type JSONValue,
  type LanguageModelUsage,
  type ModelMessage,
  NoImageGeneratedError,
  RetryError,
  TypeValidationError
} from 'ai'
import { isPlainObject } from 'es-toolkit'
import type { Metadata } from 'sharp'

import { application } from '@application'
import {
  type AiPlugin,
  embedMany as aiCoreEmbedMany,
  generateImage as aiCoreGenerateImage,
  rerank as aiCoreRerank,
  type RuntimeProviderCallEvent,
  type RuntimeProviderCallHandler
} from '@cherrystudio/ai-core'
import type { TokenUsageSource } from '@cherrystudio/analytics-client'
import { endpointImpliedCapability, type ParamValues } from '@cherrystudio/provider-registry'
import {
  type AiUsageCaptureContext,
  aiUsageRecordService,
  type MessageRef,
  type RecordAiInvocationInput,
  type SourceSnapshot
} from '@data/services/AiUsageRecordService'
import { assistantDataService } from '@data/services/AssistantService'
import { jobService } from '@data/services/JobService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { loggerService } from '@logger'
import { ImageResponseContractError } from '@main/ai/imageResponseContractError'
import type { JobHandle } from '@main/core/job/types'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { messageService } from '@main/data/services/MessageService'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { topicService } from '@main/data/services/TopicService'
import { t } from '@main/i18n'
import { installBuiltinSkills } from '@main/utils/builtinSkills'
import {
  downloadImageAsBase64,
  downloadPublicImageAsBase64,
  GENERATED_IMAGE_NOT_FOUND_RETRY_DELAYS_MS
} from '@main/utils/downloadAsBase64'
import { isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { READ_FILE_TOOL_NAME } from '@shared/ai/builtinTools'
import type { CompactionSink } from '@shared/ai/compaction'
import {
  isNanoBanana3ModelId,
  isNanoBanana3Upscale8kTier,
  meetsNanoBanana3Upscale8kInputSize
} from '@shared/ai/nanoBanana3Upscale'
import { createPaintingGenerateError } from '@shared/ai/paintingGenerateError'
import {
  isSeedream5xTargetModel,
  sanitizeSeedreamImageParams,
  validateSeedreamImageParams
} from '@shared/ai/seedreamImageContract'
import {
  aiStreamAdmissionReasons,
  type AiToolApprovalRespondRequest,
  type AiToolApprovalRespondResponse
} from '@shared/ai/transport'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { JobSnapshot } from '@shared/data/api/schemas/jobs'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { type Assistant } from '@shared/data/types/assistant'
import type { CleanupPolicy, FileEntry } from '@shared/data/types/file'
import type { ImageGenerationMode, ListedModels } from '@shared/data/types/model'
import {
  ENDPOINT_TYPE,
  type EndpointType,
  type Model,
  type UniqueModelId,
  parseUniqueModelId
} from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { Base64String, CreateInternalEntryIpcParams, UrlString } from '@shared/types/file'
import { getEffectiveMcpMode } from '@shared/utils/mcp'
import {
  getRawModelId,
  isEmbeddingModel,
  isFunctionCallingModel,
  isGenerateImageModel,
  isNonChatModel,
  isRerankModel
} from '@shared/utils/model'
import { isExternalCliProvider, isOllamaProvider } from '@shared/utils/provider'
import { CHERRYIN_GEMINI_MODALITY_VERSION, getDefaultProviderBilling } from '@shared/utils/providerBillingDefaults'

import { createAnalyticsHook } from './hooks/analyticsHook'
import { createAiUsagePlugin } from './hooks/billingHook'
import { resolveAttachmentBudget } from './messages/attachmentBudget'
import { prepareChatMessages } from './messages/attachmentRouting'
import { resolveMediaCapabilities, resolveToolResultMediaCapabilities } from './messages/messageCapabilities'
import {
  compactOutboundMedia,
  declaredUpstreamBodyLimit,
  outboundMediaBudgetFor,
  pruneOutboundMedia,
  upstreamBodyLimit
} from './messages/outboundMediaBudget'
import { applyHttpTrace } from './observability'
import { resolveProviderAiSdkConfig } from './provider/config'
import { hasImageTransport, resolveImageTransport } from './provider/custom/imageTransportRegistry'
import { deleteImageInputEntries, imageGenerationJobHandler } from './provider/custom/tasks/imageGenerationJobHandler'
import type { ImageGenerationJobOutput, ImageGenerationJobPayload } from './provider/custom/tasks/jobTypes'
import { buildVendorProviderOptions } from './provider/custom/wire/buildImageRequest'
import { DEFAULT_DIFFUSION_REGISTRATION, WIRE_REGISTRY } from './provider/custom/wire/wireProfile'
import { resolveEffectiveEndpoint, resolveModalityEndpoint, resolveWireModelId } from './provider/endpoint'
import { listModels as listModelsFromProvider, probeOllamaModel } from './provider/listModels'
import { resolveSdkConfig } from './provider/sdkConfig'
import { needsPlainToolReasoning, ToolContinuationRouteError } from './replay/routePolicy'
import {
  measureTurnMessages,
  modelRouterRegistry,
  type ModelTurnRoute,
  routeRetryOptions,
  routeRetryPolicy,
  withAnsweredModelMetadata
} from './routing'
import type {
  AgentLoopHooks,
  NativeFileSupport,
  PromptProgressSink,
  RecoverableModelTransportFailure,
  RequestFeature,
  RequiredNativeFileSupport
} from './runtime/aiSdk'
import {
  Agent,
  buildAgentParams,
  buildApiKeyFallbackModels,
  buildFallbackModels,
  createRetryableWrap,
  type FallbackResolver,
  readImageMaxRetries,
  readRetryPolicy,
  recoverableModelTransportFailure,
  resolveModelRetryPolicy,
  type RetryPolicy
} from './runtime/aiSdk'
import { skillService } from './skills/SkillService'
import type { AiStreamSource } from './streamManager'
import { AiStreamAdmissionError, type MessageRuntimeTimingSink } from './streamManager'
import { resolveModelTokenDialect } from './tokens/dialect'
import { registerBuiltinTools } from './tools/adapters/aiSdk/builtin/registerBuiltinTools'
import type { RequestContext } from './tools/adapters/aiSdk/context'
import { resolveServersForAssistant } from './tools/adapters/aiSdk/mcp/resolveAssistantMcpTools'
import type {
  AiChatRequest,
  AiRequest,
  AiStreamRequest,
  AiTransportOptions,
  AppProviderSettingsMap,
  InProcessUsageContext,
  ListModelsRequest
} from './types'
import {
  computeCherryInGeminiModalityCost,
  computeCherryInOpenAIImageCost,
  readNativeGeminiTokenUsage,
  readOpenAIImageTokenUsage
} from './utils/cherryinModalityPricing'
import { installProviderUserAgentInterceptor } from './utils/customFetch'
import {
  createImageCustomParamsFetch,
  extractImageCustomParameters,
  isEffectiveGifOutput,
  mergeImageCustomCanonicalParams,
  mergeImageCustomProviderOptions,
  mergePassthroughImageCustomParams,
  selectImageCustomBodyParams,
  stripDisallowedGifBodyParams,
  stripDisallowedGifCanonicalParams,
  stripDisallowedGifProviderOptions,
  stripSeedreamBlockedBodyParams,
  stripSeedreamBlockedProviderOptions
} from './utils/imageCustomParameters'
import { type SplitImageParams, splitParamValues } from './utils/imageOptions'
import { withMaskedGoogleInlineLimit } from './utils/maskedGoogleInlineLimit'
import { normalizeImageEditInputs } from './utils/normalizeImageEditInputs'
import { routeToEndpoint } from './utils/provider'
import { createAiUsageCaptureContext, resolveUsageFreeQuota } from './utils/usageCapture'

const logger = loggerService.withContext('AiService')

/**
 * Max concurrent `doEmbed` batches for `embedMany`. AI SDK defaults to
 * `Infinity`, which fires every batch of a long document at once and is the
 * primary embedding rate-limit trigger. Bounded fan-out trades a little
 * throughput for far fewer 429s.
 */
const EMBEDDING_MAX_PARALLEL_CALLS = 5

const NO_NATIVE_FILE_REQUIREMENTS: NativeFileSupport = { image: false, pdf: false, audio: false, video: false }

/** 64x64 white PNG — edit-mode health-check input so the probe needs no user image. */
const PROBE_INPUT_IMAGE_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAXklEQVR4nO3PMQ0AMAzAsPInvYLYYVWKESTzjhsd8KsBrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BbQHKU9LC7/CP1AAAAABJRU5ErkJggg=='
const PROBE_INPUT_IMAGE_BASE64 = PROBE_INPUT_IMAGE_DATA_URL.slice('data:image/png;base64,'.length)

/** Edit-only probes pick the first mode the model declares, in painting-tab preference order. */
const EDIT_ONLY_PROBE_FALLBACK_MODES: readonly ImageGenerationMode[] = ['edit', 'remix', 'upscale', 'merge']
const OPENAI_EDIT_ADAPTER_IDS = new Set(['openai', 'openai-chat', 'azure', 'azure-responses'])
type MutableNativeFileSupport = { -readonly [K in keyof RequiredNativeFileSupport]: RequiredNativeFileSupport[K] }

function audioDataUrlBytes(mediaType: string, data: unknown): number {
  if (typeof data === 'string' && /^data:/i.test(data)) return data.length
  if (typeof data !== 'string' && !(data instanceof Uint8Array) && !(data instanceof ArrayBuffer)) return 0
  const encodedBytes = typeof data === 'string' ? data.length : 4 * Math.ceil(data.byteLength / 3)
  return `data:${mediaType};base64,`.length + encodedBytes
}

/** Native attachment shapes preserved for the primary and therefore replayed unchanged to a fallback. */
export function resolveRequiredNativeFileSupport(
  messages: ReadonlyArray<unknown> | undefined,
  primarySupport: NativeFileSupport
): RequiredNativeFileSupport {
  if (!messages) return NO_NATIVE_FILE_REQUIREMENTS
  const required: MutableNativeFileSupport = { ...NO_NATIVE_FILE_REQUIREMENTS }
  for (const message of messages) {
    const m = message as { role?: string; parts?: unknown[]; content?: unknown }
    const parts = Array.isArray(m.parts) ? m.parts : Array.isArray(m.content) ? m.content : []
    for (const part of parts) {
      const p = part as { type?: string; mediaType?: string; url?: string; data?: unknown }
      if (p.type === 'image' && primarySupport.image) required.image = true
      if (p.type !== 'file' || typeof p.mediaType !== 'string') continue
      if (p.mediaType.startsWith('image/') && primarySupport.image) required.image = true
      else if (p.mediaType.startsWith('video/') && primarySupport.video) required.video = true
      else if (p.mediaType.startsWith('audio/') && primarySupport.audio) {
        required.audio = true
        required.audioInputs ??= []
        required.audioInputs.push({
          mediaType: p.mediaType,
          encodedBytes: audioDataUrlBytes(p.mediaType, p.data ?? p.url),
          role: m.role === 'assistant' ? 'assistant' : 'user'
        })
      } else if (p.mediaType === 'application/pdf' && primarySupport.pdf) required.pdf = true
    }
  }
  return required
}

// ── Model listing ──────────────────────────────────────────────────

function normalizeModelId(apiModelId: string | undefined): string {
  return apiModelId?.trim().toLowerCase() ?? ''
}

/** Match the registry's last segment only when the API omits the publisher prefix. */
function bareModelKey(apiModelId: string | undefined): string {
  const id = normalizeModelId(apiModelId)
  return id.slice(id.lastIndexOf('/') + 1)
}

function sourceSnapshotForAssistant(assistant: Assistant | undefined): SourceSnapshot | undefined {
  return assistant
    ? {
        type: 'assistant',
        id: assistant.id,
        name: assistant.name,
        icon: assistant.emoji
      }
    : undefined
}

interface PromptProgressSlot {
  sink: PromptProgressSink
  attach: (agent: Agent) => void
  detach: () => void
}

// Keep at module scope so V8 does not retain streamSdkText's lexical context via a cached fetch sink.
function createPromptProgressSlot(): PromptProgressSlot {
  let target: WeakRef<Agent> | undefined
  return {
    sink: (data) => target?.deref()?.write({ type: 'data-prompt-progress', id: 'prompt-progress', data }),
    attach: (agent) => {
      target = new WeakRef(agent)
    },
    detach: () => {
      target = undefined
    }
  }
}

function createPromptProgressCleanupHook(detach: () => void): Partial<AgentLoopHooks> {
  return {
    onFinish: detach,
    onAbort: detach,
    onError: () => {
      detach()
      return 'abort'
    }
  }
}

function withStreamCleanup<T>(stream: ReadableStream<T>, onCleanup: () => void): ReadableStream<T> {
  const reader = stream.getReader()
  return new ReadableStream<T>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            onCleanup()
            controller.close()
          } else {
            controller.enqueue(value)
          }
        } catch (error) {
          onCleanup()
          controller.error(error)
        }
      },
      async cancel(reason) {
        onCleanup()
        await reader.cancel(reason)
      }
    },
    { highWaterMark: 0 }
  )
}

function createCallerRetryWrap(
  request: Pick<
    AiChatRequest,
    'requestOptions' | 'repairRejectedRequest' | 'replayProviderState' | 'allowCallerFallbacks'
  >,
  onRetryEvent?: Parameters<typeof createRetryableWrap>[0]['onRetryEvent'],
  handlesTransportRetry?: boolean,
  callerFallbacks?: {
    apiKeyFallbacks: FallbackResolver[]
    buildFallbacks: (retryPolicy: RetryPolicy) => FallbackResolver[]
    onFallbackActivated?: Parameters<typeof createRetryableWrap>[0]['onFallbackActivated']
    onPrimaryActivated?: Parameters<typeof createRetryableWrap>[0]['onPrimaryActivated']
  }
): ReturnType<typeof createRetryableWrap> {
  const maxRetries = request.requestOptions?.maxRetries
  const { repairRejectedRequest, allowCallerFallbacks } = request
  if (!(maxRetries !== undefined && maxRetries > 0) && !repairRejectedRequest && !allowCallerFallbacks) return undefined
  const apiKeyFallbacks = allowCallerFallbacks ? (callerFallbacks?.apiKeyFallbacks ?? []) : []
  const policy = resolveModelRetryPolicy(readRetryPolicy(), {
    owner: 'caller',
    maxRetries,
    repairRejectedRequest,
    handlesTransportRetry,
    allowFallbacks: allowCallerFallbacks,
    hasApiKeyFallbacks: apiKeyFallbacks.length > 0
  })
  const fallbacks = allowCallerFallbacks ? (callerFallbacks?.buildFallbacks(policy.retryPolicy) ?? []) : []
  return createRetryableWrap({
    ...policy,
    apiKeyFallbacks,
    fallbacks,
    onRetryEvent,
    onFallbackActivated: callerFallbacks?.onFallbackActivated,
    onPrimaryActivated: callerFallbacks?.onPrimaryActivated,
    labelClaudeCodeRuntimeContext: Boolean(request.replayProviderState)
  })
}

function createCaptureContext(input: {
  provider: Provider
  model: Model
  sdkModelId: string
  credentialReceipt: Parameters<typeof createAiUsageCaptureContext>[0]['credentialReceipt']
  source?: SourceSnapshot | null
  messageRef?: MessageRef | null
}): () => AiUsageCaptureContext {
  return () => {
    const modelId = parseUniqueModelId(input.model.id).modelId
    let pricingSnapshot: AiUsageCaptureContext['pricingSnapshot'] = null
    try {
      const provider = providerService.getByProviderId(input.provider.id)
      const model = modelService.getByKey(input.provider.id, modelId)
      const defaultBilling = getDefaultProviderBilling(
        input.provider,
        model,
        resolveEffectiveEndpoint(input.provider, input.model).baseUrl
      )
      pricingSnapshot = createAiUsageCaptureContext({
        providerId: provider.id,
        modelId,
        pricing: model.pricing,
        billing: provider.settings.billing ?? defaultBilling,
        defaultBilling,
        isFreeQuota: resolveUsageFreeQuota({
          providerId: provider.id,
          modelId,
          hasCustomPricing: model.hasCustomPricing
        })
      }).pricingSnapshot
    } catch (error) {
      logger.warn('Could not capture invocation pricing', { error })
    }
    return createAiUsageCaptureContext({
      providerId: input.provider.id,
      providerName: input.provider.name,
      modelId: input.sdkModelId,
      modelName: input.model.name,
      pricingSnapshot,
      trustProviderReportedCost: input.provider.reportsActualCost,
      reportedCostCurrency: input.provider.reportedCostCurrency,
      credentialReceipt: input.credentialReceipt,
      source: input.source,
      messageRef: input.messageRef
    })
  }
}

function imageUsageToRecord(
  event: Extract<RuntimeProviderCallEvent, { modality: 'image' }>,
  context: AiUsageCaptureContext,
  hasInputImages: boolean
): Pick<RecordAiInvocationInput, 'usage' | 'localEstimate'> {
  const billing = context.pricingSnapshot?.billing
  if (billing?.ruleVersion === CHERRYIN_GEMINI_MODALITY_VERSION) {
    const metadata: unknown = event.providerMetadata?.google
    const usage = isPlainObject(metadata) ? readNativeGeminiTokenUsage(metadata.usageMetadata) : undefined
    if (usage) {
      return {
        usage: {
          inputTokens: usage.input,
          outputTokens: usage.output,
          totalTokens: usage.output === undefined ? undefined : usage.input + usage.output,
          reasoningTokens: usage.reasoning,
          cacheReadTokens: usage.cached,
          noCacheTokens: usage.input - usage.cached
        },
        localEstimate: computeCherryInGeminiModalityCost(context.modelId, usage.raw, billing.multiplier ?? 1) ?? null
      }
    }
  } else {
    const metadata: unknown = event.providerMetadata?.openaiCompatible
    const usage = isPlainObject(metadata) ? readOpenAIImageTokenUsage(metadata.usage) : undefined
    if (usage) {
      return {
        usage: {
          inputTokens: usage.input,
          outputTokens: usage.output,
          totalTokens: usage.total,
          cacheReadTokens: usage.cached,
          noCacheTokens: usage.input - usage.cached
        },
        localEstimate: computeCherryInOpenAIImageCost(usage, hasInputImages, context.pricingSnapshot)
      }
    }
  }
  return { usage: event.usage }
}

function createProviderCallHandler(context: AiUsageCaptureContext, hasInputImages = false): RuntimeProviderCallHandler {
  return (event: RuntimeProviderCallEvent) => {
    aiUsageRecordService.recordInvocation({
      requestId: event.requestId,
      context,
      modality: event.modality,
      ...(event.modality === 'embedding' && event.usage
        ? { usage: { inputTokens: event.usage.tokens, totalTokens: event.usage.tokens } }
        : {}),
      ...(event.modality === 'image'
        ? {
            imageCount: event.imageCount,
            ...imageUsageToRecord(event, context, hasInputImages)
          }
        : {}),
      metrics: event.metrics,
      completedAt: event.completedAt
    })
  }
}

/**
 * Append registry models the API neither lists nor explicitly excludes.
 * Namespaced API IDs match only by full ID. Bare IDs (e.g. PPIO's flat
 * model names) also match the last segment of a registry ID.
 */
export function mergeProviderModelsWithRegistry(
  remote: Partial<Model>[],
  registry: Model[],
  excludedModelIds: readonly string[] = []
): Partial<Model>[] {
  const seenFull = new Set<string>()
  const seenBare = new Set<string>()
  for (const id of [...remote.map((m) => m.apiModelId), ...excludedModelIds]) {
    const full = normalizeModelId(id)
    if (!full) continue
    seenFull.add(full)
    if (!full.includes('/')) seenBare.add(full)
  }
  const missing = registry.filter((m) => {
    const full = normalizeModelId(m.apiModelId)
    if (!full) return true
    if (seenFull.has(full)) return false
    const bare = bareModelKey(full)
    return !bare || !seenBare.has(bare)
  })
  return missing.length > 0 ? [...remote, ...missing] : remote
}

// ── Request types ──────────────────────────────────────────────────

/** In-process variant of `AiTransportOptions` — adds `signal`, which is not IPC-serialisable. */
export interface AiRequestOptions extends AiTransportOptions {
  /** In-process only. Renderer payloads use `AiTransportOptions` (no signal). */
  signal?: AbortSignal
  /** Trusted caller owns retry scheduling for reported transport failures. */
  onModelTransportFailure?: (failure: RecoverableModelTransportFailure) => void
}

/** Widens `requestOptions` to accept the in-process shape on `AiService.*` method signatures. */
export type AsInProcess<T extends AiRequest> = Omit<T, 'requestOptions'> & {
  requestOptions?: AiRequestOptions
  /** Trusted in-process classification for remote token analytics. */
  tokenUsageSource?: TokenUsageSource
  resolvedModel?: { readonly provider: Provider; readonly model: Model; readonly replayRouteId?: string }
}

/** Chat requests additionally carry the turn's correlation and the stream manager's sinks. */
export type AsInProcessChat<T extends AiChatRequest> = AsInProcess<T> & {
  usageContext?: InProcessUsageContext
  verifiedAgentSessionId?: string
  runtimeTimingSink?: MessageRuntimeTimingSink
  /**
   * Emits compaction lifecycle events as `data-compaction-anchor` chunks.
   * In-process only (a closure), same as `runtimeTimingSink` — the stream
   * manager supplies it because only it can reach the turn's chunk sink.
   */
  compactionSink?: CompactionSink
}

/** Non-streaming text generation request — pure transport data. */
export interface AiGenerateRequest extends AiChatRequest {
  system?: string
  prompt?: string
  messages?: ModelMessage[]
}

// ── SDK extensions ─────────────────────────────────────────────────

/** Result of non-streaming text generation. */
export interface AiGenerateResult {
  text: string
  usage?: LanguageModelUsage
  finishReason: FinishReason
  rawFinishReason?: string
}

function toMcpSamplingStopReason(result: Pick<AiGenerateResult, 'finishReason' | 'rawFinishReason'>): string {
  if (result.finishReason === 'length') return 'maxTokens'
  if (result.finishReason !== 'stop') return result.rawFinishReason ?? result.finishReason

  const rawReason = result.rawFinishReason?.replace(/[^a-z]/gi, '').toLowerCase()
  return rawReason === 'stopsequence' ? 'stopSequence' : 'endTurn'
}

/** Image generation request. */
export interface AiImageRequest extends AiRequest {
  prompt: string
  /** Input images for editing (base64 data URLs or URLs). If provided, uses edit mode. */
  inputImages?: string[]
  /** Mask for inpainting (only with inputImages). */
  mask?: string
  /** Image-generation mode (which tab). main derives per-model transport routing
   *  (`vendorTransport` → descriptor) from the registry using this. */
  mode?: ImageGenerationMode
  /**
   * Canonical param bag — already a strict, coerced `ParamValues` (the
   * `ai.image.generate` IPC validated it via the catalog `imageParamsSchema`).
   * main derives the structured request fields + the vendor bag from it via
   * `splitParamValues`.
   */
  paramValues: ParamValues
  /** Per-attempt provider submit timeout (ms); omitted uses the transport default. */
  requestTimeoutMs?: number
  /**
   * Cleanup policy stamped on the generated **output** FileEntries. AiService is
   * infrastructure — the calling business feature decides the policy
   * (file-entry-cleanup.md §4.1). It deliberately does NOT reach the job path's
   * input / mask copies: those are transport scratch owned by the job, not a
   * caller-visible artifact (see `imageInputEntryParams`).
   */
  cleanupPolicy: CleanupPolicy
}

/** Image generation result — persisted file entries (main writes the bytes). */
export interface AiImageResult {
  files: FileEntry[]
}

/** True when the cause chain holds the SDK's NoImageGeneratedError. Depth-capped so a cyclic chain cannot hang. */
const MAX_IMAGE_ERROR_CAUSE_DEPTH = 10

/** Next link in an image error chain; the AI SDK retry wrapper keeps the final attempt in `lastError`, not `cause`. */
function nextImageErrorLink(error: Error): unknown {
  return RetryError.isInstance(error) ? error.lastError : error.cause
}

function isEmptyImageResponseError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < MAX_IMAGE_ERROR_CAUSE_DEPTH && current instanceof Error; depth++) {
    if (NoImageGeneratedError.isInstance(current)) return true
    current = nextImageErrorLink(current)
  }
  return false
}

/**
 * True when an HTTP-200 APICallError reports that the body could not be parsed/validated, as opposed to an
 * explicit provider rejection carried in a 200 body (e.g. MiniMax `base_resp.status_code` errors), whose
 * actionable message must reach the user unchanged.
 */
function isResponseProcessingFailure(error: APICallError): boolean {
  const cause = error.cause
  if (JSONParseError.isInstance(cause) || TypeValidationError.isInstance(cause) || cause instanceof SyntaxError) {
    return true
  }
  return /^Invalid JSON response\b/i.test(error.message)
}

/** Find an HTTP-success rejection the SDK could not use — a response-contract failure, never a retryable timeout. */
function findUnusableSuccessResponseError(error: unknown): APICallError | undefined {
  let current: unknown = error
  for (let depth = 0; depth < MAX_IMAGE_ERROR_CAUSE_DEPTH && current instanceof Error; depth++) {
    if (APICallError.isInstance(current) && current.statusCode === 200 && isResponseProcessingFailure(current)) {
      return current
    }
    current = nextImageErrorLink(current)
  }
  return undefined
}

function resolveEffectiveNanoBanana3ImageSize(
  wireProviderId: string,
  providerOptions: Record<string, Record<string, JSONValue>>
): string | undefined {
  if (wireProviderId === 'google' || wireProviderId === 'dmxapi') {
    const imageConfig = providerOptions.google?.imageConfig as Record<string, JSONValue> | undefined
    const value = imageConfig?.imageSize
    return typeof value === 'string' ? value : undefined
  }
  if (wireProviderId === 'cherryin' || wireProviderId === 'cherryin-chat' || wireProviderId === 'aihubmix') {
    const bag = providerOptions[wireProviderId === 'cherryin-chat' ? 'cherryin' : wireProviderId]
    const value = bag?.imageResolution ?? bag?.imageSize ?? bag?.image_size ?? bag?.resolution
    return typeof value === 'string' ? value : undefined
  }
  if (wireProviderId === 'gateway') {
    const value = providerOptions.gateway?.imageResolution
    return typeof value === 'string' && value !== 'auto' ? value : undefined
  }
  return undefined
}

function isNanoBanana3MaskedEditUnsupportedSize(value: string | undefined): boolean {
  return typeof value === 'string' && /^(?:4K|8K)$/i.test(value.trim())
}

/** Set `imageConfig.task = 'UPSCALE'` (and drop `aspectRatio`) under `google` plus
 *  any extra keys the image model reads, e.g. `vertex`. */
function withNanoBanana3UpscaleTask(
  providerOptions: Record<string, Record<string, JSONValue>>,
  extraKeys: string[]
): Record<string, Record<string, JSONValue>> {
  const next = { ...providerOptions }
  for (const key of new Set(['google', ...extraKeys])) {
    const existing = next[key] ?? {}
    const imageConfig = { ...(existing.imageConfig as Record<string, JSONValue> | undefined) }
    delete imageConfig.aspectRatio
    next[key] = { ...existing, imageConfig: { ...imageConfig, task: 'UPSCALE' } }
  }
  return next
}

function isEffectiveNanoBanana3Upscale8k(
  providerOptions: Record<string, Record<string, JSONValue>>,
  primaryOptionsKey: string
): boolean {
  const readImageConfigSize = (options: Record<string, JSONValue> | undefined) =>
    (options?.imageConfig as Record<string, JSONValue> | undefined)?.imageSize

  const bag = providerOptions[primaryOptionsKey]
  if (primaryOptionsKey === 'vertex') return isNanoBanana3Upscale8kTier(readImageConfigSize(bag))

  const googleSize = readImageConfigSize(providerOptions.google)
  if (primaryOptionsKey === 'aihubmix' || primaryOptionsKey === 'cherryin') {
    return isNanoBanana3Upscale8kTier(
      bag?.imageResolution ?? bag?.imageSize ?? bag?.image_size ?? bag?.resolution ?? googleSize
    )
  }
  return isNanoBanana3Upscale8kTier(googleSize ?? bag?.imageResolution)
}

async function assertNanoBanana3Upscale8kInputSizes(inputImages: readonly string[] | undefined, signal?: AbortSignal) {
  const unverifiableSize = () =>
    createPaintingGenerateError('REMOTE_ERROR', { message: t('paintings.upscale.unverifiable_size_for_8k') })
  if (!inputImages?.length) throw unverifiableSize()

  const sharp = (await import('sharp')).default
  for (const image of inputImages) {
    signal?.throwIfAborted()
    const prefix = /^data:[^,]*;base64,/i.exec(image)
    if (!prefix) throw unverifiableSize()

    let metadata: Metadata
    try {
      metadata = await sharp(Buffer.from(image.slice(prefix[0].length), 'base64')).metadata()
    } catch {
      signal?.throwIfAborted()
      throw unverifiableSize()
    }
    signal?.throwIfAborted()
    const { width, height } = metadata
    if (!width || !height || !Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
      throw unverifiableSize()
    }
    if (!meetsNanoBanana3Upscale8kInputSize(width, height)) {
      throw createPaintingGenerateError('REMOTE_ERROR', { message: t('paintings.upscale.requires_2k_for_8k') })
    }
  }
}

/**
 * Media type for a generated image. The AI SDK has no SVG signature and labels
 * SVG base64 as `image/png`, so sniff the leading bytes when the declared type is
 * missing or PNG.
 */
export function resolveGeneratedImageMediaType(base64: string, declaredMediaType?: string): string {
  if (declaredMediaType && declaredMediaType !== 'image/png') return declaredMediaType
  const head = Buffer.from(base64.slice(0, 344), 'base64')
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml'
  return declaredMediaType || 'image/png'
}

/**
 * Map a painting input-image / mask string to FileManager create params. Preserves
 * the `AiImageRequest.inputImages` contract ("base64 data URLs or URLs") when routing
 * image edits through the job: `data:` strings become base64 entries, `http(s)` URLs
 * become downloaded url entries. Either way the handler later reads the bytes by id.
 *
 * The policy is fixed here, NOT taken from the request: these copies are job-transport
 * scratch (they exist only to keep bytes out of the size-capped payload and to survive a
 * restart), never a caller-visible artifact. Their lifetime is already modelled by
 * `job_file_ref` — pruning the job row cascades the ref and releases them. Letting the
 * caller's output policy through would leak one copy per job forever whenever it is
 * `'manual'`: nothing else deletes them (`findCleanupCandidates` skips manual entries and
 * the orphan sweep only reports them).
 */
export function imageInputEntryParams(value: string): CreateInternalEntryIpcParams {
  return value.startsWith('data:')
    ? { source: 'base64', data: value as Base64String, cleanupPolicy: 'delete_when_unreferenced' }
    : { source: 'url', url: value as UrlString, cleanupPolicy: 'delete_when_unreferenced' }
}

/**
 * Resolve the wire `size`. `'auto'` is the painting UI sentinel for "let the
 * server pick the size", so it's omitted. An absent size is also omitted — the
 * provider/server applies its own default. (A blanket client-forced
 * `1024x1024` was wrong for vendors like Doubao that only accept `1K`/`2K`/`4K`
 * and reject a pixel size; models that want a concrete default declare it on
 * their registry `size` param instead.)
 */
function resolveImageRequestSize(size: string | undefined): string | undefined {
  return size === 'auto' ? undefined : size
}

/** Embedding request. */
export interface AiEmbedRequest extends AiRequest {
  values: string[]
}

/** Embedding result. */
export interface AiEmbedResult {
  embeddings: number[][]
  usage?: EmbeddingModelUsage
}

export interface AiRerankRequest extends AiRequest {
  query: string
  documents: string[]
  topN?: number
}

export interface AiRerankResult {
  ranking: Array<{
    originalIndex: number
    score: number
  }>
}

// ── Service ────────────────────────────────────────────────────────

/** Whether the assistant's MCP mode offers any server; automatic mode offers every active one, linked or not. */
function offersMcpServers(assistant: Assistant): boolean {
  const mode = getEffectiveMcpMode(assistant)
  return mode !== 'disabled' && resolveServersForAssistant(assistant, mode).length > 0
}

/**
 * Lifecycle AI service. See `docs/dev/references/ai/core-architecture.md`.
 *
 * DO NOT mirror `@DependsOn(['AiService'])` on AiStreamManager —
 * `runExecutionLoop` looks AiService up at runtime, and every `send()`
 * caller routes through AiService first.
 */

@Injectable('AiService')
@ServicePhase(Phase.WhenReady)
@DependsOn([
  'McpRuntimeService',
  'McpCatalogService',
  'AiStreamManager',
  'JobManager',
  'AutomationReplService',
  'RuntimeActivityService'
])
export class AiService extends BaseService {
  // Per-request AbortControllers for the cancellable one-shot routes (`ai.image.generate`,
  // `ai.text.generate`), paired with their `*.abort` routes. Key is the renderer-generated
  // requestId. Entries are self-cleaning via `runWithAbort`'s `finally` block; abort on an
  // unknown id is a no-op.
  // TODO(abort-registry): collapse with MCP/stream/LAN registries once
  // the shared `ipcHandleWithAbort` helper lands.
  private readonly requests = new Map<string, AbortController>()

  protected async onInit(): Promise<void> {
    registerBuiltinTools()
    // Restore provider custom `User-Agent` headers that Chromium's net.fetch stack
    // would otherwise overwrite (see installProviderUserAgentInterceptor).
    this.registerDisposable(installProviderUserAgentInterceptor())
    application.get('JobManager').registerHandler('image-generation.generate', imageGenerationJobHandler)
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('agent.skills.external_export.enabled', () => {
        void skillService.syncExternalExports().catch((error) => {
          logger.warn('Failed to sync external skill exports after preference change', { error })
        })
      })
    )
    // Install built-in skills, then heal the CLAUDE_CONFIG_DIR/skills mirror once at
    // startup — chained (not two independent fire-and-forgets) so the mirror reconcile
    // always runs after builtin skills have synced to agent_global_skill this boot,
    // regardless of whether the install succeeded. Fire-and-forget as a pair so
    // neither blocks init.
    void installBuiltinSkills()
      .catch((error) => {
        logger.error('Failed to install built-in skills', error as Error)
      })
      .then(() =>
        skillService.reconcileSkills().catch((error) => {
          logger.error('Failed to reconcile skills', error)
        })
      )
    logger.info('AiService initialized')
  }

  protected onStop(): void {
    const controllers = [...this.requests.values()]
    this.requests.clear()
    for (const controller of controllers) {
      controller.abort()
    }
  }

  /**
   * Apply a tool-approval decision (`ai.tool.respond_approval`). Input validation happens in the
   * IpcApi router; `senderWc` is the caller window's WebContents (the MCP continuation streams to
   * it), resolved by the handler from `ctx.senderId` — `undefined` when no managed window, in which
   * case the continuation can't be surfaced and we resolve `{ ok: false }`.
   */
  async respondToolApproval(
    payload: AiToolApprovalRespondRequest,
    senderWc: Electron.WebContents | undefined
  ): Promise<AiToolApprovalRespondResponse> {
    // Claude-Agent path: the runtime settles any persisted interaction card, then unblocks
    // the exact `canUseTool` invocation that issued this approval id.
    const result = application.get('AgentSessionRuntimeService').respondToolApproval(
      payload.approvalId,
      {
        approved: payload.approved,
        reason: payload.reason,
        updatedInput: payload.updatedInput
      },
      payload.anchorId,
      payload.topicId
    )
    if (result.ok) return result

    // Agent-session anchors belong to the runtime path, never the chat message table.
    if (payload.topicId && isAgentSessionTopic(payload.topicId)) return result

    // MCP path: write decisions to DB, then dispatch continue-conversation when nothing is pending.
    if (!payload.topicId || !payload.anchorId) {
      logger.warn('Tool-approval response had no live registry entry and no anchor context', {
        approvalId: payload.approvalId
      })
      return { ok: false, reason: 'rejected' }
    }

    // The approval card is clickable the moment the `tool-approval-request` chunk arrives (the live
    // overlay), not only at terminal. So a response can land while a stream is still live on this
    // topic — a sibling exec in a multi-model turn, or another approved continuation already
    // running. The continue-conversation dispatch below would then hit send()'s inject path and
    // silently discard the approved turn (its models dropped, the tool never runs, the row stays
    // `pending`) while still returning a success-shaped response. This cheap pre-check refuses the
    // common case before mutating the row; the narrow TOCTOU that slips through (a submit starts a
    // turn between here and the dispatch) is closed under the dispatch lock by send() throwing,
    // caught below. The renderer surfaces the failure and resets the card; this backend slice does
    // not promise an automatic retry.
    if (application.get('AiStreamManager').hasLiveStream(payload.topicId)) {
      logger.warn(
        'Tool-approval response arrived while a stream is live — refusing to avoid a swallowed continuation',
        {
          approvalId: payload.approvalId,
          topicId: payload.topicId
        }
      )
      return { ok: false, reason: 'rejected' }
    }

    // Refuse before committing the approval decision when the continuation's provider is disabled:
    // otherwise `applyToolApprovalDecisions` settles the row in DB while `prepareContinueDispatch`
    // rejects with `PROVIDER_DISABLED`, permanently stranding the approval after re-enabling.
    if (this.isToolApprovalProviderDisabled(payload.topicId, payload.anchorId)) {
      logger.warn('Tool-approval response refused: continuation provider is disabled', {
        approvalId: payload.approvalId,
        topicId: payload.topicId,
        anchorId: payload.anchorId
      })
      return { ok: false, reason: 'rejected' }
    }

    // Main is the single authority for the approval mutation: the
    // renderer no longer PATCHes (it sourced parts from a DB projection
    // that didn't carry the overlay-only `approval-requested` part and
    // raced/overwrote the persisted row). The decision is carried
    // explicitly in the IPC payload; apply it here to the DB-authoritative
    // parts (the original stream's terminal persistence wrote the
    // `approval-requested` part onto this row) and persist.
    const decision = {
      approvalId: payload.approvalId,
      approved: payload.approved,
      ...(payload.reason !== undefined && { reason: payload.reason }),
      ...(payload.updatedInput !== undefined && { updatedInput: payload.updatedInput })
    }
    // A stale click on a deleted message must resolve through the documented
    // result shape, not throw out of the handler (getById rejects when the
    // anchor is missing), consistent with the no-context branch above.
    // Serialize the parts mutation per anchor inside one write transaction: a multi-tool turn can
    // request several approvals on one row, and two concurrent responses must not read the same
    // stale parts and clobber each other's decision (or both compute a stale "still pending" and
    // neither resume). Returns the committed parts, or null when the anchor row is gone — a stale
    // click on a deleted message, resolved through the result shape instead of throwing.
    const approvalResult = messageService.applyToolApprovalDecisions(payload.anchorId, [decision])
    if (approvalResult === null) {
      logger.warn('Tool-approval response anchor is missing or deleted', {
        approvalId: payload.approvalId,
        anchorId: payload.anchorId
      })
      return { ok: false, reason: 'rejected' }
    }
    const { parts: committedParts, appliedApprovalIds, alreadySettledApprovalIds } = approvalResult
    if (appliedApprovalIds.length === 0 && alreadySettledApprovalIds.includes(decision.approvalId)) {
      logger.warn('Ignoring duplicate tool-approval response for an already-settled approval', {
        approvalId: decision.approvalId,
        anchorId: payload.anchorId
      })
      return { ok: true }
    }
    // Only resume once every approval on this turn is decided — a turn can request several tools
    // at once; the not-yet-decided ones keep their cards. Reading the committed post-write parts
    // means concurrent responders agree on who fires the continuation.
    const anyStillPending = committedParts.some((p) => isToolUIPart(p) && p.state === 'approval-requested')
    if (anyStillPending) {
      return { ok: true }
    }

    // The continuation needs a renderer to stream to; without the caller window there's nothing to
    // surface it on, so resolve through the result shape instead of dispatching into the void.
    if (!senderWc) {
      logger.warn('Tool-approval continuation skipped: no caller window', { approvalId: payload.approvalId })
      return { ok: false, reason: 'rejected' }
    }

    const aiStreamManager = application.get('AiStreamManager')
    try {
      await aiStreamManager.dispatchCommand({
        trigger: 'continue-conversation',
        topicId: payload.topicId,
        parentAnchorId: payload.anchorId,
        // Idempotent against the conditional write above; safety net when the part wasn't on the row.
        approvalDecisions: [decision]
      })
    } catch (error) {
      if (
        appliedApprovalIds.length > 0 &&
        error instanceof AiStreamAdmissionError &&
        error.reason === aiStreamAdmissionReasons.PROVIDER_DISABLED
      ) {
        messageService.revertToolApprovalDecisions(payload.anchorId, appliedApprovalIds)
      }
      // dispatch runs prepareDispatch+send under the per-topic dispatch lock. If a concurrent submit
      // started a live turn after the hasLiveStream pre-check above, send() refuses to inject-drop the
      // prepared continuation (throws) rather than swallowing it with a success shape. Resolve through
      // the result shape so the renderer can reset the card instead of leaving it stuck submitting.
      logger.warn('Tool-approval continuation dispatch failed (likely raced a live submit)', {
        approvalId: payload.approvalId,
        topicId: payload.topicId,
        error: error instanceof Error ? error.message : String(error)
      })
      return { ok: false, reason: 'rejected' }
    }
    return { ok: true }
  }

  private isToolApprovalProviderDisabled(topicId: string, anchorId: string): boolean {
    let continueModelId: UniqueModelId | null | undefined
    try {
      const anchor = messageService.getById(anchorId)
      if (anchor.topicId !== topicId) return false
      continueModelId = anchor.modelId as UniqueModelId | null | undefined
    } catch {
      return false
    }

    if (!continueModelId) {
      try {
        const topic = topicService.getById(topicId)
        if (topic.assistantId) {
          continueModelId = assistantDataService.getById(topic.assistantId).modelId
        } else {
          continueModelId = application.getExisting('PreferenceService')?.get('chat.default_model_id') as
            | UniqueModelId
            | null
            | undefined
        }
      } catch {
        return false
      }
    }

    if (!continueModelId) return false
    try {
      const { providerId } = parseUniqueModelId(continueModelId)
      const provider = providerService.getByProviderId(providerId)
      return !provider.isEnabled
    } catch {
      return false
    }
  }

  // ── Streaming chat (agent.stream) ──

  /**
   * One content source per execution: SDK chunks or authoritative message views.
   * `AiStreamManager` owns consumption, publication and terminal dispatch.
   * Pre-stream errors reject the Promise; mid-stream errors come through
   * the stream itself.
   */
  async streamText(
    request: AsInProcessChat<AiStreamRequest>,
    extraFeatures: readonly RequestFeature[] = []
  ): Promise<AiStreamSource> {
    logger.info('streamText started', { chatId: request.conversation.topicId })
    const signal = request.requestOptions?.signal
    if (!signal) {
      throw new Error('streamText requires requestOptions.signal — no AbortController was attached by the caller')
    }

    if (request.runtime?.kind === 'agent-session') {
      return application.get('AgentSessionRuntimeService').openTurnStream({
        sessionId: request.runtime.sessionId,
        turnId: request.runtime.turnId,
        interactionWindowId: request.interactionWindowId,
        signal
      })
    }

    if (isAgentSessionTopic(request.conversation.topicId)) {
      throw new Error(`Agent session stream ${request.conversation.topicId} requires an agent-session runtime request`)
    }

    const onFailure = request.requestOptions?.onModelTransportFailure
    const reportTransportFailure =
      onFailure &&
      ((error: unknown) => {
        if (signal.aborted) return
        const failure = recoverableModelTransportFailure(error)
        if (failure) onFailure(failure)
      })
    try {
      return await this.streamSdkText(request, signal, extraFeatures, reportTransportFailure)
    } catch (error) {
      reportTransportFailure?.(error)
      throw error
    }
  }

  private async streamSdkText(
    request: AsInProcessChat<AiStreamRequest>,
    signal: AbortSignal,
    extraFeatures: readonly RequestFeature[],
    reportTransportFailure?: (error: unknown) => void
  ): Promise<AiStreamSource> {
    const route = await this.routeTurn(request, { messages: request.messages })
    if (route) request = { ...request, uniqueModelId: route.uniqueModelId }
    const agentRef: { current?: Agent } = {}
    const supportsPromptProgressUi =
      Boolean(request.messageId) && !request.utilityTask && request.contextOwner !== 'caller'
    const promptProgressSlot = supportsPromptProgressUi ? createPromptProgressSlot() : undefined
    const promptProgressSink = promptProgressSlot?.sink
    const repairUsagePlugins: { current?: AiPlugin[] } = {}
    const {
      sdkConfig,
      endpointType,
      replayRouteId: primaryReplayRouteId,
      credentialReceipt,
      tools,
      plugins,
      system,
      options,
      provider,
      model,
      assistant,
      hookParts,
      nativeFileSupport,
      fileAttachments
    } = await this.buildAgentParamsFor(
      request,
      signal,
      extraFeatures,
      () => repairUsagePlugins.current ?? [],
      promptProgressSink
    )
    const usageContext = createCaptureContext({
      provider,
      model,
      sdkModelId: sdkConfig.modelId,
      credentialReceipt,
      // Agent turns win FIRST, `null` included — `usageContext` means "already decided", so a
      // `??` here would attribute a deliberately-anonymous agent turn to some assistant.
      source: request.usageContext
        ? request.usageContext.source
        : (request.source ?? sourceSnapshotForAssistant(assistant)),
      messageRef: request.usageContext
        ? request.usageContext.assistantMessageId
          ? { kind: 'agent-session', id: request.usageContext.assistantMessageId }
          : null
        : request.messageId
          ? { kind: 'chat', id: request.messageId }
          : null
    })
    const usagePlugin = createAiUsagePlugin(usageContext, request.usageContext?.recordInvocation)
    repairUsagePlugins.current = [usagePlugin]

    const mediaCapabilities = resolveMediaCapabilities(model)

    // Route attachments: native files stay inline, non-native become capped text
    // (always visible — never gated on the model calling read_file). The cap is
    // one shared pool, priced against what the rest of the request already spends.
    const preparedMessages = await prepareChatMessages(request.messages ?? [], {
      attachments: fileAttachments,
      nativeSupport: nativeFileSupport,
      isToolCapable: isFunctionCallingModel(model),
      // A caller that owns its context (the gateway) manages its own window;
      // reshaping its attachments against ours would be guesswork.
      budget:
        fileAttachments.length && request.contextOwner !== 'caller'
          ? ((await resolveAttachmentBudget({
              provider,
              model,
              system,
              tools,
              maxOutputTokens: options.maxOutputTokens,
              messages: request.messages ?? [],
              mediaCapabilities
            })) ?? undefined)
          : undefined,
      signal
    })

    let effectiveMessages = preparedMessages
    let chatMediaBudget:
      | { bodyLimit: number; hardBodyLimit?: number; budget: ReturnType<typeof outboundMediaBudgetFor> }
      | undefined
    if (request.contextOwner !== 'caller') {
      const hardBodyLimit = declaredUpstreamBodyLimit(provider)
      const bodyLimit = upstreamBodyLimit(provider)
      const budget = outboundMediaBudgetFor(bodyLimit, model)
      chatMediaBudget = { bodyLimit, ...(hardBodyLimit !== undefined ? { hardBodyLimit } : {}), budget }
      const compacted = await compactOutboundMedia(preparedMessages, { bodyLimit, hardBodyLimit })
      if (compacted.reencodedCount > 0) {
        logger.info('Compacted oversized outbound images for Chat request', {
          reencodedCount: compacted.reencodedCount,
          savedBytes: compacted.savedBytes
        })
      }
      const readFileHandles =
        tools &&
        READ_FILE_TOOL_NAME in tools &&
        (!options.activeTools || options.activeTools.includes(READ_FILE_TOOL_NAME))
          ? new Map(fileAttachments.map((attachment) => [attachment.fileEntryId, attachment.handle]))
          : new Map<string, string>()
      const budgeted = pruneOutboundMedia(compacted.messages, budget, {
        readFileHandles,
        bodyLimit: hardBodyLimit
      })
      if (budgeted.omittedCount > 0) {
        logger.info('Omitted historical outbound media over Chat request budget', {
          omittedCount: budgeted.omittedCount,
          omittedBytes: budgeted.omittedBytes
        })
      }
      effectiveMessages = budgeted.messages
    }

    // An explicit per-request `maxRetries: 0` means "no retries for this request"
    // — honor it (like embedding/rerank), overriding the global retry preference.
    const retryDisabledForRequest = request.contextOwner === 'caller' || request.requestOptions?.maxRetries === 0
    if (request.resolvedModel?.replayRouteId && request.resolvedModel.replayRouteId !== primaryReplayRouteId) {
      throw new ToolContinuationRouteError()
    }
    const primaryErrorContext = { providerId: provider.id, modelId: model.apiModelId ?? model.id }
    let activeErrorContext = primaryErrorContext
    let activeRepairToolCall = options.repairToolCall
    const repairToolCall = options.repairToolCall
      ? (repairOptions: Parameters<NonNullable<typeof options.repairToolCall>>[0]) =>
          activeRepairToolCall!(repairOptions)
      : undefined
    let wrapModel =
      request.contextOwner === 'caller'
        ? createCallerRetryWrap(
            request,
            (event) => agentRef.current?.write({ type: 'data-retry', id: 'retry', data: event }),
            !!reportTransportFailure,
            request.allowCallerFallbacks
              ? {
                  apiKeyFallbacks: buildApiKeyFallbackModels({
                    request,
                    provider,
                    model,
                    assistant,
                    signal,
                    extraFeatures,
                    primaryCredentialReceipt: credentialReceipt,
                    createUsagePlugin: (fallbackReceipt) =>
                      createAiUsagePlugin(
                        () => createAiUsageCaptureContext({ ...usageContext(), credentialReceipt: fallbackReceipt }),
                        request.usageContext?.recordInvocation
                      )
                  }),
                  buildFallbacks: (retryPolicy) =>
                    buildFallbackModels({
                      request,
                      assistant,
                      signal,
                      primaryUniqueModelId: model.id,
                      primaryHasTools: !!tools && Object.keys(tools).length > 0,
                      requiredNativeFileSupport: resolveRequiredNativeFileSupport(effectiveMessages, nativeFileSupport),
                      extraFeatures,
                      retryPolicy,
                      createUsagePlugin: ({ provider, model, sdkModelId, credentialReceipt }) =>
                        createAiUsagePlugin(
                          createCaptureContext({
                            provider,
                            model,
                            sdkModelId,
                            credentialReceipt,
                            source: usageContext().source,
                            messageRef: usageContext().messageRef
                          }),
                          request.usageContext?.recordInvocation
                        )
                    }),
                  onFallbackActivated: (fallback) => {
                    activeErrorContext = fallback.providerId
                      ? { providerId: fallback.providerId, modelId: fallback.modelId ?? fallback.model.modelId }
                      : primaryErrorContext
                    activeRepairToolCall = fallback.repairToolCall ?? options.repairToolCall
                  },
                  onPrimaryActivated: () => {
                    activeErrorContext = primaryErrorContext
                    activeRepairToolCall = options.repairToolCall
                  }
                }
              : undefined
          )
        : undefined
    let sdkMaxRetries = wrapModel ? 0 : options.maxRetries
    if (!retryDisabledForRequest) {
      const apiKeyFallbacks = buildApiKeyFallbackModels({
        request,
        provider,
        model,
        assistant,
        signal,
        extraFeatures,
        promptProgressSink,
        primaryCredentialReceipt: credentialReceipt,
        createUsagePlugin: (fallbackReceipt) =>
          createAiUsagePlugin(
            () => createAiUsageCaptureContext({ ...usageContext(), credentialReceipt: fallbackReceipt }),
            request.usageContext?.recordInvocation
          )
      })
      const resolvedRetry = resolveModelRetryPolicy(readRetryPolicy(), {
        owner: 'chat',
        maxRetries: request.requestOptions?.maxRetries,
        hasApiKeyFallbacks: apiKeyFallbacks.length > 0
      })
      const { requestRepairRetries } = resolvedRetry
      const retryPolicy = route ? routeRetryPolicy(resolvedRetry.retryPolicy, route) : resolvedRetry.retryPolicy
      if (retryPolicy.enabled || apiKeyFallbacks.length > 0) sdkMaxRetries = 0
      wrapModel = createRetryableWrap({
        primaryReplayRouteId,
        primaryRequiresPlainReasoning: needsPlainToolReasoning(endpointType, model, provider),
        apiKeyFallbacks,
        retryPolicy,
        requestRepairRetries,
        ...(route && routeRetryOptions(route, model.id)),
        primaryToolChoice: { endpointType, model },
        hasPersistedOutputs: () =>
          Boolean(
            request.retainedContext?.persistedOutputPaths.size ||
            (options.context as RequestContext | undefined)?.persistedOutputPaths?.size
          ),
        diagnosticContext: {
          chatId: request.conversation.topicId,
          messageId: request.messageId,
          assistantId: request.assistantId
        },
        fallbacks: buildFallbackModels({
          request,
          assistant,
          signal,
          primaryUniqueModelId: model.id,
          primaryHasTools: !!tools && Object.keys(tools).length > 0,
          requiredNativeFileSupport: resolveRequiredNativeFileSupport(effectiveMessages, nativeFileSupport),
          extraFeatures,
          promptProgressSink,
          retryPolicy,
          createUsagePlugin: ({ provider, model, sdkModelId, credentialReceipt }) =>
            createAiUsagePlugin(
              createCaptureContext({
                provider,
                model,
                sdkModelId,
                credentialReceipt,
                source: usageContext().source,
                messageRef: usageContext().messageRef
              }),
              request.usageContext?.recordInvocation
            )
        }),
        onFallbackActivated: (fallback) => {
          activeErrorContext = fallback.providerId
            ? { providerId: fallback.providerId, modelId: fallback.modelId ?? fallback.model.modelId }
            : primaryErrorContext
          activeRepairToolCall = fallback.repairToolCall ?? options.repairToolCall
        },
        onPrimaryActivated: () => {
          activeErrorContext = primaryErrorContext
          activeRepairToolCall = options.repairToolCall
        },
        // Stable `id` so repeated retries reconcile into one live status part (latest wins).
        // Not transient: it rides message.parts so the renderer can show it; the
        // PersistenceListener strips it before the message is saved.
        onRetryEvent: (event) => agentRef.current?.write({ type: 'data-retry', id: 'retry', data: event })
      })
    } else if (request.contextOwner !== 'caller') {
      wrapModel = createRetryableWrap({
        primaryReplayRouteId,
        ...resolveModelRetryPolicy(readRetryPolicy(), { owner: 'chat', maxRetries: 0 }),
        fallbacks: [],
        attemptPolicy: route && { wrapAttempt: (base) => route.wrapAttempt(base, model.id) }
      })
    }
    if (route && !wrapModel) wrapModel = (base) => route.wrapAttempt(base, model.id)

    const agent = new Agent({
      contextOwner: request.contextOwner,
      endpointType,
      providerId: sdkConfig.providerId,
      providerSettings: sdkConfig.providerSettings,
      modelId: sdkConfig.modelId,
      errorContext: () => activeErrorContext,
      messageId: request.messageId,
      plugins: [...plugins, usagePlugin],
      wrapModel,
      tools,
      system,
      options: wrapModel ? { ...options, maxRetries: sdkMaxRetries, repairToolCall } : options,
      hookParts: [
        this.analyticsHookPart(model, request.tokenUsageSource ?? 'chat'),
        ...(promptProgressSlot ? [createPromptProgressCleanupHook(promptProgressSlot.detach)] : []),
        ...(reportTransportFailure
          ? [
              {
                onError: ({ error }) => {
                  reportTransportFailure(error)
                  return 'abort'
                }
              } satisfies Partial<AgentLoopHooks>
            ]
          : []),
        ...(request.runtimeTimingSink
          ? [
              {
                onToolExecutionStart: (event) => request.runtimeTimingSink?.onToolExecutionStart(event),
                onToolExecutionEnd: (event) => request.runtimeTimingSink?.onToolExecutionEnd(event)
              } satisfies Partial<AgentLoopHooks>
            ]
          : []),
        ...hookParts
      ],
      mediaCapabilities,
      toolResultMediaCapabilities: resolveToolResultMediaCapabilities(
        mediaCapabilities,
        resolveModelTokenDialect(provider, model)
      ),
      ...(chatMediaBudget ? { mediaBudget: chatMediaBudget } : {})
    })
    agentRef.current = agent
    promptProgressSlot?.attach(agent)

    const rawStream = agent.stream(effectiveMessages, signal)
    const stream = promptProgressSlot ? withStreamCleanup(rawStream, promptProgressSlot.detach) : rawStream
    return { kind: 'chunks', stream: route ? withAnsweredModelMetadata(stream, route) : stream }
  }

  private async withRuntimeActivity<T>(reason: string, operation: () => Promise<T>): Promise<T> {
    const hold = application.get('RuntimeActivityService').begin(reason)
    try {
      return await operation()
    } finally {
      hold.dispose()
    }
  }

  private analyticsHookPart(model: Model, source: TokenUsageSource = 'chat'): Partial<AgentLoopHooks> {
    return createAnalyticsHook(model, (trackedModel, usage) => this.trackUsage(trackedModel, usage, source))
  }

  // ── Request-scoped cancellation ──

  /** Run `operation` under a registry entry keyed by the renderer-supplied `requestId`. */
  private async runWithAbort<T>(requestId: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    this.requests.set(requestId, controller)
    try {
      return await operation(controller.signal)
    } finally {
      this.requests.delete(requestId)
    }
  }

  /** Abort the in-flight request for `requestId`; a no-op on an unknown id. */
  abortRequest(requestId: string): void {
    this.requests.get(requestId)?.abort()
  }

  // ── Non-streaming text generation (agent.generate) ──

  /** Cancellable variant of {@link generateText}, paired with the `ai.text.abort` route. */
  async runTextRequest(requestId: string, request: AsInProcess<AiGenerateRequest>): Promise<AiGenerateResult> {
    return this.runWithAbort(requestId, (signal) =>
      this.generateText({ ...request, requestOptions: { ...request.requestOptions, signal } })
    )
  }

  /**
   * Cancellable streamed generation: the same result as {@link runTextRequest}, with each text delta
   * reported to `onTextDelta` as it arrives. A model that cannot stream answers in one piece.
   */
  async runTextStreamRequest(
    requestId: string,
    request: AsInProcess<AiGenerateRequest>,
    onTextDelta: (delta: string) => void
  ): Promise<AiGenerateResult> {
    return this.runWithAbort(requestId, (signal) =>
      this.generateTextWithMode(
        { ...request, requestOptions: { ...request.requestOptions, signal } },
        [],
        'stream',
        onTextDelta
      )
    )
  }

  async generateText(
    request: AsInProcessChat<AiGenerateRequest>,
    extraFeatures: readonly RequestFeature[] = []
  ): Promise<AiGenerateResult> {
    return this.generateTextWithMode(request, extraFeatures, 'generate')
  }

  private async generateTextWithMode(
    request: AsInProcessChat<AiGenerateRequest>,
    extraFeatures: readonly RequestFeature[],
    mode: 'generate' | 'stream',
    onTextDelta?: (delta: string) => void
  ): Promise<AiGenerateResult> {
    logger.info('generateText started', { assistantId: request.assistantId })
    const signal = request.requestOptions?.signal
    const route = await this.routeTurn(request, {
      messages: request.messages,
      prompt: request.prompt,
      system: request.system
    })
    if (route) request = { ...request, uniqueModelId: route.uniqueModelId }
    // Model messages go directly to generation, not the UI-message context scanner.
    const { messages, ...parameterRequest } = request

    const repairUsagePlugins: { current?: AiPlugin[] } = {}
    const {
      sdkConfig,
      endpointType,
      replayRouteId: primaryReplayRouteId,
      credentialReceipt,
      tools,
      plugins,
      system,
      options,
      provider,
      model,
      assistant,
      hookParts,
      nativeFileSupport
    } = await this.buildAgentParamsFor(parameterRequest, signal, extraFeatures, () => repairUsagePlugins.current ?? [])
    const usageContext = createCaptureContext({
      provider,
      model,
      sdkModelId: sdkConfig.modelId,
      credentialReceipt,
      source: sourceSnapshotForAssistant(assistant),
      messageRef: null
    })
    const usagePlugin = createAiUsagePlugin(usageContext)
    repairUsagePlugins.current = [usagePlugin]
    let activeRepairToolCall = options.repairToolCall
    const repairToolCall = options.repairToolCall
      ? (repairOptions: Parameters<NonNullable<typeof options.repairToolCall>>[0]) =>
          activeRepairToolCall!(repairOptions)
      : undefined

    // An explicit per-request `maxRetries: 0` disables retry for this request.
    let wrapModel = request.contextOwner === 'caller' ? createCallerRetryWrap(request) : undefined
    let sdkMaxRetries = wrapModel ? 0 : options.maxRetries
    if (request.contextOwner !== 'caller' && request.requestOptions?.maxRetries !== 0) {
      const apiKeyFallbacks = buildApiKeyFallbackModels({
        request: parameterRequest,
        provider,
        model,
        assistant,
        signal,
        extraFeatures,
        primaryCredentialReceipt: credentialReceipt,
        createUsagePlugin: (fallbackReceipt) =>
          createAiUsagePlugin(() =>
            createAiUsageCaptureContext({ ...usageContext(), credentialReceipt: fallbackReceipt })
          )
      })
      const resolvedRetry = resolveModelRetryPolicy(readRetryPolicy(), {
        owner: 'chat',
        maxRetries: request.requestOptions?.maxRetries,
        hasApiKeyFallbacks: apiKeyFallbacks.length > 0
      })
      const { requestRepairRetries } = resolvedRetry
      const retryPolicy = route ? routeRetryPolicy(resolvedRetry.retryPolicy, route) : resolvedRetry.retryPolicy
      if (retryPolicy.enabled || apiKeyFallbacks.length > 0) sdkMaxRetries = 0
      wrapModel = createRetryableWrap({
        primaryReplayRouteId,
        primaryRequiresPlainReasoning: needsPlainToolReasoning(endpointType, model, provider),
        apiKeyFallbacks,
        retryPolicy,
        requestRepairRetries,
        ...(route && routeRetryOptions(route, model.id)),
        primaryToolChoice: { endpointType, model },
        hasPersistedOutputs: () => Boolean((options.context as RequestContext | undefined)?.persistedOutputPaths?.size),
        diagnosticContext: { assistantId: request.assistantId },
        fallbacks: buildFallbackModels({
          request: parameterRequest,
          assistant,
          signal,
          primaryUniqueModelId: model.id,
          primaryHasTools: !!tools && Object.keys(tools).length > 0,
          requiredNativeFileSupport: resolveRequiredNativeFileSupport(request.messages, nativeFileSupport),
          extraFeatures,
          retryPolicy,
          createUsagePlugin: ({ provider, model, sdkModelId, credentialReceipt }) =>
            createAiUsagePlugin(
              createCaptureContext({
                provider,
                model,
                sdkModelId,
                credentialReceipt,
                source: usageContext().source,
                messageRef: usageContext().messageRef
              })
            )
        }),
        onFallbackActivated: (fallback) => {
          activeRepairToolCall = fallback.repairToolCall ?? options.repairToolCall
        },
        onPrimaryActivated: () => {
          activeRepairToolCall = options.repairToolCall
        }
      })
    }

    if (request.contextOwner !== 'caller' && request.requestOptions?.maxRetries === 0) {
      wrapModel = createRetryableWrap({
        primaryReplayRouteId,
        ...resolveModelRetryPolicy(readRetryPolicy(), { owner: 'chat', maxRetries: 0 }),
        fallbacks: [],
        attemptPolicy: route && { wrapAttempt: (base) => route.wrapAttempt(base, model.id) }
      })
    }
    if (route && !wrapModel) wrapModel = (base) => route.wrapAttempt(base, model.id)

    // Same media gating as the streaming path — `agent.generate` hands `ModelMessage[]` to the
    // SDK as-is, so without these the structured tool-result media the converter produces would
    // be JSON/base64-encoded or rejected on OpenAI/Ollama, diverging from `stream`.
    const mediaCapabilities = resolveMediaCapabilities(model)
    let textMediaBudget:
      | { bodyLimit: number; hardBodyLimit?: number; budget: ReturnType<typeof outboundMediaBudgetFor> }
      | undefined
    if (request.contextOwner !== 'caller') {
      const hardBodyLimit = declaredUpstreamBodyLimit(provider)
      const bodyLimit = upstreamBodyLimit(provider)
      textMediaBudget = {
        bodyLimit,
        ...(hardBodyLimit !== undefined ? { hardBodyLimit } : {}),
        budget: outboundMediaBudgetFor(bodyLimit, model)
      }
    }
    const agent = new Agent({
      contextOwner: request.contextOwner,
      providerId: sdkConfig.providerId,
      providerSettings: sdkConfig.providerSettings,
      modelId: sdkConfig.modelId,
      plugins: [...plugins, usagePlugin],
      wrapModel,
      tools,
      system,
      options: wrapModel ? { ...options, maxRetries: sdkMaxRetries, repairToolCall } : options,
      hookParts: [this.analyticsHookPart(model, request.tokenUsageSource ?? 'chat'), ...hookParts],
      mediaCapabilities,
      toolResultMediaCapabilities: resolveToolResultMediaCapabilities(
        mediaCapabilities,
        resolveModelTokenDialect(provider, model)
      ),
      ...(textMediaBudget ? { mediaBudget: textMediaBudget } : {})
    })

    // prompt and messages are mutually exclusive in AI SDK; preserve that.
    return this.withRuntimeActivity('ai:generate-text', () =>
      agent.generate(
        request.prompt ? { prompt: request.prompt } : { messages: messages ?? [] },
        signal,
        mode === 'stream' && model.supportsStreaming === false ? 'generate' : mode,
        onTextDelta
      )
    )
  }

  /**
   * Restricted host callback for an MCP embedded sampling request. The request
   * is non-streaming and `disableTools` is enforced in buildAgentParams so an
   * MCP server cannot recursively reach Cherry or MCP tools.
   */
  async generateMcpSampling(
    model: `${string}::${string}`,
    request: CreateMessageRequestParamsBase,
    signal: AbortSignal
  ): Promise<CreateMessageResult> {
    const messages = request.messages.map((message): ModelMessage => {
      const parts = Array.isArray(message.content) ? message.content : [message.content]
      const content = parts.map((part) => {
        switch (part.type) {
          case 'text':
            return { type: 'text' as const, text: part.text }
          case 'image':
            return { type: 'image' as const, image: part.data, mediaType: part.mimeType }
          case 'audio':
            return { type: 'file' as const, data: part.data, mediaType: part.mimeType }
          default:
            throw new Error(`Unsupported MCP sampling content type: ${part.type}`)
        }
      })
      if (message.role === 'assistant') {
        // AI SDK represents assistant media as files; image parts are user-only.
        return {
          role: 'assistant',
          content: content.map((part) =>
            part.type === 'image' ? { type: 'file', data: part.image, mediaType: part.mediaType } : part
          )
        }
      }
      return { role: message.role, content }
    })
    const result = await this.generateText({
      uniqueModelId: model,
      conversation: { id: `mcp-sampling:${randomUUID()}` },
      system: request.systemPrompt,
      messages,
      disableTools: true,
      callOverrides: {
        maxOutputTokens: request.maxTokens,
        ...(typeof request.temperature === 'number' ? { temperature: request.temperature } : {}),
        ...(Array.isArray(request.stopSequences) ? { stopSequences: request.stopSequences } : {})
      },
      requestOptions: { signal }
    })
    return {
      model,
      role: 'assistant',
      content: { type: 'text', text: result.text },
      stopReason: toMcpSamplingStopReason(result)
    }
  }

  // ── Image generation ──

  /**
   * Run an image request under an abort registry entry keyed by the renderer-supplied
   * `requestId`, so `ai.image.abort` can cancel it. The `ai.image.generate` handler
   * delegates here (the registry is service state).
   */
  async runImageRequest(requestId: string, payload: AiImageRequest): Promise<AiImageResult> {
    return this.runWithAbort(requestId, (signal) =>
      this.generateImage({ ...payload, requestOptions: { ...payload.requestOptions, signal } })
    )
  }

  #applySeedream5xGate(params: ParamValues, model: Model, provider: Provider): ParamValues {
    // Callers can bypass renderer validation, and numImages makes the SDK fan out requests.
    if (isSeedream5xTargetModel(model.presetModelId ?? parseUniqueModelId(model.id).modelId)) {
      if ((provider.presetProviderId ?? provider.id) === 'dmxapi') {
        throw createPaintingGenerateError('REMOTE_ERROR', {
          message: 'Seedream 5.5 is not supported through DMXAPI pending protocol verification'
        })
      }
      const issue = validateSeedreamImageParams(params)
      if (issue === 'size') {
        throw createPaintingGenerateError('REMOTE_ERROR', {
          message:
            'Seedream 5.5 size must be 1K, 1.5K, or 2K, or positive integer WxH dimensions with 921600–4624220 pixels and an aspect ratio between 1:16 and 16:1; use only one size source'
        })
      }
      if (issue === 'background-format') {
        throw createPaintingGenerateError('REMOTE_ERROR', {
          message: 'Seedream 5.5 transparent background requires PNG output'
        })
      }
      return sanitizeSeedreamImageParams(params)
    }
    return params
  }

  async generateImage(request: AsInProcess<AiImageRequest>): Promise<AiImageResult> {
    logger.info('generateImage started', { assistantId: request.assistantId, uniqueModelId: request.uniqueModelId })
    const signal = request.requestOptions?.signal

    const { provider, model, assistant } = this.getProviderAndModel(request)
    const source = sourceSnapshotForAssistant(assistant)

    // `request.paramValues` is already a strict, coerced `ParamValues` — the
    // `ai.image.generate` IPC validated it via the catalog `imageParamsSchema` at
    // the boundary (no main-side re-parse / cast). Split it into the structured
    // fields the AI SDK call consumes (n/size/seed/aspectRatio → imageParams
    // below) vs the leftover vendor bag (cfg, the diffusion/openai knobs, …) the
    // WireProfile engine forwards.
    // Merge model-level customParameters as defaults before the Seedream gate and transport split
    // so both sync SDK and async job paths see them while explicit request values still win.
    const customParams = extractImageCustomParameters(model)
    const hasCustomParams = Object.keys(customParams).length > 0
    const effectiveMode: ImageGenerationMode = request.mode ?? (request.inputImages?.length ? 'edit' : 'generate')
    let imageSupport: ReturnType<typeof providerRegistryService.getImageGenerationSupport> | undefined
    try {
      imageSupport = providerRegistryService.getImageGenerationSupport(provider.id, model.apiModelId ?? model.id)
    } catch {
      imageSupport = undefined
    }
    const modeSupport = imageSupport?.modes?.[effectiveMode]
    const isSeedream5x = isSeedream5xTargetModel(model.presetModelId ?? parseUniqueModelId(model.id).modelId)
    const supportsFrameCount = Boolean(modeSupport?.supports?.frameCount)
    const registryDisallowsGif =
      effectiveMode === 'edit' &&
      modeSupport?.supports?.outputFormat?.type === 'enum' &&
      !modeSupport.supports.outputFormat.options.includes('gif')
    const explicitGifAutoSize =
      request.paramValues.outputFormat?.toLowerCase() === 'gif' && request.paramValues.size === 'auto'
    const initialLockAutoSize =
      !registryDisallowsGif &&
      (explicitGifAutoSize || (supportsFrameCount && isEffectiveGifOutput(request.paramValues, customParams)))
    const initialCanonical = hasCustomParams
      ? mergeImageCustomCanonicalParams(request.paramValues, customParams, { lockAutoSize: initialLockAutoSize })
      : { params: request.paramValues, handledKeys: new Set<string>() }
    let initialEffectiveParams = registryDisallowsGif
      ? stripDisallowedGifCanonicalParams(initialCanonical.params, customParams, initialCanonical.handledKeys)
      : initialCanonical.params
    if (initialLockAutoSize && supportsFrameCount && initialEffectiveParams.size !== 'auto') {
      initialEffectiveParams = { ...initialEffectiveParams, size: 'auto' }
    }
    const initialParams = this.#applySeedream5xGate(initialEffectiveParams, model, provider)
    const initialSplit = splitParamValues(initialParams)

    // Async custom-provider transports (ppio / dashscope / modelscope /
    // dmxapi-bespoke) run the submit/poll loop on the job system so it survives
    // a restart. Decide this before `resolveTransportFor` selects a serving key:
    // the job handler is the single selection owner for this path. A transport
    // builds its own request envelope per model, so it receives the canonical
    // camelCase `vendorBag` directly (native n/size/seed travel via the job
    // payload → `input.*`). No wire-naming, no casing probes. Keyed by preset,
    // not `provider.id`: a user-added instance carries a UUID id and would fall
    // through to the direct image model, which never passes `modelDescriptor`.
    const transportProviderId = provider.presetProviderId ?? provider.id
    // Assistant-bound models resolve here without the caller spelling out
    // `uniqueModelId` — fall back to the assistant's model so transport providers
    // keep their native routing instead of dropping to the generic image path.
    const effectiveUniqueModelId = request.uniqueModelId ?? assistant?.modelId
    const useJobTransport = Boolean(
      effectiveUniqueModelId && hasImageTransport(transportProviderId, model.apiModelId ?? model.id)
    )
    const flattenBaseImageAlpha =
      !useJobTransport && Boolean(request.mask) && isNanoBanana3ModelId(getRawModelId(model))
    const normalizedInputImages =
      request.inputImages && (useJobTransport || request.mode !== 'upscale')
        ? await normalizeImageEditInputs(request.inputImages, signal, flattenBaseImageAlpha)
        : undefined

    if (useJobTransport && effectiveUniqueModelId) {
      return await this.generateImageViaJob(
        { ...request, uniqueModelId: effectiveUniqueModelId, inputImages: normalizedInputImages },
        initialSplit.structured,
        initialSplit.vendorBag,
        signal,
        source,
        imageSupport
      )
    }

    // The OpenAI-compatible SDK selects /images/edits when the prompt contains reference images.
    const imageEndpoint = request.inputImages?.length
      ? ENDPOINT_TYPE.OPENAI_IMAGE_EDIT
      : ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION
    const { sdkConfig, credentialReceipt } = await this.resolveTransportFor(request, imageEndpoint)
    const imageDownloadSettings =
      sdkConfig.providerId === 'openai-compatible'
        ? (sdkConfig.providerSettings as AppProviderSettingsMap['openai-compatible'])
        : undefined
    // Vendor body (`providerOptions[providerId]`): the WireProfile engine maps the
    // canonical bag to each provider's wire — a registered profile for the
    // OpenAI / google / dashscope / aihubmix / dmxapi families, else the diffusion
    // catch-all (DEFAULT_DIFFUSION_REGISTRATION).
    const wireProviderId =
      sdkConfig.providerId === 'newapi' && sdkConfig.providerOptionsKey === 'google' ? 'google' : sdkConfig.providerId
    const registration = WIRE_REGISTRY[wireProviderId] ?? DEFAULT_DIFFUSION_REGISTRATION
    // OpenAI-compatible models read providerOptions[actualProviderId], not the adapter id.
    const deliveryKey = sdkConfig.providerId === 'openai-compatible' ? sdkConfig.providerOptionsKey : wireProviderId
    const primaryOptionsKey = registration.key ?? deliveryKey
    const disallowGifOutput =
      registryDisallowsGif ||
      (Boolean(request.inputImages?.length) &&
        (OPENAI_EDIT_ADAPTER_IDS.has(sdkConfig.providerId) || Boolean(registration.dualOpenAI)))
    const lockAutoSize =
      !disallowGifOutput &&
      (explicitGifAutoSize ||
        (supportsFrameCount &&
          isEffectiveGifOutput(request.paramValues, customParams, {
            providerId: provider.id,
            deliveryKey,
            registration
          })))
    const canonical = hasCustomParams
      ? mergeImageCustomCanonicalParams(request.paramValues, customParams, { registration, lockAutoSize })
      : { params: request.paramValues, handledKeys: new Set<string>() }
    let effectiveParams = disallowGifOutput
      ? stripDisallowedGifCanonicalParams(canonical.params, customParams, canonical.handledKeys)
      : canonical.params
    if (lockAutoSize && supportsFrameCount && effectiveParams.size !== 'auto') {
      effectiveParams = { ...effectiveParams, size: 'auto' }
    }
    const params =
      hasCustomParams || disallowGifOutput || lockAutoSize
        ? this.#applySeedream5xGate(effectiveParams, model, provider)
        : initialParams
    const { structured, vendorBag } =
      hasCustomParams || disallowGifOutput || lockAutoSize ? splitParamValues(params) : initialSplit
    let imageProviderOptions = buildVendorProviderOptions(deliveryKey, params, registration, vendorBag)
    let customBodyParams: Record<string, unknown> = {}
    if (hasCustomParams) {
      const mergedOptions = mergeImageCustomProviderOptions(imageProviderOptions, customParams, {
        providerId: provider.id,
        deliveryKey,
        registration,
        params,
        structured,
        lockAutoSize
      })
      imageProviderOptions = mergedOptions.providerOptions
      customBodyParams = selectImageCustomBodyParams(customParams, canonical.handledKeys, mergedOptions.namespaceKeys)
      if (disallowGifOutput) {
        imageProviderOptions = stripDisallowedGifProviderOptions(imageProviderOptions)
        customBodyParams = stripDisallowedGifBodyParams(customBodyParams)
      }
      if (isSeedream5x) {
        customBodyParams = stripSeedreamBlockedBodyParams(customBodyParams)
      }
      if (registration.passthrough && Object.keys(customBodyParams).length > 0) {
        imageProviderOptions = mergePassthroughImageCustomParams(
          imageProviderOptions,
          customBodyParams,
          primaryOptionsKey
        )
      }
      if (isSeedream5x) {
        imageProviderOptions = stripSeedreamBlockedProviderOptions(imageProviderOptions)
      }
    } else if (disallowGifOutput) {
      imageProviderOptions = stripDisallowedGifProviderOptions(imageProviderOptions)
    }
    const isNanoBanana3 = isNanoBanana3ModelId(sdkConfig.modelId)
    if (
      isNanoBanana3 &&
      request.mask &&
      normalizedInputImages?.length &&
      isNanoBanana3MaskedEditUnsupportedSize(resolveEffectiveNanoBanana3ImageSize(wireProviderId, imageProviderOptions))
    ) {
      throw createPaintingGenerateError('REMOTE_ERROR', {
        message: t('paintings.mask.resolution_unsupported')
      })
    }

    // Nano Banana 3 upscale is a source-image-only task: no text prompt, no aspectRatio.
    const isNanoBanana3Upscale = request.mode === 'upscale' && isNanoBanana3
    const isSvgOutput = params.outputFormat?.toLowerCase() === 'svg'
    if (isNanoBanana3 && !isNanoBanana3Upscale && Boolean(request.mask) && isSvgOutput) {
      throw createPaintingGenerateError('REMOTE_ERROR', {
        message: `${t('paintings.generate_failed')} (MASK + SVG_LAYERING)`
      })
    }
    const callProviderOptions = isNanoBanana3Upscale
      ? withNanoBanana3UpscaleTask(imageProviderOptions, registration.key === 'vertex' ? ['vertex'] : [])
      : imageProviderOptions
    if (isNanoBanana3Upscale && isEffectiveNanoBanana3Upscale8k(callProviderOptions, primaryOptionsKey)) {
      await assertNanoBanana3Upscale8kInputSizes(request.inputImages, signal)
    }
    const inputImages =
      normalizedInputImages ??
      (request.inputImages
        ? await normalizeImageEditInputs(request.inputImages, signal, flattenBaseImageAlpha)
        : undefined)
    const promptParam = inputImages
      ? { text: request.prompt, images: inputImages, ...(request.mask && { mask: request.mask }) }
      : request.prompt
    const callPrompt = isNanoBanana3Upscale
      ? typeof promptParam === 'string'
        ? ''
        : { ...promptParam, text: wireProviderId === 'google-vertex' ? undefined : '' }
      : promptParam
    if (isNanoBanana3 && !isNanoBanana3Upscale && Boolean(request.mask) && Boolean(inputImages?.length)) {
      sdkConfig.providerSettings.fetch = withMaskedGoogleInlineLimit(
        sdkConfig.providerSettings.fetch ?? globalThis.fetch
      )
    }
    if (Object.keys(customBodyParams).length > 0) {
      sdkConfig.providerSettings.fetch = createImageCustomParamsFetch(
        sdkConfig.providerSettings.fetch ?? globalThis.fetch,
        customBodyParams
      )
    }

    // `structured.aspectRatio` is already normalized to `X:Y` by the aspectRatio
    // native binding's `map` (in `splitParamValues`).
    const requestSize = resolveImageRequestSize(structured.size)

    // Only the genuine AI SDK `ImageModelV3CallOptions` image params (n/size/seed/
    // aspectRatio). The vendor knobs (negativePrompt/quality/numInferenceSteps/…)
    // are NOT typed SDK options — they reach the wire via `providerOptions[id]`
    // (the WireProfile engine), which the image models read; passing them here is
    // dropped by `generateImage`, so they're omitted.
    let imageDownloadFailed = false
    let imageDownloadErrorDetails: string | undefined
    const imageParams = {
      model: sdkConfig.modelId,
      prompt: callPrompt,
      n: structured.n ?? 1,
      // Single-shot image calls otherwise surface an upstream gateway 504 with
      // no second chance; the SDK retries transient errors with backoff (abort-aware).
      maxRetries: request.requestOptions?.maxRetries ?? readImageMaxRetries(),
      ...(requestSize !== undefined && { size: requestSize as `${number}x${number}` }),
      ...(structured.seed !== undefined ? { seed: structured.seed } : {}),
      ...(structured.aspectRatio && !isNanoBanana3Upscale
        ? { aspectRatio: structured.aspectRatio as `${number}:${number}` }
        : {}),
      ...(Object.keys(callProviderOptions).length > 0 ? { providerOptions: callProviderOptions } : {}),
      ...(signal ? { abortSignal: signal } : {}),
      /**
       * @quirk gemini-relay-file-data-image-url: Download HTTP(S) fileData.fileUri image parts emitted by patched @ai-sdk/google
       * @why Gemini-compatible relays return image URLs in fileData.fileUri instead of inlineData, which unpatched @ai-sdk/google drops as empty
       * @revisit When upstream @ai-sdk/google natively extracts fileData.fileUri image parts
       */
      experimental_download: async (downloads) => {
        return Promise.all(
          downloads.map(async ({ url }) => {
            if (signal?.aborted) return null
            const downloaded =
              sdkConfig.providerId === 'google'
                ? await downloadPublicImageAsBase64(url.href, signal)
                : imageDownloadSettings
                  ? await downloadImageAsBase64(url.href, {
                      baseURL: imageDownloadSettings.baseURL,
                      apiKey: imageDownloadSettings.apiKey,
                      signal,
                      retryOnNotFoundDelaysMs: GENERATED_IMAGE_NOT_FOUND_RETRY_DELAYS_MS,
                      onHttpError: (host, status) => {
                        imageDownloadErrorDetails = `${host}, HTTP ${status}`
                      }
                    })
                  : await downloadImageAsBase64(url.href)
            if (signal?.aborted) return null
            if (!downloaded) {
              imageDownloadFailed = true
              if (imageDownloadSettings) imageDownloadErrorDetails ??= url.host
              return null
            }
            return {
              data: Buffer.from(downloaded.data, 'base64'),
              mediaType: downloaded.media_type
            }
          })
        )
      }
    }

    const imageUsageContext = createCaptureContext({
      provider,
      model,
      sdkModelId: sdkConfig.modelId,
      credentialReceipt,
      source,
      messageRef: null
    })
    return this.withRuntimeActivity('ai:generate-image', async () => {
      const result = await aiCoreGenerateImage<AppProviderSettingsMap>(
        sdkConfig.providerId,
        sdkConfig.providerSettings,
        {
          ...imageParams,
          onProviderCallStart: () => createProviderCallHandler(imageUsageContext(), Boolean(inputImages?.length))
        }
      ).catch((error: unknown) => {
        if (signal?.aborted) throw error
        const emptyResponse = isEmptyImageResponseError(error)
        if ((sdkConfig.providerId === 'google' || imageDownloadSettings) && imageDownloadFailed && emptyResponse) {
          const message = t('paintings.image_download_failed')
          throw createPaintingGenerateError('REMOTE_ERROR', {
            message: imageDownloadErrorDetails ? `${message} (${imageDownloadErrorDetails})` : message
          })
        }
        // Do not attach provider causes: the generic IPC serializer stringifies them.
        const params = { provider: sdkConfig.providerId, model: sdkConfig.modelId }
        if (emptyResponse) {
          throw new ImageResponseContractError(t('ai.image.error.empty_response', params))
        }
        if (findUnusableSuccessResponseError(error)) {
          throw new ImageResponseContractError(t('ai.image.error.unusable_response', params), 200)
        }
        throw error
      })

      const dataUrls: Base64String[] = []
      let filteredCount = 0
      for (const image of result.images ?? []) {
        const payload = image?.base64?.trim()
        if (payload) {
          dataUrls.push(`data:${resolveGeneratedImageMediaType(payload, image.mediaType)};base64,${payload}`)
          continue
        }

        filteredCount += 1
      }

      if (filteredCount > 0) {
        logger.warn('Filtered invalid generated images', {
          uniqueModelId: request.uniqueModelId,
          providerId: sdkConfig.providerId,
          modelId: sdkConfig.modelId,
          filteredCount
        })
      }
      if (dataUrls.length === 0) {
        signal?.throwIfAborted()
        throw new ImageResponseContractError(
          t('ai.image.error.empty_response', { provider: sdkConfig.providerId, model: sdkConfig.modelId })
        )
      }
      const fileManager = application.get('FileManager')
      const files = await Promise.all(
        dataUrls.map((data) =>
          fileManager.createInternalEntry({ source: 'base64', data, cleanupPolicy: request.cleanupPolicy })
        )
      )

      return { files }
    })
  }

  /**
   * Run an async custom-provider image generation through the job system. The
   * handler owns submit/poll/download/persist; here we enqueue, bridge the
   * existing IPC abort signal to job cancellation, and await the terminal
   * snapshot. Input images / mask are persisted as FileEntries up front and
   * referenced by id so the payload stays small.
   *
   * The `await handle.finished` below is the job's ONLY consumer — which is why
   * the handler declares `recovery: 'abandon'`: a job resumed after a restart
   * would have nobody to hand its result to. See the handler's doc comment for
   * what it would take to make results restart-durable.
   */
  private async generateImageViaJob(
    request: AsInProcess<AiImageRequest>,
    structured: SplitImageParams['structured'],
    providerParams: Record<string, unknown>,
    signal: AbortSignal | undefined,
    source: SourceSnapshot | undefined,
    prefetchedSupport?: ReturnType<typeof providerRegistryService.getImageGenerationSupport>
  ): Promise<AiImageResult> {
    const uniqueModelId = request.uniqueModelId
    if (!uniqueModelId) throw new Error('generateImageViaJob requires a uniqueModelId')

    const fileManager = application.get('FileManager')
    const jobManager = application.get('JobManager')

    const createdEntryIds: string[] = []
    const persistInputImage = async (value: string): Promise<string> => {
      const entry = await fileManager.createInternalEntry(imageInputEntryParams(value))
      createdEntryIds.push(entry.id)
      return entry.id
    }

    let handle: JobHandle
    try {
      // allSettled (not all) so every create resolves before we decide: a partial
      // failure still leaves `createdEntryIds` complete for the catch to clean up.
      const settled = await Promise.allSettled((request.inputImages ?? []).map(persistInputImage))
      const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')
      if (rejected) throw rejected.reason
      const inputFileIds = settled.length ? settled.map((r) => (r as PromiseFulfilledResult<string>).value) : undefined
      const maskFileId = request.mask ? await persistInputImage(request.mask) : undefined
      const requestSize = resolveImageRequestSize(structured.size)

      // Per-model transport routing, derived from the registry (main hosts it) —
      // NOT laundered through paramValues. Carried in the payload so the handler
      // reaches the right endpoint / response family without re-resolving it.
      const { modelId } = parseUniqueModelId(uniqueModelId)
      const mode = request.mode ?? 'generate'
      const vendorTransport = prefetchedSupport?.modes?.[mode]?.vendorTransport
      const modelDescriptor = vendorTransport?.endpoint
        ? { id: modelId, endpoint: vendorTransport.endpoint, isSync: vendorTransport.isSync, mode }
        : undefined

      const payload: ImageGenerationJobPayload = {
        uniqueModelId,
        prompt: request.prompt,
        n: structured.n ?? 1,
        ...(requestSize !== undefined && { size: requestSize }),
        ...(structured.aspectRatio && { aspectRatio: structured.aspectRatio }),
        seed: structured.seed,
        ...(inputFileIds && { inputFileIds }),
        ...(maskFileId && { maskFileId }),
        ...(modelDescriptor && { modelDescriptor }),
        ...(request.requestTimeoutMs && { requestTimeoutMs: request.requestTimeoutMs }),
        ...(source && { source }),
        providerParams,
        cleanupPolicy: request.cleanupPolicy
      }
      // Image generation owns the resource contract for its scratch inputs:
      // their ids live in `job.input` JSON, which the file cleanup anti-join
      // cannot see. Persist the job and its file refs in one transaction so a
      // queued/running job never observes an input reclaimed as unreferenced.
      handle = application.get('DbService').withWriteTx((tx) => {
        const jobHandle = jobManager.enqueueTx(tx, 'image-generation.generate', payload)
        jobService.addFileRefsTx(tx, [
          ...(inputFileIds ?? []).map((fileEntryId) => ({
            fileEntryId,
            sourceId: jobHandle.id,
            role: 'input' as const
          })),
          ...(maskFileId ? [{ fileEntryId: maskFileId, sourceId: jobHandle.id, role: 'mask' as const }] : [])
        ])
        return jobHandle
      })
    } catch (error) {
      // Setup failed before the job owns the payload — clean up what we created.
      await deleteImageInputEntries(createdEntryIds)
      throw error
    }

    // Reuse the existing IPC AbortController (ai.image.abort): when it fires,
    // cancel the job (which aborts the handler + remote task).
    const onAbort = () => void jobManager.cancel(handle.id, 'aborted by user').catch(() => {})
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })

    let snapshot: JobSnapshot
    try {
      snapshot = await handle.finished
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }

    if (snapshot.status === 'completed') {
      const output = snapshot.output as ImageGenerationJobOutput | null
      return { files: output?.files ?? [] }
    }
    if (snapshot.status === 'cancelled') {
      throw new DOMException('Image generation aborted', 'AbortError')
    }
    // `||` not `??`: a job can fail with an empty-string error message (a vendor that
    // returns a non-OK response with no body), which would otherwise surface as a
    // message-less `Error` the renderer can't show.
    throw new Error(snapshot.error?.message || 'Image generation failed')
  }

  // ── Embedding ──

  async embedMany(request: AsInProcess<AiEmbedRequest>): Promise<AiEmbedResult> {
    logger.info('embedMany started', { assistantId: request.assistantId, count: request.values.length })
    const signal = request.requestOptions?.signal

    const { sdkConfig, credentialReceipt, provider, model, assistant } = await this.resolveTransportFor(
      request,
      ENDPOINT_TYPE.OPENAI_EMBEDDINGS
    )
    const usageContext = createCaptureContext({
      provider,
      model,
      sdkModelId: sdkConfig.modelId,
      credentialReceipt,
      source: sourceSnapshotForAssistant(assistant),
      messageRef: null
    })

    const retryPolicy = readRetryPolicy()
    const result = await this.withRuntimeActivity('ai:embed-many', () =>
      aiCoreEmbedMany<AppProviderSettingsMap>(sdkConfig.providerId, sdkConfig.providerSettings, {
        model: sdkConfig.modelId,
        values: request.values,
        // Bound batch fan-out to avoid embedding rate limits when retries are enabled.
        ...(retryPolicy.enabled && { maxParallelCalls: EMBEDDING_MAX_PARALLEL_CALLS }),
        // Preserve the SDK's default retry count when the global retry policy is disabled.
        maxRetries: request.requestOptions?.maxRetries ?? (retryPolicy.enabled ? retryPolicy.maxAttempts : 2),
        onProviderCallStart: () => createProviderCallHandler(usageContext()),
        ...(signal ? { abortSignal: signal } : {})
      })
    )

    return { embeddings: result.embeddings, usage: result.usage }
  }

  // ── Reranking ──

  async rerank(request: AsInProcess<AiRerankRequest>): Promise<AiRerankResult> {
    logger.info('rerank started', { assistantId: request.assistantId, count: request.documents.length })
    const signal = request.requestOptions?.signal

    const { sdkConfig, credentialReceipt, provider, model, assistant } = await this.resolveTransportFor(
      request,
      ENDPOINT_TYPE.JINA_RERANK
    )
    const usageContext = createCaptureContext({
      provider,
      model,
      sdkModelId: sdkConfig.modelId,
      credentialReceipt,
      source: sourceSnapshotForAssistant(assistant),
      messageRef: null
    })
    const retryPolicy = readRetryPolicy()
    const callerHeaders = request.requestOptions?.headers
    const headers = callerHeaders
      ? (Object.fromEntries(Object.entries(callerHeaders).filter(([, value]) => value !== undefined)) as Record<
          string,
          string
        >)
      : undefined

    const rerankParams = {
      model: sdkConfig.modelId,
      query: request.query,
      documents: request.documents,
      ...(request.topN !== undefined ? { topN: request.topN } : {}),
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      // ai-retry doesn't support RerankingModelV3 — use the AI SDK's built-in
      // exponential-backoff retry, defaulted from the retry preference. Rerank
      // already defaulted to 0 retries pre-feature, so keep that when disabled.
      maxRetries: request.requestOptions?.maxRetries ?? (retryPolicy.enabled ? retryPolicy.maxAttempts : 0),
      onProviderCallStart: () => createProviderCallHandler(usageContext()),
      ...(signal ? { abortSignal: signal } : {})
    }

    const result = await this.withRuntimeActivity('ai:rerank', () =>
      aiCoreRerank<AppProviderSettingsMap>(sdkConfig.providerId, sdkConfig.providerSettings, rerankParams)
    )

    return {
      ranking: result.ranking.map((item) => ({
        originalIndex: item.originalIndex,
        score: item.score
      }))
    }
  }

  // ── Model listing ──
  async listModels(request: ListModelsRequest): Promise<ListedModels> {
    let providerId = request.providerId
    if (!providerId && request.assistantId) {
      let assistant: Assistant | undefined
      try {
        assistant = assistantDataService.getById(request.assistantId)
      } catch {
        assistant = undefined
      }
      if (assistant?.modelId) {
        providerId = parseUniqueModelId(assistant.modelId).providerId
      }
    }
    if (!providerId) {
      throw new Error('Cannot resolve providerId: not in request and assistant has no model')
    }
    const provider = providerService.getByProviderId(providerId)
    // Registry-sourced providers (login-based, no API model list) return their
    // shipped catalog instead of calling the upstream API. The rest of the pull
    // flow (enrich → reconcile → enable) is unchanged.
    if (provider.modelListSource === 'registry') {
      return {
        models: providerRegistryService.listProviderRegistryModels({
          providerId,
          presetProviderId: provider.presetProviderId ?? null
        })
      }
    }
    const remote = await listModelsFromProvider(provider, undefined, { throwOnError: request.throwOnError })
    let models = remote.models
    if (provider.supplementModelsFromRegistry) {
      const registryModels = providerRegistryService.listProviderRegistryModels({
        providerId,
        presetProviderId: provider.presetProviderId ?? null
      })
      models = mergeProviderModelsWithRegistry(remote.models, registryModels, remote.excludedModelIds)
    }
    return remote.skippedModels ? { models, skippedModels: remote.skippedModels } : { models }
  }

  /** Captures one model configuration for related probes without re-reading changing settings. */
  prepareModelCheck(uniqueModelId: UniqueModelId) {
    // oxlint-disable-next-line no-restricted-globals -- Resolve one request model independently of mutable provider/model settings.
    const resolvedModel = structuredClone(this.getProviderAndModel({ uniqueModelId }))
    const { provider, model } = resolvedModel
    const endpoint = resolveEffectiveEndpoint(provider, model)
    const primaryEndpoint = model.endpointTypes?.[0]
    const chatPrimary = primaryEndpoint != null && endpointImpliedCapability(primaryEndpoint) === undefined
    return {
      uniqueModelId: model.id,
      modelName: model.name,
      isCurrent: () => {
        try {
          return isDeepStrictEqual(this.getProviderAndModel({ uniqueModelId }), resolvedModel)
        } catch (error) {
          if (isDataApiNotFoundError(error)) return false
          throw error
        }
      },
      modelId: resolveWireModelId(model, endpoint.endpointType),
      baseUrl: routeToEndpoint(endpoint.baseUrl).baseURL,
      // Cherry Cloud has no model-list API; availability is the account's entitlement set.
      supportsModelListing: provider.modelListSource !== 'registry' && !isManagedCherryCloudModel(provider.id),
      isExternalCli: isExternalCliProvider(provider),
      supportsChat: model.supportsChat !== false && (chatPrimary || !isNonChatModel(model)),
      listModels: async (signal: AbortSignal) => {
        const { models } = await listModelsFromProvider(
          { ...provider, defaultChatEndpoint: endpoint.endpointType },
          signal,
          { throwOnError: true }
        )
        return models.flatMap((candidate) =>
          candidate.apiModelId === undefined
            ? []
            : [resolveWireModelId({ ...model, apiModelId: candidate.apiModelId }, endpoint.endpointType)]
        )
      },
      checkConversation: (signal: AbortSignal) =>
        this.checkModel({ uniqueModelId, resolvedModel, requestOptions: { signal, maxRetries: 0 } }, { chatOnly: true })
    }
  }

  // ── API validation ──

  /** Dispatches rerank first, then prefers text for chat-primary models over embedding. */
  async checkModel(
    request: AsInProcess<AiRequest> & { timeout?: number; keyId?: string },
    options?: { chatOnly: boolean }
  ): Promise<{ latency: number }> {
    request.requestOptions?.signal?.throwIfAborted()
    const { provider, model } = this.getProviderAndModel(request)
    if (request.keyId) {
      const entry = providerService
        .getApiKeysForRuntime(provider.id, { enabled: true })
        .find((item) => item.id === request.keyId)
      if (!entry) throw new Error('Selected API key is unavailable')
      request = { ...request, apiKeyOverride: entry.key }
    }
    const start = performance.now()
    const timeout = request.timeout ?? 15000

    const primaryEndpoint = model.endpointTypes?.[0]
    const hasChatPrimaryEndpoint = primaryEndpoint != null && endpointImpliedCapability(primaryEndpoint) === undefined

    // AbortController on timeout so the HTTP work cancels too (otherwise tokens keep burning).
    const controller = new AbortController()
    const signal = request.requestOptions?.signal
      ? AbortSignal.any([controller.signal, request.requestOptions.signal])
      : controller.signal
    const timeoutHandle = setTimeout(() => controller.abort(new Error('Check model timeout')), timeout)
    let onAbort: () => void = () => {}
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    const probeRequest = { ...request, requestOptions: { ...request.requestOptions, signal } }
    try {
      let probe: Promise<unknown>
      if (isOllamaProvider(provider) && !options?.chatOnly) {
        probe = probeOllamaModel(provider, model.apiModelId, signal, request.apiKeyOverride)
      } else if (!options?.chatOnly && isRerankModel(model)) {
        probe = this.rerank({ ...probeRequest, query: 'test', documents: ['test'], topN: 1 }).then((result) => {
          if (result.ranking.length === 0) {
            throw new Error('Rerank health check returned empty ranking')
          }
          return result
        })
      } else if (!options?.chatOnly && isEmbeddingModel(model) && !hasChatPrimaryEndpoint) {
        probe = this.embedMany({ ...probeRequest, values: ['test'] })
      } else if (!options?.chatOnly && isGenerateImageModel(model) && !hasChatPrimaryEndpoint) {
        // Image-only models reject /chat/completions with a 400 — probe the image endpoint.
        // Edit-only models (qwen-image-edit / wan2.5-i2i / qwen-mt-image …) serve no
        // `generate` mode: the bare default leaves the job path without a transport
        // descriptor, failing before any provider request. Probe their first declared
        // mode with a tiny inline PNG and the mode's registry defaults instead — the
        // vendor bag must carry required params (qwen-mt-image langs, wanx2.1 function)
        // that main never materializes on its own.
        const imageSupport = providerRegistryService.getImageGenerationSupport(
          provider.id,
          model.apiModelId ?? model.id
        )
        const editOnly = imageSupport != null && !('generate' in imageSupport.modes)
        const probeMode: ImageGenerationMode = editOnly
          ? (EDIT_ONLY_PROBE_FALLBACK_MODES.find((mode) => mode in imageSupport.modes) ?? 'edit')
          : 'generate'
        const probeSupports = imageSupport?.modes?.[probeMode]?.supports
        const probeParams: ParamValues = {}
        for (const [key, spec] of Object.entries(probeSupports ?? {})) {
          if (spec && typeof spec === 'object' && 'default' in spec && spec.default !== undefined) {
            probeParams[key] = spec.default
          }
        }
        const gatedProbeParams = this.#applySeedream5xGate(probeParams, model, provider)
        const transportProviderId = provider.presetProviderId ?? provider.id
        if (request.uniqueModelId && hasImageTransport(transportProviderId, model.apiModelId ?? model.id)) {
          // Transport models run their submit/poll loop on the job system, whose
          // handler re-selects a serving key — dropping the health check's
          // `apiKeyOverride` and possibly probing a different rotated credential
          // than the one being reported. A check needs no restart survival, so
          // probe inline: one submit (accepted = credential + endpoint + model OK)
          // with the caller's key, no job row, no result download.
          const vendorTransport = imageSupport?.modes?.[probeMode]?.vendorTransport
          probe = (async () => {
            const resolvedEndpoint = resolveEffectiveEndpoint(provider, model, undefined, 'image')
            const { config } = await resolveProviderAiSdkConfig(provider, model, {
              apiKeyOverride: request.apiKeyOverride,
              resolvedEndpoint
            })
            const wireModelId = resolveWireModelId(model, resolvedEndpoint.endpointType)
            const transport = resolveImageTransport(config.providerId, wireModelId, config.providerSettings)
            if (!transport) {
              throw new Error(`Image health check: no transport for '${config.providerId}' (model '${wireModelId}')`)
            }
            const { taskId } = await transport.submit({
              modelId: wireModelId,
              prompt: 'a red circle',
              n: 1,
              size: undefined,
              seed: undefined,
              files: editOnly ? [{ type: 'file', mediaType: 'image/png', data: PROBE_INPUT_IMAGE_BASE64 }] : undefined,
              mask: undefined,
              modelDescriptor: vendorTransport
                ? {
                    id: wireModelId,
                    endpoint: vendorTransport.endpoint,
                    isSync: vendorTransport.isSync,
                    mode: probeMode
                  }
                : undefined,
              providerParams: gatedProbeParams,
              signal
            })
            // A successful submission proves connectivity; cancel to avoid a full probe generation.
            if (taskId && transport.cancel) {
              await transport.cancel(taskId).catch(() => undefined)
            }
          })()
        } else {
          probe = this.generateImage({
            ...probeRequest,
            // Health checks are single-shot: never spend billable retries on a probe.
            requestOptions: { ...probeRequest.requestOptions, maxRetries: 0 },
            prompt: 'a red circle',
            ...(editOnly && { mode: probeMode, inputImages: [PROBE_INPUT_IMAGE_DATA_URL] }),
            paramValues: gatedProbeParams,
            cleanupPolicy: 'delete_when_unreferenced'
          })
        }
      } else {
        /**
         * @quirk custom-chat-probe-omit-reasoning-effort: Omit reasoningEffort on unregistered Chat Completions health probes
         * @why Some custom OpenAI-compatible servers reject explicit reasoning_effort='none' even though default-effort generation succeeds
         * @revisit If OpenAI-compatible servers universally accept or ignore reasoning_effort='none'
         */
        const endpointType = resolveEffectiveEndpoint(provider, model).endpointType
        const useServerReasoningDefault =
          (endpointType === undefined || endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) &&
          (provider.presetProviderId === undefined ||
            !providerRegistryService.isRegistryProvider(provider.presetProviderId))
        const textRequest = {
          ...probeRequest,
          // A health check has no topic; each probe is its own conversation.
          conversation: { id: `check:${randomUUID()}`, singleShot: true },
          system: 'test',
          prompt: 'hi',
          reasoningEffort: useServerReasoningDefault ? undefined : ('none' as const)
        }
        probe = model.supportsStreaming
          ? this.generateTextWithMode(textRequest, [], 'stream')
          : this.generateText(textRequest)
      }

      await Promise.race([probe, aborted])
      signal.throwIfAborted()
      return { latency: performance.now() - start }
    } finally {
      clearTimeout(timeoutHandle)
      signal.removeEventListener('abort', onAbort)
      controller.abort()
    }
  }

  // ── Shared agent parameter resolution ──

  /** Transport resolution shared by every modality: provider, model, credential, wire model id. */
  private async resolveTransportFor(request: AsInProcess<AiRequest>, endpointType?: EndpointType) {
    const { provider, model, assistant } = this.getProviderAndModel(request)
    const { sdkConfig, credentialReceipt } = await resolveSdkConfig(
      provider,
      model,
      resolveModalityEndpoint(provider, model, endpointType),
      request.apiKeyOverride
    )
    applyHttpTrace(sdkConfig.providerSettings, { modelName: model.name ?? model.id })
    return { provider, model, assistant, sdkConfig, credentialReceipt }
  }

  /**
   * Routes a model selection that has a registered router to the real models the turn tries; undefined for any
   * other model. Caller-owned requests (the gateway) keep their model.
   */
  private async routeTurn(
    request: AsInProcess<AiChatRequest>,
    content: { messages: ReadonlyArray<unknown> | undefined; prompt?: string; system?: string }
  ): Promise<ModelTurnRoute | undefined> {
    if (request.resolvedModel || request.contextOwner === 'caller') return undefined
    const requestedRouter = request.uniqueModelId ? modelRouterRegistry.get(request.uniqueModelId) : undefined
    if (request.uniqueModelId && !requestedRouter) return undefined
    let assistant: Assistant | undefined
    try {
      assistant = request.assistantId ? assistantDataService.getById(request.assistantId) : undefined
    } catch {
      assistant = undefined
    }
    const router = requestedRouter ?? (assistant?.modelId ? modelRouterRegistry.get(assistant.modelId) : undefined)
    if (!router) return undefined

    const settings = assistant?.settings
    // Tools the user turned on for this turn; built-in helpers alone do not make a turn an agent turn.
    const usesTools =
      !request.disableTools &&
      Boolean(
        request.mcpToolIds?.length ||
        request.knowledgeBaseIds?.length ||
        assistant?.knowledgeBaseIds.length ||
        settings?.enableWebSearch ||
        settings?.enableGenerateImage ||
        (assistant && offersMcpServers(assistant))
      )
    return router.route({
      conversationId: request.conversation.topicId ?? request.conversation.id,
      agent: request.tokenUsageSource === 'agent',
      content: measureTurnMessages(content.messages, content.prompt, content.system ?? assistant?.prompt),
      usesTools,
      reasoningEffort: request.reasoningEffort ?? settings?.reasoning_effort,
      maxOutputTokens:
        request.callOverrides?.maxOutputTokens ?? (settings?.enableMaxTokens ? settings.maxTokens : undefined)
    })
  }

  private async buildAgentParamsFor(
    request: AsInProcessChat<AiChatRequest> &
      Pick<AiStreamRequest, 'messageId' | 'messages' | 'retainedContext'> &
      Pick<AiGenerateRequest, 'system'>,
    signal: AbortSignal | undefined,
    extraFeatures: readonly RequestFeature[] = [],
    getRepairUsagePlugins?: () => AiPlugin[],
    promptProgressSink?: PromptProgressSink
  ) {
    const { provider, model, assistant } = this.getProviderAndModel(request)
    if (model.supportsChat === false) {
      throw new NoSuchModelError({ modelId: getRawModelId(model), modelType: 'languageModel' })
    }
    const built = await buildAgentParams({
      traceContext: request.usageContext?.traceContext,
      providerExchangeAttempt: request.usageContext?.providerExchangeAttempt,
      request,
      signal,
      provider,
      model,
      assistant,
      extraFeatures,
      getRepairUsagePlugins,
      promptProgressSink,
      compactionSink: request.compactionSink
    })
    return { ...built, provider, model, assistant }
  }

  // ── Token usage tracking ──

  private trackUsage(
    model: Model,
    usage?: { inputTokens?: number; outputTokens?: number },
    source: TokenUsageSource = 'chat'
  ): void {
    if (!usage || !model.providerId || !model.apiModelId) return
    const inputTokens = usage.inputTokens ?? 0
    const outputTokens = usage.outputTokens ?? 0

    try {
      const analyticsService = application.get('AnalyticsService')
      analyticsService.trackTokenUsage({
        provider: model.providerId,
        model: model.apiModelId ?? model.id,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        source
      })
    } catch {
      // AnalyticsService may not be activated (data collection disabled)
    }
  }

  /** Priority: explicit `uniqueModelId` > `assistant.modelId`. */
  private getProviderAndModel(request: AsInProcess<AiRequest>) {
    if (request.resolvedModel) return { ...request.resolvedModel, assistant: undefined }
    let assistant: Assistant | undefined
    if (request.assistantId) {
      try {
        assistant = assistantDataService.getById(request.assistantId)
      } catch {
        assistant = undefined
      }
    }

    let providerId: string | undefined
    let modelId: string | undefined
    if (request.uniqueModelId) {
      const parsed = parseUniqueModelId(request.uniqueModelId)
      providerId = parsed.providerId
      modelId = parsed.modelId
    } else if (assistant?.modelId) {
      const parsed = parseUniqueModelId(assistant.modelId)
      providerId = parsed.providerId
      modelId = parsed.modelId
    }
    if (!providerId) throw new Error('Cannot resolve providerId: not in request and assistant has no model')
    if (!modelId) throw new Error('Cannot resolve modelId: not in request and assistant has no model')

    const provider = providerService.getByProviderId(providerId)
    const model = modelService.getByKey(providerId, modelId)

    return { provider, model, assistant }
  }
}
