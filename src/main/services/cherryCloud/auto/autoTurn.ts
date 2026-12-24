/**
 * Routes one Cherry Cloud Auto turn: reads the policy, picks the real models to try, and remembers the model
 * that answered for the conversation's next turn.
 */
import { wrapLanguageModel } from 'ai'

import { application } from '@application'
import { boundAnthropicDefaultMaxOutputTokens } from '@main/ai/contextBuild/resolveOutputReservation'
import { ModelUnavailableError } from '@main/ai/provider/cherryCloud'
import type { ModelTurnRoute, TurnRoutingContext } from '@main/ai/routing'
import { modelService } from '@main/data/services/ModelService'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { createUniqueModelId, ENDPOINT_TYPE, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { CherryCloudAutoProfile } from '@shared/ipc/schemas/cherryCloud'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { autoChoiceStore } from './choiceStore'
import { createAutoFirstContentGate, shouldAutoFallBack } from './fallback'
import { type AutoModelSpec, type AutoReasoning, buildAutoTurnPlan, nextAutoChoice } from './turnPlan'

const SUPPORTED_ENDPOINTS: ReadonlySet<string> = new Set([
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
])

function reasoningNeed(effort: ReasoningEffortOption | undefined): AutoReasoning {
  if (effort === undefined || effort === 'default' || effort === 'auto') return null
  return effort === 'none' ? 'avoid' : 'required'
}

function profileFor(input: TurnRoutingContext): CherryCloudAutoProfile {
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
export async function routeCherryCloudAutoTurn(input: TurnRoutingContext): Promise<ModelTurnRoute> {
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
