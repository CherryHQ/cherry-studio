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

import { getTerminalModelError } from '../errors/retryError'
import { noopLogger, type RuntimeLogger } from '../host'
import type { ModelRetryEvent } from '../types/aiSdk'
import { getPendingReplayRoute, ToolContinuationRouteError } from '../wire/replayTypes'
import { chatStreamOptionsRetry } from './chatStreamOptionsRetry'
import { insufficientCreditRetry } from './insufficientCreditRetry'
import { outputTokenRetry } from './outputTokenRetry'
import { developerRoleRetry, responsesDeveloperRoleRetry } from './responsesDeveloperRoleRetry'
import { createModelRetryEvents } from './retryEvents'
import type { RetryPolicy } from './retryPolicy'

export type WrapLanguageModel = (model: LanguageModelV3) => LanguageModelV3

export type FallbackCallOptions = LanguageModelRetryCallOptions

export interface RetryFallback {
  model: LanguageModelV3
  providerId?: string
  modelId?: string
  /** The configured model this fallback calls; absent for a same-model credential fallback. */
  uniqueModelId?: string
  replayRouteId?: string
  requiresPlainReasoning?: boolean
  repairUnsupportedAutoToolChoice?: boolean
  options?: FallbackCallOptions
  repairToolCall?: ToolCallRepairFunction<ToolSet>
}

export type FallbackResolver = () => Promise<RetryFallback | null>

/** Route-owned policy for what each attempt is and when it may move to another model. */
export interface ModelAttemptPolicy<TModelId extends string = string> {
  /** Allows cross-model fallback for this error; same-model retries are unaffected. */
  canSwitchModel?: (error: unknown) => boolean
  /** Wraps each model attempt before the retry layer sees it; `fallback` is absent for the primary model. */
  wrapAttempt?: (model: LanguageModelV3, fallback?: RetryFallback) => LanguageModelV3
  /**
   * A fallback the operation has committed to, such as the model that answered an earlier step. Each later
   * call starts on it, with its own call options, instead of on the primary model.
   */
  stickyModelId?: () => TModelId | undefined
}

export interface CreateRetryableWrapOptions<TModelId extends string = string> {
  primaryReplayRouteId?: string
  primaryRequiresPlainReasoning?: boolean
  apiKeyFallbacks?: FallbackResolver[]
  fallbacks: FallbackResolver[]
  retryPolicy: Pick<RetryPolicy, 'enabled' | 'maxAttempts' | 'backoffEnabled'>
  requestRepairRetries?: number
  repairResponsesDeveloperRole?: boolean
  labelClaudeCodeRuntimeContext?: boolean
  diagnosticContext?: Readonly<Record<string, unknown>>
  onRetryEvent?: (event: ModelRetryEvent) => void
  shouldRetryError?: (error: unknown) => boolean
  attemptPolicy?: ModelAttemptPolicy<TModelId>
  onFallbackActivated?: (fallback: RetryFallback) => void
  onPrimaryActivated?: () => void
  logger?: RuntimeLogger
  chatTokenFieldRetryRule?: (maxRetries: number) => Retryable<LanguageModel>
  responsesDeveloperRoleRetryRule?: Retryable<LanguageModel>
  outputTokenRetryRule?: (maxRetries: number) => Retryable<LanguageModel>
  extraRequestRepairRules?: Retryable<LanguageModel>[]
  isNonSwitchableError?: (terminalError: unknown) => boolean
  attachErrorAttribution?: (err: unknown, attribution: { providerId: string; modelId: string }) => void
  onRegisterModelAttempt?: (model: LanguageModel, info: { isPrimary: boolean; fallback?: RetryFallback }) => void
  onFailureLog?: (failure: Error, meta: Record<string, unknown>) => void
}

const RETRY_BASE_DELAY_MS = 1_000

/**
 * Upper bound for a rate-limit wait the API-key pool is willing to sit out.
 * Longer windows fail fast instead of blocking the turn for minutes.
 */
const MAX_POOL_RETRY_AFTER_MS = 5 * 60_000

const RETRY_AFTER_NUMBER = /^(?:\d+(?:\.\d+)?|\.\d+)$/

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

function parseRetryAfterNumber(value: string): number | undefined {
  const trimmed = value.trim()
  if (!RETRY_AFTER_NUMBER.test(trimmed)) return undefined
  const parsed = Number.parseFloat(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

function poolRetryAfterDelay(ms: number): number | undefined {
  return Number.isFinite(ms) && ms >= 0 && ms <= MAX_POOL_RETRY_AFTER_MS ? ms : undefined
}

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
    } catch (err) {
      result = undefined
      throw err
    }
  }
}

function fallbackAttribution(fallback: RetryFallback): { providerId: string; modelId: string } | undefined {
  return fallback.providerId
    ? { providerId: fallback.providerId, modelId: fallback.modelId ?? fallback.model.modelId }
    : undefined
}

function withActivation(
  model: LanguageModelV3,
  activate?: () => void,
  attribution?: { providerId: string; modelId: string },
  attachAttribution?: (err: unknown, attribution: { providerId: string; modelId: string }) => void
): LanguageModelV3 {
  if (!activate) return model
  const recordAttribution =
    attribution && attachAttribution ? (err: unknown) => attachAttribution(err, attribution) : undefined
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: 'v3',
      transformParams: async ({ params }) => {
        params.abortSignal?.throwIfAborted()
        activate()
        return params
      },
      wrapGenerate: recordAttribution
        ? async ({ doGenerate }) => {
            try {
              return await doGenerate()
            } catch (err) {
              recordAttribution(err)
              throw err
            }
          }
        : undefined,
      wrapStream: recordAttribution
        ? async ({ doStream }) => {
            try {
              const result = await doStream()
              const boundary = new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
                transform(part, controller) {
                  if (part.type === 'error') recordAttribution(part.error)
                  controller.enqueue(part)
                }
              })
              void result.stream.pipeTo(boundary.writable, { preventAbort: true }).catch((err: unknown) => {
                recordAttribution(err)
                return boundary.writable.abort(err).catch(() => {})
              })
              return { ...result, stream: boundary.readable }
            } catch (err) {
              recordAttribution(err)
              throw err
            }
          }
        : undefined
    }
  })
}

