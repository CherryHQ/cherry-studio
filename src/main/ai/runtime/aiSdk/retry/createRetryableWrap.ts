/**
 * Builds the `wrapModel` closure that wraps a resolved chat model with
 * ai-retry: same-provider API-key failover on 401/429 first, same-model
 * transient retry for other retryable API errors, then cross-model fallback.
 *
 * Fallbacks are built by the caller (`buildFallbackModels`) through
 * the same `buildAgentParams` pipeline as the primary, so each fallback model
 * already carries its own feature middleware and its own call-option overrides
 * (sampling / providerOptions / headers). This leaf only assembles the
 * ai-retry policy — it does not load providers/models itself.
 *
 * API-key failover is independent of the model retry preference. The model
 * retry condition does not handle request-scope timeout or abort errors.
 * A fail-closed redaction block must never replay the prompt on another model.
 *
 * Streaming caveat: ai-retry can only retry/fall back before the first
 * content chunk is emitted; mid-stream errors surface as stream errors.
 */
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { APICallError, type ToolCallRepairFunction, type ToolSet, wrapLanguageModel } from 'ai'
import {
  isErrorAttempt,
  type LanguageModel,
  type LanguageModelRetryCallOptions,
  type Retries,
  type Retryable,
  type RetryContext
} from 'ai-retry'
import { and, createRetryableModel, error, not } from 'ai-retry/language-model'

import { loggerService } from '@logger'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { RetryPartData } from '@shared/data/types/uiParts'

import { RedactionBlockedError } from '../../../redaction/RedactionBlockedError'
import { getPendingReplayRoute, ToolContinuationRouteError } from '../../../replay/routePolicy'
import { attachErrorAttribution, type ErrorAttribution } from '../../../utils/errorAttribution'
import { getTerminalModelError } from '../../../utils/retryError'
import { isCloudGenerationConflict } from '../params/features/providerErrorBoundary'
import { anthropicThinkingRetry } from './anthropicThinkingRetry'
import { canRepairAutoToolChoice, chatAutoToolChoiceRetry } from './chatAutoToolChoiceRetry'
import { chatBodyRetry } from './chatBodyRetry'
import { chatStreamOptionsRetry } from './chatStreamOptionsRetry'
import { insufficientCreditRetry } from './insufficientCreditRetry'
import { outputTokenRetry } from './outputTokenRetry'
import { MAX_REACTIVE_MEDIA_RETRIES, reactiveMediaRetry } from './reactiveMediaRetry'
import { developerRoleRetry } from './responsesDeveloperRoleRetry'
import { createModelRetryEvents } from './retryEvents'
import type { RetryPolicy } from './retryPolicy'

const logger = loggerService.withContext('ModelRetry')

export type WrapLanguageModel = (model: LanguageModelV3) => LanguageModelV3

/**
 * Per-fallback call-option overrides ai-retry merges into the request when it
 * switches to that fallback (sampling / `providerOptions` / `headers`).
 */
export type FallbackCallOptions = LanguageModelRetryCallOptions

/** A resolved fallback: a fully-resolved (middleware-applied) model + its own params. */
export interface RetryFallback {
  model: LanguageModelV3
  providerId?: string
  modelId?: string
  /** The configured model this fallback calls; absent for a same-model credential fallback. */
  uniqueModelId?: UniqueModelId
  replayRouteId?: string
  requiresPlainReasoning?: boolean
  repairUnsupportedAutoToolChoice?: boolean
  options?: FallbackCallOptions
  repairToolCall?: ToolCallRepairFunction<ToolSet>
}

/**
 * Lazily resolves a fallback on first failure. Building one is expensive
 * (per-fallback `buildAgentParams` — which can sync MCP tools — plus model
 * resolution), so the happy path must pay nothing. Resolves to `null` when the
 * fallback is gated out or unresolvable.
 */
export type FallbackResolver = () => Promise<RetryFallback | null>

