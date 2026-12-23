/**
 * Isolated gateway interceptor for Claude Code's local two-stage XML auto-mode
 * permission classifier (`POST /v1/messages`).
 *
 * Keeps classifier-specific resilience policies (disabling thinking, stripping
 * `stop_sequences` on `openai-responses`, short idle/total budgets, bounded
 * retry/failover, and empty/malformed verdict recovery) out of the generic
 * `prepareGatewayMessage` / `proxyStream` pipeline.
 */

import type { Message, MessageCreateParams } from '@anthropic-ai/sdk/resources/messages'

import { application } from '@application'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { loggerService } from '@logger'
import { resolveEffectiveEndpoint } from '@main/ai/provider/endpoint'
import { ENDPOINT_TYPE, isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

import type { MessageConfig } from './gatewayRequest'
import { processMessage } from './proxyStream'
import { streamInterruptedError } from './streamLifecycle'
import {
  AUTO_MODE_CLASSIFIER_IDLE_TIMEOUT_MS,
  AUTO_MODE_CLASSIFIER_MAX_RETRIES,
  AUTO_MODE_CLASSIFIER_TOTAL_BUDGET_MS,
  type ClaudeAutoModeClassifierInfo,
  detectClaudeAutoModeClassifier,
  finalizeClassifierAnthropicMessage,
  inspectClassifierVerdict
} from './utils/autoModeClassifier'
import { resolveGatewayModelAddress } from './utils/models'

const logger = loggerService.withContext('ClaudeAutoModeClassifier')
const MIN_RETRY_REMAINING_BUDGET_MS = 3_000

/**
 * Intercept a trusted internal Anthropic `/v1/messages` request when it matches
 * Claude Code's local auto-mode classifier envelope. Returns `undefined` for all
 * other requests so they run through `processMessage` untouched.
 */
export function processClaudeAutoModeClassifierRequest(
  config: MessageConfig,
  release?: () => void
): Promise<Response> | undefined {
  const inputFormat = config.inputFormat ?? 'anthropic'
  const outputFormat = config.outputFormat ?? 'anthropic'
  if (inputFormat !== 'anthropic' || outputFormat !== 'anthropic') return undefined

  const isInternalRequest =
    config.agentContext !== undefined ||
    (config.requestHeaders ? application.get('ApiGatewayService').isInternalRequest(config.requestHeaders) : false)
  if (!isInternalRequest) return undefined

  const params = config.params as MessageCreateParams | undefined
  if (!params || typeof params !== 'object') return undefined

  const isStreaming = config.streaming ?? params.stream === true
  const detected = detectClaudeAutoModeClassifier(params, {
    isInternalAnthropicAgentRequest: true,
    isStreaming
  })
  if (!detected) return undefined

  return executeClassifierRequest(config, params, detected, release)
}

async function prepareAttempt(
  config: MessageConfig,
  params: MessageCreateParams,
  info: ClaudeAutoModeClassifierInfo,
  options: {
    modelString?: string
    signal: AbortSignal
    idleTimeoutMs: number
    maxRetries: number
    allowCallerFallbacks: boolean
  }
): Promise<{
  attemptConfig: MessageConfig
  attemptInfo: ClaudeAutoModeClassifierInfo
  primaryUniqueModelId?: UniqueModelId
  modelAddress: string
}> {
  const modelAddress =
    options.modelString ?? config.modelString ?? (typeof params.model === 'string' ? params.model : '')
  const resolved = modelAddress
    ? await resolveGatewayModelAddress(modelAddress, true).catch(() => undefined)
    : undefined
  const endpointType = resolved
    ? resolveEffectiveEndpoint(config.provider ?? resolved.provider, resolved.model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
        .endpointType
    : undefined

  let attemptParams = params
  let attemptInfo = info
  if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES && params.stop_sequences?.length) {
    // OpenAI Responses rejects `stop_sequences`; strip before entering the generic gateway and emulate locally.
    const { stop_sequences: stripped, ...rest } = params
    attemptParams = rest
    attemptInfo = { ...info, strippedStopSequences: [...stripped] }
  }

  return {
    attemptConfig: {
      ...config,
      params: attemptParams,
      ...(options.modelString ? { modelString: options.modelString } : {}),
      // Disable thinking by default so session-level reasoning headers cannot stall or empty a 60s classifier call.
      reasoningEffortOverride: 'none',
      idleTimeoutMs: options.idleTimeoutMs,
      maxRetries: options.maxRetries,
      allowCallerFallbacks: options.allowCallerFallbacks,
      signal: options.signal
    },
    attemptInfo,
    primaryUniqueModelId: resolved?.uniqueModelId,
    modelAddress
  }
}

async function executeClassifierRequest(
  config: MessageConfig,
  params: MessageCreateParams,
  detected: ClaudeAutoModeClassifierInfo,
  release?: () => void
): Promise<Response> {
  let released = false
  const releaseOnce = release
    ? () => {
        if (released) return
        released = true
        release()
      }
    : undefined

  const startedAt = Date.now()
  const agentSessionId =
    config.agentContext?.agentSessionId ??
    (config.requestHeaders ? application.get('ApiGatewayService').getAgentSessionId(config.requestHeaders) : undefined)
  const budgetController = new AbortController()
  let budgetTimedOut = false
  let budgetTimer: ReturnType<typeof setTimeout> | undefined
  let removeCallerAbortListener: (() => void) | undefined

  const callerSignal = config.signal
  if (callerSignal?.aborted) {
    budgetController.abort()
  } else {
    const abortFromCaller = () => budgetController.abort()
    callerSignal?.addEventListener('abort', abortFromCaller, { once: true })
    removeCallerAbortListener = () => callerSignal?.removeEventListener('abort', abortFromCaller)
    budgetTimer = setTimeout(() => {
      budgetTimedOut = true
      budgetController.abort()
    }, AUTO_MODE_CLASSIFIER_TOTAL_BUDGET_MS)
  }

  const baseLogContext = {
    requestKind: 'auto-mode-classifier' as const,
    classifierStage: detected.stage,
    reasoningDisabled: true,
    ...(agentSessionId ? { agentSessionId } : {})
  }

  let primaryModelAddress = config.modelString ?? (typeof params.model === 'string' ? params.model : '')
  try {
    const firstAttempt = await prepareAttempt(config, params, detected, {
      signal: budgetController.signal,
      idleTimeoutMs: AUTO_MODE_CLASSIFIER_IDLE_TIMEOUT_MS,
      maxRetries: AUTO_MODE_CLASSIFIER_MAX_RETRIES,
      allowCallerFallbacks: true
    })
    primaryModelAddress = firstAttempt.modelAddress

    const firstResponse = await processMessage(firstAttempt.attemptConfig)
    if (budgetTimedOut) throw streamInterruptedError()
    if (callerSignal?.aborted) return firstResponse

    let message = finalizeClassifierAnthropicMessage((await firstResponse.json()) as Message, firstAttempt.attemptInfo)
    let verdict = inspectClassifierVerdict(message, detected.stage)
    let retried = false
    let fallbackModel: string | undefined

    // Empty or unparseable 200 responses cause fail-closed denials in Claude Code; retry once within budget.
    const remainingBudgetMs = AUTO_MODE_CLASSIFIER_TOTAL_BUDGET_MS - (Date.now() - startedAt)
    if (verdict !== 'valid' && !budgetController.signal.aborted && remainingBudgetMs > MIN_RETRY_REMAINING_BUDGET_MS) {
      retried = true
      const candidateFallback = firstAttempt.primaryUniqueModelId
        ? resolveClassifierFallbackModelAddress(firstAttempt.primaryUniqueModelId)
        : undefined
      const retryAttempt = await prepareAttempt(config, params, detected, {
        modelString: candidateFallback,
        signal: budgetController.signal,
        idleTimeoutMs: Math.min(remainingBudgetMs, AUTO_MODE_CLASSIFIER_IDLE_TIMEOUT_MS),
        maxRetries: 0,
        allowCallerFallbacks: false
      })
      fallbackModel = candidateFallback

      logger.warn('Auto-mode classifier returned empty or malformed verdict; retrying', {
        ...baseLogContext,
        modelAddress: primaryModelAddress,
        verdictStatus: verdict,
        durationMs: Date.now() - startedAt,
        retryModelAddress: retryAttempt.modelAddress
      })

      const retryResponse = await processMessage(retryAttempt.attemptConfig)
      if (budgetTimedOut) throw streamInterruptedError()
      if (!callerSignal?.aborted) {
        message = finalizeClassifierAnthropicMessage((await retryResponse.json()) as Message, retryAttempt.attemptInfo)
        verdict = inspectClassifierVerdict(message, detected.stage)
      }
    }

    logger.info('Auto-mode classifier completed', {
      ...baseLogContext,
      modelAddress: primaryModelAddress,
      verdictStatus: verdict,
      retried,
      ...(fallbackModel ? { fallbackModel } : {}),
      durationMs: Date.now() - startedAt
    })

    return new Response(JSON.stringify(message), {
      headers: { 'Content-Type': 'application/json' }
    })
  } catch (error) {
    const errObj = error as { status?: number; statusCode?: number; providerErrorCategory?: string } | undefined
    logger.warn('Auto-mode classifier request failed', {
      ...baseLogContext,
      modelAddress: primaryModelAddress,
      durationMs: Date.now() - startedAt,
      statusCode: errObj?.status ?? errObj?.statusCode,
      providerErrorCategory: errObj?.providerErrorCategory
    })
    throw error
  } finally {
    if (budgetTimer !== undefined) clearTimeout(budgetTimer)
    removeCallerAbortListener?.()
    releaseOnce?.()
  }
}

function resolveClassifierFallbackModelAddress(primaryUniqueModelId: UniqueModelId): string | undefined {
  let fallbackIds: readonly unknown[] | undefined
  try {
    fallbackIds = application.get('PreferenceService')?.get('chat.retry.fallback_model_ids')
  } catch {
    return undefined
  }
  if (!Array.isArray(fallbackIds)) return undefined
  for (const candidate of fallbackIds) {
    if (typeof candidate !== 'string' || !isUniqueModelId(candidate) || candidate === primaryUniqueModelId) continue
    try {
      const { providerId, modelId } = parseUniqueModelId(candidate)
      const provider = providerService.getByProviderId(providerId)
      if (!provider.isEnabled) continue
      const model = modelService.getByKey(providerId, modelId)
      if (model.supportsChat === false) continue
      return `${provider.id}:${model.apiModelId ?? modelId}`
    } catch {
      continue
    }
  }
  return undefined
}
