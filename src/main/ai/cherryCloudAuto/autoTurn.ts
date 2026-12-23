/**
 * Routes one Cherry Cloud Auto turn: reads the policy, picks the real models to try, and remembers the model
 * that answered for the conversation's next turn.
 */
import type { LanguageModelV3 } from '@ai-sdk/provider'
import { type UIMessageChunk, wrapLanguageModel } from 'ai'

import { application } from '@application'
import { boundAnthropicDefaultMaxOutputTokens } from '@main/ai/contextBuild/resolveOutputReservation'
import { ModelUnavailableError } from '@main/ai/provider/cherryCloud'
import type { CreateRetryableWrapOptions, RetryPolicy } from '@main/ai/runtime/aiSdk'
import { tokenxTokenizer } from '@main/ai/tokens/textTokenizer'
import { modelService } from '@main/data/services/ModelService'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import type { ModelSnapshot } from '@shared/data/types/message'
import { createUniqueModelId, ENDPOINT_TYPE, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { CherryCloudAutoProfile } from '@shared/ipc/schemas/cherryCloud'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { stripClaudeContextMarker } from '@shared/utils/model'

import { autoChoiceStore } from './choiceStore'
import { createAutoFirstContentGate, shouldAutoFallBack } from './fallback'
import { type AutoModelSpec, type AutoReasoning, buildAutoTurnPlan, nextAutoChoice } from './turnPlan'

const AUTO_GATEWAY_ADDRESS = formatGatewayModelId(CHERRY_CLOUD_PROVIDER_ID, 'auto')

/** Whether a gateway address (`providerId:apiModelId`, optionally with Claude Code's context marker) names Auto. */
export function isCherryCloudAutoAddress(address: string): boolean {
  return stripClaudeContextMarker(address) === AUTO_GATEWAY_ADDRESS
}

/** The stickiness key of an Agent session, kept apart from chat topic ids. */
export function autoAgentConversationId(agentSessionId: string): string {
  return `agent-session:${agentSessionId}`
}

const IMAGE_NODE_TYPES = new Set(['image', 'image_url', 'input_image'])
// Inline media payloads: Anthropic/Gemini/Pi `data`, OpenAI `file_data`; a data URL counts under any key.
const MEDIA_PAYLOAD_KEYS = new Set(['data', 'file_data'])
const MEDIA_STRING_MIN_LENGTH = 1_000
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

const SUPPORTED_ENDPOINTS: ReadonlySet<string> = new Set([
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
])

/** How one transport attempt reports to Cherry Cloud Auto. */
export interface AutoAttempt {
  /**
   * Whether a failure before the first content moves to the next model. `modelAddress` is the gateway address the
   * attempt actually called, which a pinned tool continuation can make differ from the routed one.
   */
  canSwitch(failure: unknown, modelAddress: string): boolean
  /** Records the model that started answering. */
  started(modelAddress: string): void
}

/** The size and media of what a turn sends, as far as routing needs it. */
export interface AutoTurnContent {
  /** Estimated input tokens. */
  inputTokens: number
  sendsImages: boolean
}

export interface AutoTurnInput {
  /** Keys the conversation's stickiness; distinct namespaces must not collide. */
  conversationId: string
  /** `agent` for agent turns; otherwise derived from whether the turn runs tools. */
  agent: boolean
  content: AutoTurnContent
  usesTools: boolean
  reasoningEffort: ReasoningEffortOption | undefined
  maxOutputTokens: number | undefined
}

export interface AutoTurnRoute {
  /** The model the turn starts on. */
  uniqueModelId: UniqueModelId
  /** The later attempts, in order. */
  fallbackModelIds: UniqueModelId[]
  /** Whether a failed attempt may move to the next model: only under the policy, before the turn's first content. */
  shouldSwitchModel: (error: unknown) => boolean
  /** The model that produced the turn's first content, which every later step of the turn stays on. */
  answeredModelId: () => UniqueModelId | null
  /** Records the model that answered as the conversation's Auto choice. */
  commit: (uniqueModelId: UniqueModelId) => void
  /** Locks an attempt at its first content and records it as the conversation's Auto choice. */
  wrapAttempt: (model: LanguageModelV3, uniqueModelId: UniqueModelId) => LanguageModelV3
}

interface MessagePart {
  type?: unknown
  text?: unknown
  mediaType?: unknown
  input?: unknown
  output?: unknown
}

function partsOf(message: unknown): MessagePart[] {
  const { parts, content } = (message ?? {}) as { parts?: unknown; content?: unknown }
  if (Array.isArray(parts)) return parts as MessagePart[]
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? (content as MessagePart[]) : []
}

function isImagePart(part: MessagePart): boolean {
  return part.type === 'image' || (part.type === 'file' && String(part.mediaType).startsWith('image/'))
}

// Media bytes are left out: they would score as text and are bounded by the attachment budget anyway.
function partTokens(part: MessagePart): number {
  if (typeof part.text === 'string') return tokenxTokenizer.count(part.text)
  const payload = [part.input, part.output].filter((value) => value !== undefined)
  return payload.length ? tokenxTokenizer.count(JSON.stringify(payload)) : 0
}

/** Measures UI or model messages plus an optional prompt, leaving media bytes out. */
export function measureAutoTurnMessages(
  messages: ReadonlyArray<unknown> | undefined,
  prompt: string | undefined,
  system: string | undefined
): AutoTurnContent {
  const parts = (messages ?? []).flatMap(partsOf)
  return {
    inputTokens:
      parts.reduce((total, part) => total + partTokens(part), 0) +
      tokenxTokenizer.count(prompt ?? '') +
      tokenxTokenizer.count(system ?? ''),
    sendsImages: parts.some(isImagePart)
  }
}

function isImageNode(node: Record<string, unknown>): boolean {
  if (typeof node.type === 'string' && IMAGE_NODE_TYPES.has(node.type)) return true
  // Gemini inline data carries no type, only a MIME type.
  return typeof node.mimeType === 'string' && node.mimeType.startsWith('image/')
}

/**
 * Measures a wire request body or an agent context in any dialect, including system prompt and tool
 * definitions, without media bytes.
 */
export function measureAutoTurnBody(params: unknown): AutoTurnContent {
  let sendsImages = false
  const text = JSON.stringify(params, (key, value: unknown) => {
    if (typeof value === 'string') {
      const media =
        value.startsWith('data:') ||
        (MEDIA_PAYLOAD_KEYS.has(key) && value.length > MEDIA_STRING_MIN_LENGTH && BASE64.test(value))
      return media ? '' : value
    }
    if (value && typeof value === 'object' && !Array.isArray(value) && isImageNode(value as Record<string, unknown>)) {
      sendsImages = true
    }
    return value
  })
  return { inputTokens: tokenxTokenizer.count(text ?? ''), sendsImages }
}

function reasoningNeed(effort: ReasoningEffortOption | undefined): AutoReasoning {
  if (effort === undefined || effort === 'default' || effort === 'auto') return null
  return effort === 'none' ? 'avoid' : 'required'
}

function profileFor(input: AutoTurnInput): CherryCloudAutoProfile {
  return input.agent || input.usesTools ? 'agent' : 'chat'
}

// Anthropic requires `max_tokens`, so a request without a limit still reserves the model's default.
function defaultOutputTokens(model: AutoModelSpec): number | undefined {
  return model.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    ? boundAnthropicDefaultMaxOutputTokens(model)
    : undefined
}

function catalogSpec(modelId: string): AutoModelSpec | null {
  let model
  try {
    model = modelService.getByKey(CHERRY_CLOUD_PROVIDER_ID, modelId)
  } catch {
    return null
  }
  const endpointType = model.endpointTypes?.[0]
  if (!endpointType || !model.contextWindow || !model.maxOutputTokens) return null
  return {
    modelId,
    endpointType,
    capabilities: model.capabilities,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens
  }
}

/**
 * Plans an Auto turn from the current policy. Throws `ModelUnavailableError` when Auto is off for this
 * identity or no model meets the turn's needs.
 */
export async function routeCherryCloudAutoTurn(input: AutoTurnInput): Promise<AutoTurnRoute> {
  const service = application.get('CherryCloudService')
  let sync
  try {
    sync = await service.syncEntitledModelsIfStale()
  } catch (error) {
    throw new ModelUnavailableError('Cherry Cloud model availability could not be refreshed', { cause: error })
  }
  const policy = sync.autoPolicy
  if (!policy) {
    autoChoiceStore.clear()
    throw new ModelUnavailableError('Cherry Cloud Auto is unavailable')
  }

  // A withdrawal ends every remembered choice, even when the policy returns before the next turn.
  const identity = `${service.getCurrentScopeId()}#${service.getAutoPolicyEpoch()}`
  const entitled = new Set<string>(sync.entitledModelIds)
  const plan = buildAutoTurnPlan(
    policy,
    {
      profile: profileFor(input),
      sendsImages: input.content.sendsImages,
      // Other attachments go as text when a model cannot read them natively, so they add no hard need.
      sendsFiles: false,
      usesTools: input.usesTools,
      reasoning: reasoningNeed(input.reasoningEffort),
      inputTokens: input.content.inputTokens,
      maxOutputTokens: input.maxOutputTokens
    },
    {
      supportsEndpoint: (endpointType) => SUPPORTED_ENDPOINTS.has(endpointType),
      isCallable: (modelId) => entitled.has(createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, modelId)),
      resolveFallback: catalogSpec,
      previousChoice: autoChoiceStore.get(identity, input.conversationId),
      defaultOutputTokens
    }
  )
  const [first, ...rest] = plan.attempts.map((modelId) => createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, modelId))
  if (!first) throw new ModelUnavailableError('No Cherry Cloud Auto model meets this request')

  // A tool loop calls the model once per step; the turn's first content locks every later step too.
  let answered: UniqueModelId | null = null
  const commit = (uniqueModelId: UniqueModelId) => {
    answered ??= uniqueModelId
    autoChoiceStore.set(
      identity,
      input.conversationId,
      nextAutoChoice(policy, plan, parseUniqueModelId(uniqueModelId).modelId)
    )
  }
  return {
    uniqueModelId: first,
    fallbackModelIds: rest,
    shouldSwitchModel: (error) => answered === null && shouldAutoFallBack(policy, error),
    answeredModelId: () => answered,
    commit,
    wrapAttempt: (model, uniqueModelId) =>
      wrapLanguageModel({ model, middleware: createAutoFirstContentGate(() => commit(uniqueModelId)) })
  }
}

