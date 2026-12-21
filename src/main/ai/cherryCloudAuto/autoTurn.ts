/**
 * Routes one Cherry Cloud Auto turn: reads the policy, picks the real models to try, and remembers the model
 * that answered for the conversation's next turn.
 */
import type { LanguageModelV3 } from '@ai-sdk/provider'
import { wrapLanguageModel } from 'ai'

import { application } from '@application'
import { boundAnthropicDefaultMaxOutputTokens } from '@main/ai/contextBuild/resolveOutputReservation'
import { ModelUnavailableError } from '@main/ai/provider/cherryCloud'
import type { CreateRetryableWrapOptions, RetryPolicy } from '@main/ai/runtime/aiSdk'
import { tokenxTokenizer } from '@main/ai/tokens/textTokenizer'
import { modelService } from '@main/data/services/ModelService'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { createUniqueModelId, ENDPOINT_TYPE, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { CherryCloudAutoProfile } from '@shared/ipc/schemas/cherryCloud'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { autoChoiceStore } from './choiceStore'
import { createAutoFirstContentGate, shouldAutoFallBack } from './fallback'
import { type AutoModelSpec, type AutoReasoning, buildAutoTurnPlan, nextAutoChoice } from './turnPlan'

/** The virtual model a user selects for Auto; it never reaches the Cloud API. */
export const CHERRY_CLOUD_AUTO_MODEL_ID = createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, 'auto')

const SUPPORTED_ENDPOINTS: ReadonlySet<string> = new Set([
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
])

export interface AutoTurnInput {
  conversationId: string
  /** `agent` for agent turns; otherwise derived from whether the turn runs tools. */
  agent: boolean
  /** UI messages or model messages, as the request carries them. */
  messages: ReadonlyArray<unknown> | undefined
  prompt: string | undefined
  /** The system prompt the request sends, or the assistant's own prompt when it sends none. */
  system: string | undefined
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
  const messages = input.messages ?? []
  const parts = messages.flatMap(partsOf)
  const plan = buildAutoTurnPlan(
    policy,
    {
      profile: profileFor(input),
      sendsImages: parts.some(isImagePart),
      // Other attachments go as text when a model cannot read them natively, so they add no hard need.
      sendsFiles: false,
      usesTools: input.usesTools,
      reasoning: reasoningNeed(input.reasoningEffort),
      inputTokens:
        parts.reduce((total, part) => total + partTokens(part), 0) +
        tokenxTokenizer.count(input.prompt ?? '') +
        tokenxTokenizer.count(input.system ?? ''),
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
  return {
    uniqueModelId: first,
    fallbackModelIds: rest,
    shouldSwitchModel: (error) => answered === null && shouldAutoFallBack(policy, error),
    answeredModelId: () => answered,
    wrapAttempt: (model, uniqueModelId) =>
      wrapLanguageModel({
        model,
        middleware: createAutoFirstContentGate(() => {
          answered ??= uniqueModelId
          autoChoiceStore.set(
            identity,
            input.conversationId,
            nextAutoChoice(policy, plan, parseUniqueModelId(uniqueModelId).modelId)
          )
        })
      })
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