export interface CreateRetryableWrapOptions {
  primaryReplayRouteId?: string
  primaryRequiresPlainReasoning?: boolean
  /** Same-provider, same-model alternatives using the remaining enabled API keys. */
  apiKeyFallbacks?: FallbackResolver[]
  /**
   * Fallback resolvers in user-configured order. Each is invoked once (memoized)
   * after it successfully resolves. A `null` result is retried on the next
   * failure so a transient resolution problem does not disable that fallback.
   */
  fallbacks: FallbackResolver[]
  retryPolicy: RetryPolicy
  requestRepairRetries?: number
  primaryToolChoice?: { endpointType: string | undefined; model: Pick<Model, 'customParameters'> }
  hasPersistedOutputs?: () => boolean
  labelClaudeCodeRuntimeContext?: boolean
  /** Stable request identifiers attached to retry diagnostics. */
  diagnosticContext?: Readonly<Record<string, unknown>>
  /** Invoked when retry starts or settles (e.g. to reconcile a live UI status part). */
  onRetryEvent?: (event: RetryPartData) => void
  shouldRetryError?: (error: unknown) => boolean
  /** Route-owned policy for what each attempt is and when it may move to another model. */
  attemptPolicy?: ModelAttemptPolicy
  /** Switches request-scoped helpers to the credential/model selected by a fallback. */
  onFallbackActivated?: (fallback: RetryFallback) => void
  /** Restores request-scoped helpers when a new operation starts from the primary model. */
  onPrimaryActivated?: () => void
}

const RETRY_BASE_DELAY_MS = 1_000

function retryModelKey(model: LanguageModel): string {
  return `${model.provider}/${model.modelId}`
}

/** Matches ai-retry's `findRetryModel` budget check and `calculateExponentialBackoff`. */
function computeScheduledRetryDelayMs(
  model: LanguageModel,
  retry: { delay?: number; backoffFactor?: number; maxAttempts?: number },
  attempts: readonly RetryContext<LanguageModel>['attempts'][number][]
): number | undefined {
  if (!retry.delay || retry.delay <= 0) return undefined
  const key = retryModelKey(model)
  const modelAttempts = attempts.filter((attempt) => retryModelKey(attempt.model) === key).length
  if (modelAttempts >= (retry.maxAttempts ?? 1)) return undefined
  return retry.delay * Math.max(retry.backoffFactor ?? 1, 1) ** modelAttempts
}

/** Route-owned policy for what each attempt is and when it may move to another model. */
export interface ModelAttemptPolicy {
  /** Allows cross-model fallback for this error; same-model retries are unaffected. */
  canSwitchModel?: (error: unknown) => boolean
  /** Wraps each model attempt before the retry layer sees it; `fallback` is absent for the primary model. */
  wrapAttempt?: (model: LanguageModelV3, fallback?: RetryFallback) => LanguageModelV3
  /**
   * A fallback the operation has committed to, such as the model that answered an earlier step. Each later
   * call starts on it, with its own call options, instead of on the primary model.
   */
  stickyModelId?: () => UniqueModelId | undefined
}

/**
 * Upper bound for a rate-limit wait the API-key pool is willing to sit out.
 * Longer windows fail fast instead of blocking the turn for minutes.
 */
const MAX_POOL_RETRY_AFTER_MS = 5 * 60_000

const RETRY_AFTER_NUMBER = /^(?:\d+(?:\.\d+)?|\.\d+)$/

