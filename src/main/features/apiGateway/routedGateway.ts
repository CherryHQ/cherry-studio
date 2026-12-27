/**
 * Routes Agent gateway requests addressed to a model with a registered router (Claude Code over HTTP). Each Agent
 * step starts on the routed real model; when it fails before its first content with an error the policy moves on
 * from, the step is prepared again for the next model, because the converted request, provider options and output
 * limit are per model. Pi routes in its own model binding and passes its attempt in `AgentGatewayContext.routingAttempt`.
 */
import type { MessageParam } from '@anthropic-ai/sdk/resources/messages'

import { loggerService } from '@logger'
import { measureTurnBody, type ModelRouter, type RoutingAttempt, modelRouterRegistry } from '@main/ai/routing'

import { readClaudeCodeReplay } from './claudeCodeReplay'
import { type GatewayIncoming, type MessageConfig, readGatewayRequest } from './gatewayRequest'
import { gatewayAddressForUniqueModelId } from './utils/models'

const logger = loggerService.withContext('GatewayRoutedRouting')

/** A failure before the first content that the next routed model answers instead. */
export class AttemptSwitchError extends Error {
  constructor(readonly failure: unknown) {
    super('Routed model attempt failed before its first content', { cause: failure })
    this.name = 'AttemptSwitchError'
  }
}

/**
 * Whether a Claude Code step continues tool calls pinned to the model that started them. Such a step is not
 * planned: the gateway's replay resolution sends it to that model, even when routing is off or has no candidate.
 */
function continuesPinnedToolCall(config: MessageConfig, incoming: GatewayIncoming, agentSessionId: string): boolean {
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

async function planRoute(
  router: ModelRouter,
  incoming: GatewayIncoming,
  agentSessionId: string,
  params: Record<string, unknown>
) {
  return router.route({
    conversationId: router.agentConversationId(agentSessionId),
    agent: true,
    content: measureTurnBody(params),
    usesTools: Array.isArray(params.tools) && params.tools.length > 0,
    reasoningEffort: incoming.reasoning.success ? incoming.reasoning.data : undefined,
    maxOutputTokens: requestedOutputTokens(params)
  })
}

/**
 * Runs `start` once for a request that does not address a routed model, with the attempt an in-process Agent passed.
 * For an Agent session addressing a routed model, runs it for each routed model in turn until one starts answering
 * or fails in a way that must not move on. `toPlanError` shapes a routing failure for the caller's transport.
 */
export async function runRoutedAttempts<T>(
  config: MessageConfig,
  start: (config: MessageConfig, attempt?: RoutingAttempt, incoming?: GatewayIncoming) => Promise<T>,
  toPlanError: (error: unknown) => unknown = (error) => error
): Promise<T> {
  let incoming: GatewayIncoming
  try {
    incoming = readGatewayRequest(config)
  } catch (error) {
    throw toPlanError(error)
  }
  // Only internal Agent sessions route a model that has a registered router; other clients keep the model they name.
  const router =
    incoming.isInternalRequest && incoming.agentSessionId
      ? modelRouterRegistry.getByGatewayAddress(incoming.modelString)
      : undefined
  if (!router || !incoming.agentSessionId) {
    return start(config, config.agentContext?.routingAttempt, incoming)
  }
  if (continuesPinnedToolCall(config, incoming, incoming.agentSessionId)) {
    return start(config, config.agentContext?.routingAttempt, incoming)
  }

  const params = incoming.params as Record<string, unknown>
  let route
  try {
    route = await planRoute(router, incoming, incoming.agentSessionId, params)
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    // A failed availability refresh is transient; routing being off or unmatched is not.
    throw toPlanError(Object.assign(failure, { status: failure.cause === undefined ? 400 : 503 }))
  }

  const attemptModelIds = [route.uniqueModelId, ...route.fallbackModelIds]
  const addresses = attemptModelIds.map(gatewayAddressForUniqueModelId)
  for (const [index, address] of addresses.entries()) {
    const last = index === addresses.length - 1
    try {
      return await start(
        { ...config, modelString: address },
        {
          canSwitch: (failure, modelAddress) =>
            !last && modelAddress === address && !config.signal?.aborted && route.shouldSwitchModel(failure),
          started: (modelAddress) => {
            const matchedIndex = addresses.indexOf(modelAddress)
            if (matchedIndex >= 0) route.commit(attemptModelIds[matchedIndex])
          }
        },
        { ...incoming, modelString: address }
      )
    } catch (error) {
      if (!(error instanceof AttemptSwitchError)) throw error
      logger.info('Routed gateway attempt moves an Agent step to the next model', {
        agentSessionId: incoming.agentSessionId,
        failedModel: address,
        nextModel: addresses[index + 1]
      })
    }
  }
  // The last attempt never switches, so the loop always returns or throws.
  throw new Error('Routed model ran out of attempts')
}