/** Replaces the user's fallback models with the turn's later attempts; same-model retries keep the user's setting. */
export function autoRetryPolicy(policy: RetryPolicy, route: AutoTurnRoute): RetryPolicy {
  return {
    ...policy,
    enabled: true,
    maxAttempts: policy.enabled ? policy.maxAttempts : 0,
    fallbackModelIds: route.fallbackModelIds
  }
}

/** Retry options that switch models only under the policy and gate every attempt, primary included. */
export function autoRetryOptions(
  route: AutoTurnRoute,
  primaryUniqueModelId: UniqueModelId
): Pick<CreateRetryableWrapOptions, 'shouldRetryError' | 'shouldSwitchModel' | 'wrapAttempt' | 'stickyModelId'> {
  return {
    // An error the policy moves on from goes straight to the next model instead of retrying this one.
    shouldRetryError: (error) => !route.shouldSwitchModel(error),
    shouldSwitchModel: route.shouldSwitchModel,
    wrapAttempt: (model, fallback) => route.wrapAttempt(model, fallback?.uniqueModelId ?? primaryUniqueModelId),
    stickyModelId: () => {
      const answered = route.answeredModelId()
      return answered && answered !== primaryUniqueModelId ? answered : undefined
    }
  }
}

/** The snapshot of the real model an Auto turn answered on, named from the catalog. */
export function autoAnsweredModelSnapshot(uniqueModelId: UniqueModelId): ModelSnapshot {
  const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
  let name = modelId
  try {
    name = modelService.getByKey(providerId, modelId).name || modelId
  } catch {
    // A model that left the catalog keeps its id as its name.
  }
  return { id: modelId, name, provider: providerId }
}

/** Reports the model an Auto turn answered on in the reply's metadata, once its first content arrives. */
export function withAutoAnsweredModel(
  stream: ReadableStream<UIMessageChunk>,
  route: Pick<AutoTurnRoute, 'answeredModelId'>
): ReadableStream<UIMessageChunk> {
  let reported = false
  return stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        controller.enqueue(chunk)
        const answered = reported ? null : route.answeredModelId()
        if (!answered) return
        reported = true
        controller.enqueue({
          type: 'message-metadata',
          messageMetadata: { answeredModel: autoAnsweredModelSnapshot(answered) }
        })
      }
    })
  )
}