/** Parses a complete non-negative decimal header value, rejecting trailing text. */
function parseRetryAfterNumber(value: string): number | undefined {
  const trimmed = value.trim()
  if (!RETRY_AFTER_NUMBER.test(trimmed)) return undefined
  const parsed = Number.parseFloat(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

function poolRetryAfterDelay(ms: number): number | undefined {
  return Number.isFinite(ms) && ms >= 0 && ms <= MAX_POOL_RETRY_AFTER_MS ? ms : undefined
}

/**
 * Delay a 429 asked for: `retry-after-ms` wins, `retry-after` may be a number
 * of seconds or an HTTP date. Returns `undefined` when the response carried no
 * usable wait or asked for more than the pool's cap, so callers fail fast.
 */
function poolRetryAfterMs(headers: Record<string, string> | undefined): number | undefined {
  if (!headers) return undefined
  const retryAfterMs = headers['retry-after-ms']
  if (retryAfterMs !== undefined) {
    const parsed = parseRetryAfterNumber(retryAfterMs)
    return parsed === undefined ? undefined : poolRetryAfterDelay(parsed)
  }
  const raw = headers['retry-after']
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const seconds = parseRetryAfterNumber(trimmed)
  if (seconds !== undefined) return poolRetryAfterDelay(seconds * 1_000)
  const at = Date.parse(trimmed)
  if (!Number.isFinite(at)) return undefined
  return poolRetryAfterDelay(at - Date.now())
}

/**
 * Keeps a retry rule's attempt budget continuous when the same replacement
 * credential runs again in a later nested wrapper within one model call.
 */
function limitRetriesAfterPriorAttempts(
  rule: Retryable<LanguageModel>,
  priorAttempts: number
): Retryable<LanguageModel> {
  return async (context) => {
    const retry = await rule(context)
    if (!retry) return
    const maxAttempts = (retry.maxAttempts ?? 1) - priorAttempts
    if (maxAttempts <= 0) return
    return { ...retry, maxAttempts }
  }
}

function retryOptionsFromCallOptions(params: LanguageModelV3CallOptions): FallbackCallOptions {
  const {
    prompt,
    maxOutputTokens,
    temperature,
    stopSequences,
    topP,
    topK,
    presencePenalty,
    frequencyPenalty,
    seed,
    headers,
    providerOptions
  } = params
  return {
    prompt,
    maxOutputTokens,
    temperature,
    stopSequences,
    topP,
    topK,
    presencePenalty,
    frequencyPenalty,
    seed,
    headers,
    providerOptions
  }
}

function rememberFallback(resolve: FallbackResolver): FallbackResolver {
  let result: Promise<RetryFallback | null> | undefined
  return async () => {
    result ??= resolve()
    try {
      const fallback = await result
      if (!fallback) result = undefined
      return fallback
    } catch (error) {
      result = undefined
      throw error
    }
  }
}

function fallbackAttribution(fallback: RetryFallback): ErrorAttribution | undefined {
  return fallback.providerId
    ? { providerId: fallback.providerId, modelId: fallback.modelId ?? fallback.model.modelId }
    : undefined
}

function withActivation(
  model: LanguageModelV3,
  activate?: () => void,
  attribution?: ErrorAttribution
): LanguageModelV3 {
  if (!activate) return model
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: 'v3',
      transformParams: async ({ params }) => {
        params.abortSignal?.throwIfAborted()
        activate()
        return params
      },
      wrapGenerate: attribution
        ? async ({ doGenerate }) => {
            try {
              return await doGenerate()
            } catch (error) {
              attachErrorAttribution(error, attribution)
              throw error
            }
          }
        : undefined,
      wrapStream: attribution
        ? async ({ doStream }) => {
            try {
              const result = await doStream()
              const boundary = new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
                transform(part, controller) {
                  if (part.type === 'error') attachErrorAttribution(part.error, attribution)
                  controller.enqueue(part)
                }
              })
              void result.stream.pipeTo(boundary.writable, { preventAbort: true }).catch((error: unknown) => {
                attachErrorAttribution(error, attribution)
                return boundary.writable.abort(error).catch(() => {})
              })
              return { ...result, stream: boundary.readable }
            } catch (error) {
              attachErrorAttribution(error, attribution)
              throw error
            }
          }
        : undefined
    }
  })
}

/**
 * Returns a wrapper when model retry or API-key failover is available.
 */