export function createRetryableWrap<TModelId extends string = string>(
  options: CreateRetryableWrapOptions<TModelId>
): WrapLanguageModel | undefined {
  const logger = options.logger ?? noopLogger
  const apiKeyFallbacks = options.apiKeyFallbacks ?? []
  const fallbackResolvers = options.fallbacks.map(rememberFallback)
  const developerRoleRule =
    options.responsesDeveloperRoleRetryRule ??
    (options.repairResponsesDeveloperRole
      ? responsesDeveloperRoleRetry
      : options.requestRepairRetries
        ? developerRoleRetry(options.requestRepairRetries, {
            labelClaudeCodeRuntimeContext: options.labelClaudeCodeRuntimeContext
          })
        : undefined)
  const outputTokenRule = (options.outputTokenRetryRule ?? outputTokenRetry)(options.requestRepairRetries ?? 0)
  const requestRepairs = options.requestRepairRetries
    ? [
        ...(options.chatTokenFieldRetryRule ? [options.chatTokenFieldRetryRule(options.requestRepairRetries)] : []),
        chatStreamOptionsRetry(options.requestRepairRetries),
        ...(developerRoleRule ? [developerRoleRule] : []),
        outputTokenRule,
        insufficientCreditRetry(options.requestRepairRetries),
        ...(options.extraRequestRepairRules ?? [])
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
      !options.isNonSwitchableError?.(terminal) &&
      options.attemptPolicy?.canSwitchModel?.(cause) !== false &&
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
          fallbackAttribution(fallback),
          options.attachErrorAttribution
        )
        const initialOptions = context.attempts[0].options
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
        options.onRegisterModelAttempt?.(isolatedModel, { isPrimary: false, fallback })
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
            const failureMeta: Record<string, unknown> = {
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
            }
            if (options.onFailureLog) {
              options.onFailureLog(failure, failureMeta)
            } else {
              logger.error('model call failed after retries', { error: failure, ...failureMeta })
            }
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
              fallbackAttribution(fallback),
              options.attachErrorAttribution
            )
            options.onRegisterModelAttempt?.(model, { isPrimary: false, fallback })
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
            fallbackAttribution(fallback),
            options.attachErrorAttribution
          )
          options.onRegisterModelAttempt?.(model, { isPrimary: false, fallback })
          return {
            model: sameModelRetries.length ? wrapWithRetries(model, sameModelRetries) : model,
            params: { ...params, ...fallback.options }
          }
        }
      }

      let selectedCredential = activeCredential
      let waitedOutRateLimit = false
      const credentialStates = new Map<number, { attempts: number; options?: FallbackCallOptions }>()
      const recordCredentialAttempt = (index: number, callParams: LanguageModelV3CallOptions) => {
        const state = credentialStates.get(index) ?? { attempts: 0 }
        state.attempts += 1
        state.options = retryOptionsFromCallOptions(callParams)
        credentialStates.set(index, state)
      }
      const trackCredentialAttempts = (candidate: NonNullable<typeof activeCredential>, model: LanguageModelV3) =>
        wrapLanguageModel({
          model,
          middleware: {
            specificationVersion: 'v3',
            wrapGenerate: async ({ doGenerate, params: callParams }) => {
              recordCredentialAttempt(candidate.index, callParams)
              return doGenerate()
            },
            wrapStream: async ({ doStream, params: callParams }) => {
              recordCredentialAttempt(candidate.index, callParams)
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
        options.onRegisterModelAttempt?.(model, { isPrimary: true })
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
                  if (exhaustedApiKeyError) return
                  if (!isErrorAttempt(current)) return
                  const terminal = getTerminalModelError(current.error)
                  if (
                    !APICallError.isInstance(terminal) ||
                    (terminal.statusCode !== 401 && terminal.statusCode !== 429)
                  )
                    return
                  if (waitedOutRateLimit) {
                    exhaustedApiKeyError = terminal
                    return
                  }
                  const index = (selectedCredential?.index ?? -1) + 1
                  const resolve = credentialResolvers[index]
                  if (!resolve) {
                    const waitMs =
                      terminal.statusCode === 429 && terminal.isRetryable !== false
                        ? poolRetryAfterMs(terminal.responseHeaders)
                        : undefined
                    if (waitMs === undefined) {
                      exhaustedApiKeyError = terminal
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
      options.onRegisterModelAttempt?.(keyPoolModel, { isPrimary: true })

      const retries: Retries<LanguageModel> = [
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
          const events = createModelRetryEvents(
            options.onRetryEvent,
            options.diagnosticContext,
            params.abortSignal,
            logger
          )
          try {
            const call = await createCall(params, events)
            return await call.model.doGenerate(call.params)
          } finally {
            events.settle()
          }
        },
        wrapStream: async ({ params }) => {
          const events = createModelRetryEvents(
            options.onRetryEvent,
            options.diagnosticContext,
            params.abortSignal,
            logger
          )
          try {
            const call = await createCall(params, events)
            return events.observeStream(await call.model.doStream(call.params))
          } catch (err) {
            events.settle()
            throw err
          }
        }
      }
    })
  }
}
