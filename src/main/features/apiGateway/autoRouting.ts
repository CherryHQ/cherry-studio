/**
 * Routes Agent gateway requests addressed to Cherry Cloud Auto (Claude Code over HTTP). Each Agent step starts on
 * the routed real model; when it fails before its first content with an error the policy moves on from, the step
 * is prepared again for the next model, because the converted request, provider options and output limit are
 * per model. Pi routes in its own model binding and passes its attempt in `AgentGatewayContext.autoAttempt`.
 */
import type { MessageParam } from '@anthropic-ai/sdk/resources/messages'

import { loggerService } from '@logger'
import {
  type AutoAttempt,
  autoAgentConversationId,
  isCherryCloudAutoAddress,
  measureAutoTurnBody,
  routeCherryCloudAutoTurn
} from '@main/ai/cherryCloudAuto/autoTurn'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { createUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import { formatGatewayModelId } from '@shared/utils/apiGateway'

import { readClaudeCodeReplay } from './claudeCodeReplay'
import { type MessageConfig, readGatewayRequest } from './gatewayRequest'

const logger = loggerService.withContext('GatewayAutoRouting')

const CLOUD_ADDRESS_PREFIX = `${CHERRY_CLOUD_PROVIDER_ID}:`

/** A failure before the first content that the next Auto model answers instead. */
export class AutoAttemptSwitch extends Error {
  constructor(readonly failure: unknown) {
    super('Cherry Cloud Auto attempt failed before its first content', { cause: failure })
    this.name = 'AutoAttemptSwitch'
  }
}

function toAddress(uniqueModelId: UniqueModelId): string {
  return formatGatewayModelId(CHERRY_CLOUD_PROVIDER_ID, parseUniqueModelId(uniqueModelId).modelId)
}

/**
 * Whether a Claude Code step continues tool calls pinned to the model that started them. Such a step is not
 * planned: the gateway's replay resolution sends it to that model, even when Auto is off or has no candidate.
 */
function continuesPinnedToolCall(
  config: MessageConfig,
  incoming: ReturnType<typeof readGatewayRequest>,
  agentSessionId: string
): boolean {
  // The same requests `prepareGatewayMessage` reads Claude Code replay for.
  if (!incoming.isInternalAnthropicAgentRequest || incoming.outputFormat !== 'anthropic' || config.agentContext) {
    return false
  }
  try {
    // Plain reasoning counts as pinned too, since the routed model is not known yet.
    const { messages } = incoming.params as { messages: MessageParam[] }
    return !!readClaudeCodeReplay(agentSessionId, messages).continuation
  } catch {
    // An ambiguous history fails the same way in the gateway's own replay resolution.
    return true
  }
}

function requestedOutputTokens(params: Record<string, unknown>): number | undefined {
  const generationConfig = params.generationConfig as Record<string, unknown> | undefined
  const value =
    params.max_tokens ?? params.max_completion_tokens ?? params.max_output_tokens ?? generationConfig?.maxOutputTokens
  return typeof value === 'number' && value > 0 ? value : undefined
}

/**
 * Runs `start` once for a request that does not name Auto, with the attempt an in-process Agent passed. For an
 * Agent session's Auto request, runs it for each routed model in turn until one starts answering or fails in a
 * way that must not move on. `toPlanError` shapes a routing failure for the caller's transport.
 */
export async function runGatewayAutoAttempts<T>(
  config: MessageConfig,
  start: (config: MessageConfig, attempt?: AutoAttempt) => Promise<T>,
  toPlanError: (error: unknown) => unknown = (error) => error
): Promise<T> {
  const incoming = readGatewayRequest(config)
  // Only Agent sessions route Auto; other gateway clients keep the model they name.
  if (!isCherryCloudAutoAddress(incoming.modelString) || !incoming.isInternalRequest || !incoming.agentSessionId) {
    return start(config, config.agentContext?.autoAttempt)
  }
  if (continuesPinnedToolCall(config, incoming, incoming.agentSessionId)) return start(config)

  const params = incoming.params as Record<string, unknown>
  let route
  try {
    route = await routeCherryCloudAutoTurn({
      conversationId: autoAgentConversationId(incoming.agentSessionId),
      agent: true,
      content: measureAutoTurnBody(params),
      usesTools: Array.isArray(params.tools) && params.tools.length > 0,
      reasoningEffort: incoming.reasoning.success ? incoming.reasoning.data : undefined,
      maxOutputTokens: requestedOutputTokens(params)
    })
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    // A failed availability refresh is transient; Auto being off or unmatched is not.
    throw toPlanError(Object.assign(failure, { status: failure.cause === undefined ? 400 : 503 }))
  }

  const addresses = [route.uniqueModelId, ...route.fallbackModelIds].map(toAddress)
  for (const [index, address] of addresses.entries()) {
    const last = index === addresses.length - 1
    try {
      return await start(
        { ...config, modelString: address },
        {
          canSwitch: (failure, modelAddress) =>
            !last && modelAddress === address && !config.signal?.aborted && route.shouldSwitchModel(failure),
          started: (modelAddress) => {
            if (!modelAddress.startsWith(CLOUD_ADDRESS_PREFIX)) return
            route.commit(createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, modelAddress.slice(CLOUD_ADDRESS_PREFIX.length)))
          }
        }
      )
    } catch (error) {
      if (!(error instanceof AutoAttemptSwitch)) throw error
      logger.info('Cherry Cloud Auto moves an Agent step to the next model', {
        agentSessionId: incoming.agentSessionId,
        failedModel: address,
        nextModel: addresses[index + 1]
      })
    }
  }
  // The last attempt never switches, so the loop always returns or throws.
  throw new Error('Cherry Cloud Auto ran out of attempts')
}