export function createRetryableWrap(options: CreateRetryableWrapOptions): WrapLanguageModel | undefined {
  const apiKeyFallbacks = options.apiKeyFallbacks ?? []
  const fallbackResolvers = options.fallbacks.map(rememberFallback)
  const primaryToolChoice = options.primaryToolChoice
  const repairPrimary =
    primaryToolChoice && canRepairAutoToolChoice(primaryToolChoice.endpointType, primaryToolChoice.model)
  const autoToolChoiceEligible = new WeakSet<LanguageModel>()
  const requestRepairs = options.requestRepairRetries
    ? [
        anthropicThinkingRetry,
        chatBodyRetry(options.requestRepairRetries),
        chatStreamOptionsRetry(options.requestRepairRetries),
        ...(repairPrimary || (options.retryPolicy.enabled && fallbackResolvers.length > 0)
          ? [
              chatAutoToolChoiceRetry(options.requestRepairRetries, {
                canRepairModel: (model) => autoToolChoiceEligible.has(model),
                hasPersistedOutputs: options.hasPersistedOutputs
              })
            ]
          : []),
        developerRoleRetry(options.requestRepairRetries, {
          labelClaudeCodeRuntimeContext: options.labelClaudeCodeRuntimeContext
        }),
        outputTokenRetry(options.requestRepairRetries),
        insufficientCreditRetry(options.requestRepairRetries),
        reactiveMediaRetry(Math.min(options.requestRepairRetries, MAX_REACTIVE_MEDIA_RETRIES))
      ]
    : []
  if (
    !options.primaryReplayRouteId &&
    !options.retryPolicy.enabled &&
    !requestRepairs.length &&
    !apiKeyFallbacks.length
  ) {
    return undefined
  }

  const credentialResolvers = apiKeyFallbacks.map(rememberFallback)

  // `max_attempts` is the number of RETRIES (matches the "Max retry attempts"
  // setting and the embedding/rerank AI SDK `maxRetries`). ai-retry counts the
  // original call in `maxAttempts`, so +1 yields that many same-model retries.
  const retryCount = options.retryPolicy.maxAttempts
  const backoffEnabled = options.retryPolicy.backoffEnabled
  // ai-retry rejects `maxAttempts` below 2, so a policy that only switches models builds no same-model retry.
  const transientRetry =
    retryCount > 0
      ? and(
          error.isRetryable(true),
          error((cause) => options.shouldRetryError?.(cause) !== false),
          ...(apiKeyFallbacks.length > 0 ? [not(error.statusCode(401, 429))] : [])
        ).retry({
          maxAttempts: retryCount + 1,
          delay: RETRY_BASE_DELAY_MS,
          ...(backoffEnabled && { backoffFactor: 2 })
        })
      : undefined
  const retryTransient: Retryable<LanguageModel> | undefined =
    transientRetry &&
    (async (context) => {
      const retry = await transientRetry(context)
      return (
        retry && {
          ...retry,
          model: context.current.model,
          options: requestRepairs.length ? context.current.options : retry.options
        }
      )
    })
  const sameModelRetries: Retryable<LanguageModel>[] = [
    ...requestRepairs,
    ...(options.retryPolicy.enabled && retryTransient ? [retryTransient] : [])
  ]
  const canSwitchModel = error((cause, { current }) => {
    const terminal = getTerminalModelError(cause)
    return (
      !(terminal instanceof RedactionBlockedError) &&
      options.attemptPolicy?.canSwitchModel?.(cause) !== false &&
      !isCloudGenerationConflict(terminal) &&
      !getPendingReplayRoute(current.options.prompt, { targetRequiresPlainReasoning: false })
    )
  })
  const attemptModel = (fallback: RetryFallback) =>
    options.attemptPolicy?.wrapAttempt?.(fallback.model, fallback) ?? fallback.model
  const crossModelRetries = options.retryPolicy.enabled
    ? fallbackResolvers.map<Retryable<LanguageModel>>((resolve) => async (context) => {
        if (!(await canSwitchModel.evaluate(context))) return
        const fallback = await resolve()
        if (!fallback) return
        const required = getPendingReplayRoute(context.current.options.prompt, {
          targetRequiresPlainReasoning: fallback.requiresPlainReasoning ?? true
        })
        if (required && required !== fallback.replayRouteId) return
        const model = withActivation(
          attemptModel(fallback),
          () => options.onFallbackActivated?.(fallback),
          fallbackAttribution(fallback)
        )
        const initialOptions = context.attempts[0].options
        // ai-retry inherits unset options from the initial call.
        const inheritedKeys = Object.keys(fallback.options ?? {}).filter(
          (key) => fallback.options?.[key as keyof FallbackCallOptions] === undefined
        ) as (keyof FallbackCallOptions & keyof LanguageModelV3CallOptions)[]
        const isolatedModel = inheritedKeys.length
          ? wrapLanguageModel({
              model,
              middleware: {
                specificationVersion: 'v3',
                transformParams: async ({ params: retryParams }) => ({
                  ...retryParams,
                  ...Object.fromEntries(
                    inheritedKeys
                      .filter((key) => Object.is(retryParams[key], initialOptions[key]))
                      .map((key) => [key, undefined])
                  )
                })
              }
            })
          : model
        if (fallback.repairUnsupportedAutoToolChoice) autoToolChoiceEligible.add(isolatedModel)
        return { model: isolatedModel, options: fallback.options }
      })
    : []

  return (base) => {
    const primary = withActivation(options.attemptPolicy?.wrapAttempt?.(base) ?? base, options.onPrimaryActivated)
    let activeCredential: { index: number; fallback: RetryFallback } | undefined
    let exhaustedApiKeyError: APICallError | undefined

    const createCall = async (
      params: LanguageModelV3CallOptions,
      events: ReturnType<typeof createModelRetryEvents>
    ) => {
      const onRetry = events.report
      // ai-retry fires `onRetry` after awaiting backoff; emit before the sleep so UI renders live countdowns.
      const observeRetryDelays = (
        retries: Retries<LanguageModel>,
        credentialModelId?: string
      ): Retries<LanguageModel> =>
        retries.map((rule) => {
          if (typeof rule !== 'function') return rule
          return async (context) => {
            const retry = await rule(context)
            if (!retry) return retry
            const model = retry.model
            if (typeof model === 'string') return retry
            const delayMs = computeScheduledRetryDelayMs(model, retry, context.attempts)
            if (delayMs !== undefined && !(params.abortSignal?.aborted && retry.timeout === undefined)) {
              const retryFrom = Date.now()
              events.report({ current: { ...context.current, model }, attempts: context.attempts }, credentialModelId, {
                retryFrom,
                retryAt: retryFrom + delayMs
              })
            }
            return retry
          }
        })
      const wrapWithRetries = (model: LanguageModelV3, retries: Retries<LanguageModel>) =>
        createRetryableModel({
          model,
          retries: observeRetryDelays(retries),
          onRetry,
          onError: events.reportError,
          onFailure: (context) => {
            if (context.attempts.length === 1 && !options.retryPolicy.enabled) return
            const failure = context.error instanceof Error ? context.error : new Error(String(context.error))
            logger.error('model call failed after retries', failure, {
              ...options.diagnosticContext,
              attempts: context.attempts.length,
              lastModelId: context.current.model.modelId,
              attemptErrors: context.attempts.flatMap((attempt) =>
                isErrorAttempt(attempt)
                  ? [
                      {
                        modelId: attempt.model.modelId,
                        reason:
                          attempt.error instanceof Error ? `${attempt.error.name}: ${attempt.error.message}` : 'unknown'
                      }
                    ]
                  : []
              )
            })
          }
        })

      const route = options.primaryReplayRouteId
        ? getPendingReplayRoute(params.prompt, {
            targetRequiresPlainReasoning: options.primaryRequiresPlainReasoning ?? true
          })
        : undefined
      if (route && route !== options.primaryReplayRouteId) {
        for (const resolve of fallbackResolvers) {
          const fallback = await resolve()
          if (fallback?.replayRouteId === route) {
            const model = withActivation(
              attemptModel(fallback),
              () => options.onFallbackActivated?.(fallback),
              fallbackAttribution(fallback)
            )
            if (fallback.repairUnsupportedAutoToolChoice) autoToolChoiceEligible.add(model)
            return {
              model: requestRepairs.length ? wrapWithRetries(model, requestRepairs) : model,
              params: { ...params, ...fallback.options }
            }
          }
        }
        throw new ToolContinuationRouteError()
      }

      const sticky = options.attemptPolicy?.stickyModelId?.()
      if (sticky) {
        for (const resolve of fallbackResolvers) {
          const fallback = await resolve()
          if (fallback?.uniqueModelId !== sticky) continue
          const model = withActivation(
            attemptModel(fallback),
            () => options.onFallbackActivated?.(fallback),
            fallbackAttribution(fallback)
          )
          if (fallback.repairUnsupportedAutoToolChoice) autoToolChoiceEligible.add(model)
          return {
            model: sameModelRetries.length ? wrapWithRetries(model, sameModelRetries) : model,
            params: { ...params, ...fallback.options }
          }
        }
      }

      let selectedCredential = activeCredential
      /** Set once the pool has spent its extra attempt on a pool-wide rate-limit wait. */
      let waitedOutRateLimit = false
      /**
       * Per-operation attempts and last dispatched options of each replacement
       * credential, so a delayed retry continues its existing budget instead of
       * resetting it.
       */
      const credentialStates = new Map<number, { attempts: number; options?: FallbackCallOptions }>()
      const recordCredentialAttempt = (index: number, params: LanguageModelV3CallOptions) => {
        const state = credentialStates.get(index) ?? { attempts: 0 }
        state.attempts += 1
        state.options = retryOptionsFromCallOptions(params)
        credentialStates.set(index, state)
      }
      const trackCredentialAttempts = (candidate: NonNullable<typeof activeCredential>, model: LanguageModelV3) =>
        wrapLanguageModel({
          model,
          middleware: {
            specificationVersion: 'v3',
            wrapGenerate: async ({ doGenerate, params }) => {
              recordCredentialAttempt(candidate.index, params)
              return doGenerate()
            },
            wrapStream: async ({ doStream, params }) => {
              recordCredentialAttempt(candidate.index, params)
              return doStream()
            }
          }
        })
      const wrapCredential = (candidate: NonNullable<typeof activeCredential>) => {
        const priorAttempts = credentialStates.get(candidate.index)?.attempts ?? 0
        const model = withActivation(trackCredentialAttempts(candidate, attemptModel(candidate.fallback)), () => {
          selectedCredential = candidate
          activeCredential = candidate
          options.onFallbackActivated?.(candidate.fallback)
        })
        if (repairPrimary) autoToolChoiceEligible.add(model)
        if (!sameModelRetries.length) return model
        const retries =
          priorAttempts > 0
            ? sameModelRetries.map((rule) => limitRetriesAfterPriorAttempts(rule, priorAttempts))
            : sameModelRetries
        return createRetryableModel({ model, retries: observeRetryDelays(retries), onRetry })
      }

      const keyPoolModel = credentialResolvers.length
        ? createRetryableModel({
            model: exhaustedApiKeyError
              ? withActivation(base, () => {
                  options.onPrimaryActivated?.()
                  throw exhaustedApiKeyError
                })
              : selectedCredential
                ? wrapCredential(selectedCredential)
                : primary,
            retries: observeRetryDelays(
              [
                async ({ current, attempts }) => {
                  // Cached exhaustion stays terminal until a fresh model call starts.
                  if (exhaustedApiKeyError) return
                  if (!isErrorAttempt(current)) return
                  const error = getTerminalModelError(current.error)
                  if (!APICallError.isInstance(error) || (error.statusCode !== 401 && error.statusCode !== 429)) return
                  if (waitedOutRateLimit) {
                    exhaustedApiKeyError = error
                    return
                  }
                  const index = (selectedCredential?.index ?? -1) + 1
                  const resolve = credentialResolvers[index]
                  if (!resolve) {
                    // Every enabled key answered. A 429 that advertises a wait is a
                    // rate limit on the key that sent it, so spend one last attempt
                    // on that key once its window is expected to reopen instead of
                    // failing the moment the pool is empty.
                    const waitMs =
                      error.statusCode === 429 && error.isRetryable !== false
                        ? poolRetryAfterMs(error.responseHeaders)
                        : undefined
                    if (waitMs === undefined) {
                      exhaustedApiKeyError = error
                      return
                    }
                    const state = selectedCredential ? credentialStates.get(selectedCredential.index) : undefined
                    waitedOutRateLimit = true
                    return {
                      model: selectedCredential ? wrapCredential(selectedCredential) : primary,
                      options: state?.options,
                      delay: waitMs,
                      maxAttempts: attempts.length + 1
                    }
                  }
                  const fallback = await resolve()
                  if (!fallback) return
                  return {
                    model: wrapCredential({ index, fallback }),
                    options: fallback.options,
                    maxAttempts: credentialResolvers.length + 1
                  }
                }
              ],
              base.modelId
            ),
            onRetry: (context) => onRetry(context, base.modelId),
            onError: sameModelRetries.length || crossModelRetries.length ? undefined : events.reportError
          })
        : primary
      if (repairPrimary) autoToolChoiceEligible.add(keyPoolModel)

      const retries: Retries<LanguageModel> = [
        // A replacement key already runs the same-model rules under its own attempt budget.
        ...sameModelRetries.map<Retryable<LanguageModel>>(
          (rule) => (context) =>
            selectedCredential && context.current.model === keyPoolModel ? undefined : rule(context)
        ),
        ...crossModelRetries
      ]
      return { model: retries.length ? wrapWithRetries(keyPoolModel, retries) : keyPoolModel, params }
    }

    return wrapLanguageModel({
      model: base,
      middleware: {
        specificationVersion: 'v3',
        wrapGenerate: async ({ params }) => {
          const events = createModelRetryEvents(options.onRetryEvent, options.diagnosticContext, params.abortSignal)
          try {
            const call = await createCall(params, events)
            return await call.model.doGenerate(call.params)
          } finally {
            events.settle()
          }
        },
        wrapStream: async ({ params }) => {
          const events = createModelRetryEvents(options.onRetryEvent, options.diagnosticContext, params.abortSignal)
          try {
            const call = await createCall(params, events)
            return events.observeStream(await call.model.doStream(call.params))
          } catch (error) {
            events.settle()
            throw error
          }
        }
      }
    })
  }
}
