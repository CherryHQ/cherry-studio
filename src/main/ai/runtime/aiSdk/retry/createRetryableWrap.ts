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
  type Retry,
  type RetryContext,
  type Retryable
} from 'ai-retry'
import { and, createRetryableModel, error, not } from 'ai-retry/language-model'

import { loggerService } from '@logger'
import type { Model } from '@shared/data/types/model'
import type { RetryPartData } from '@shared/data/types/uiParts'

import { getPendingReplayRoute, ToolContinuationRouteError } from '../../../replay/routePolicy'
import { attachErrorAttribution, type ErrorAttribution } from '../../../utils/errorAttribution'
import { getTerminalModelError } from '../../../utils/retryError'
import { isCloudGenerationConflict } from '../params/features/providerErrorBoundary'
import { canRepairAutoToolChoice, chatAutoToolChoiceRetry } from './chatAutoToolChoiceRetry'
import { chatBodyRetry } from './chatBodyRetry'
import { chatStreamOptionsRetry } from './chatStreamOptionsRetry'
import { insufficientCreditRetry } from './insufficientCreditRetry'
import { outputTokenRetry } from './outputTokenRetry'
import { MAX_REACTIVE_MEDIA_RETRIES, reactiveMediaRetry } from './reactiveMediaRetry'
import { responsesDeveloperRoleRetry } from './responsesDeveloperRoleRetry'
import { createModelRetryEvents, safeRetryReason } from './retryEvents'
import type { RetryPolicy } from './retryPolicy'

const logger = loggerService.withContext('ModelRetry')

// Only this pre-dispatch signal can skip an already resolved credential. Never match provider strings.
class StaleCredentialError extends Error {
  constructor(readonly index: number) {
    super('The selected credential is no longer available.')
  }
}

// RFC 9110 §5.6.7: the obsolete asctime form is UTC, not host local time.
function retryAfterDate(value: string, now: number): number {
  if (/^[a-z]{3}, \d{2} [a-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/i.test(value)) return Date.parse(value)
  if (/^[a-z]{3} [a-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/i.test(value)) return Date.parse(value + ' GMT')
  const obsolete = /^[a-z]+, (\d{2})-([a-z]{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/i.exec(value)
  if (!obsolete) return NaN
  const [, day, month, shortYear, time] = obsolete
  const limit = new Date(now)
  limit.setUTCFullYear(limit.getUTCFullYear() + 50)
  const year = Math.floor(limit.getUTCFullYear() / 100) * 100 + Number(shortYear)
  const parse = (fullYear: number) => Date.parse([day, month, fullYear, time, 'GMT'].join(' '))
  const date = parse(year)
  return date > limit.getTime() ? parse(year - 100) : date
}

// A provider can set multiple deadlines. Never shorten one to the SDK's default 60-second cap.
function providerRefusesSameRequest(error: unknown): boolean {
  const cause = getTerminalModelError(error)
  if (!APICallError.isInstance(cause)) return false
  return Object.entries(cause.responseHeaders ?? {}).some(
    ([key, value]) => key.toLowerCase() === 'x-should-retry' && value.trim().toLowerCase() === 'false'
  )
}

function retryFloor(error: unknown): number | undefined {
  const cause = getTerminalModelError(error)
  if (!APICallError.isInstance(cause)) return 0
  let delay = 0
  for (const [key, raw] of Object.entries(cause.responseHeaders ?? {})) {
    if (typeof raw !== 'string') continue
    const name = key.toLowerCase()
    const value = raw.trim()
    if (name !== 'retry-after' && name !== 'retry-after-ms') continue
    if (/^\d+(?:\.\d+)?$/.test(value)) {
      delay = Math.max(delay, Number(value) * (name === 'retry-after' ? 1000 : 1))
    } else if (name === 'retry-after') {
      const now = Date.now()
      const date = retryAfterDate(value, now)
      if (Number.isFinite(date)) delay = Math.max(delay, date - now)
    }
  }
  // Out-of-range setTimeout delays are treated as almost immediate by Node.
  return delay <= 2_147_483_647 ? Math.ceil(delay) : undefined
}

function respectProvider(
  rule: Retryable<LanguageModel>,
  crossModel?: { pool: LanguageModel; retryAt?: number },
  allowRefusedRequestRepair = false
): Retryable<LanguageModel> {
  return async (context) => {
    const { current } = context
    if (current.options.abortSignal?.aborted) return
    if (!isErrorAttempt(current)) return rule(context)
    // Local invalidation may advance to a configured model, never to same-model retry or request repair.
    if (!crossModel && getTerminalModelError(current.error) instanceof StaleCredentialError) return
    if (providerRefusesSameRequest(current.error) && !allowRefusedRequestRepair) return
    const retry = await rule(context)
    if (!retry || current.options.abortSignal?.aborted) return
    // Provider strings do not establish independent rate-limit or billing scopes.
    // Keep the deadline unless the failed request has no deadline or its absolute one expired.
    const floor =
      crossModel?.retryAt !== undefined && current.model === crossModel.pool
        ? Math.max(0, crossModel.retryAt - Date.now())
        : retryFloor(current.error)
    if (floor === undefined) return
    return floor > 0 ? { ...retry, delay: Math.max(floor, retry.delay ?? 0), backoffFactor: 1 } : retry
  }
}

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
  replayRouteId?: string
  requiresPlainReasoning?: boolean
  repairUnsupportedAutoToolChoice?: boolean
  options?: FallbackCallOptions
  repairToolCall?: ToolCallRepairFunction<ToolSet>
  /** Recheck the stored credential immediately before a candidate is dispatched. */
  isCredentialCurrent?: () => boolean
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
  repairResponsesDeveloperRole?: boolean
  /** Stable request identifiers attached to retry diagnostics. */
  diagnosticContext?: Readonly<Record<string, unknown>>
  /** Invoked when retry starts or settles (e.g. to reconcile a live UI status part). */
  onRetryEvent?: (event: RetryPartData) => void
  shouldRetryError?: (error: unknown) => boolean
  /** Switches request-scoped helpers to the credential/model selected by a fallback. */
  onFallbackActivated?: (fallback: RetryFallback) => void
  /** Restores request-scoped helpers when a new operation starts from the primary model. */
  onPrimaryActivated?: () => void
}

const RETRY_BASE_DELAY_MS = 1_000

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
  const outputTokenRepair = options.requestRepairRetries ? outputTokenRetry(options.requestRepairRetries) : undefined
  const requestRepairs: Retryable<LanguageModel>[] = options.requestRepairRetries
    ? [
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
        ...(options.repairResponsesDeveloperRole ? [responsesDeveloperRoleRetry] : []),
        outputTokenRepair!,
        insufficientCreditRetry(options.requestRepairRetries),
        reactiveMediaRetry(Math.min(options.requestRepairRetries, MAX_REACTIVE_MEDIA_RETRIES))
      ].map((rule) => respectProvider(rule, undefined, rule === outputTokenRepair))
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
  const transientRetry = and(
    error((cause) => options.shouldRetryError?.(cause) !== false),
    error.isRetryable(true),
    ...(apiKeyFallbacks.length > 0 ? [not(error.statusCode(401, 429))] : [])
  ).retry({
    maxAttempts: retryCount + 1,
    delay: RETRY_BASE_DELAY_MS,
    ...(backoffEnabled && { backoffFactor: 2 })
  })
  const retryTransient: Retryable<LanguageModel> = async (context) => {
    if (isErrorAttempt(context.current) && providerRefusesSameRequest(context.current.error)) return
    const retry = await transientRetry(context)
    return (
      retry && {
        ...retry,
        model: context.current.model,
        options: requestRepairs.length ? context.current.options : retry.options
      }
    )
  }
  const sameModelRetries: Retryable<LanguageModel>[] = [
    ...requestRepairs,
    ...(options.retryPolicy.enabled ? [respectProvider(retryTransient)] : [])
  ]
  const canSwitchModel = error(
    (cause, { current }) =>
      !isCloudGenerationConflict(getTerminalModelError(cause)) &&
      !getPendingReplayRoute(current.options.prompt, { targetRequiresPlainReasoning: false })
  )
  const crossModelRetries = options.retryPolicy.enabled
    ? fallbackResolvers.map<Retryable<LanguageModel>>((resolve, index) => async (context) => {
        if (!(await canSwitchModel.evaluate(context))) return
        const fallback = await resolve()
        if (!fallback || fallback.isCredentialCurrent?.() === false) return
        const required = getPendingReplayRoute(context.current.options.prompt, {
          targetRequiresPlainReasoning: fallback.requiresPlainReasoning ?? true
        })
        if (required && required !== fallback.replayRouteId) return
        const model = withActivation(
          fallback.model,
          () => {
            if (fallback.isCredentialCurrent?.() === false) throw new StaleCredentialError(index)
            options.onFallbackActivated?.(fallback)
          },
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
    const primary = withActivation(base, options.onPrimaryActivated)
    let activeCredential: { index: number; fallback: RetryFallback } | undefined
    let exhausted: { error: APICallError | StaleCredentialError; retryAt: number } | undefined

    const createCall = async (
      params: LanguageModelV3CallOptions,
      events: ReturnType<typeof createModelRetryEvents>
    ) => {
      const onRetry = events.report
      const reportScheduled = (
        context: RetryContext<LanguageModel>,
        retry: Retry<LanguageModel>,
        keyModelId?: string
      ) => {
        const attempt = context.attempts.at(-1)
        events.report({ ...context, current: { ...context.current, model: retry.model } }, keyModelId, true, attempt)
      }
      const scheduleBeforeDelay =
        (rule: Retryable<LanguageModel>, keyModelId?: string): Retryable<LanguageModel> =>
        async (context) => {
          const retry = await rule(context)
          if (retry) reportScheduled(context, retry, keyModelId)
          return retry
        }
      const wrapWithRetries = (model: LanguageModelV3, retries: Retryable<LanguageModel>[]) =>
        createRetryableModel({
          model,
          retries: retries.map((rule) => scheduleBeforeDelay(rule)),
          onRetry,
          onError: events.reportError,
          onFailure: (context) => {
            if (context.attempts.length === 1 && !options.retryPolicy.enabled) return
            logger.error('model call failed after retries', {
              reason: safeRetryReason(context.error),
              ...options.diagnosticContext,
              attempts: context.attempts.length,
              lastModelId: context.current.model.modelId,
              attemptErrors: context.attempts.flatMap((attempt) =>
                isErrorAttempt(attempt)
                  ? [
                      {
                        modelId: attempt.model.modelId,
                        reason: safeRetryReason(attempt.error)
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
              fallback.model,
              () => {
                if (fallback.isCredentialCurrent?.() === false) throw new ToolContinuationRouteError()
                options.onFallbackActivated?.(fallback)
              },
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

      let selectedCredential = activeCredential
      const wrapCredential = (candidate: NonNullable<typeof activeCredential>) => {
        const model = withActivation(candidate.fallback.model, () => {
          if (candidate.fallback.isCredentialCurrent?.() === false) throw new StaleCredentialError(candidate.index)
          selectedCredential = candidate
          activeCredential = candidate
          options.onFallbackActivated?.(candidate.fallback)
        })
        if (repairPrimary) autoToolChoiceEligible.add(model)
        return sameModelRetries.length
          ? createRetryableModel({ model, retries: sameModelRetries.map((rule) => scheduleBeforeDelay(rule)), onRetry })
          : model
      }

      // A later tool step reuses the failure, not a fresh relative Retry-After interval.
      const priorExhaustion = exhausted
      const keyPoolModel = credentialResolvers.length
        ? createRetryableModel({
            model: priorExhaustion
              ? withActivation(base, () => {
                  options.onPrimaryActivated?.()
                  throw priorExhaustion.error
                })
              : selectedCredential
                ? wrapCredential(selectedCredential)
                : primary,
            retries: [
              async (context) => {
                const { current } = context
                if (!isErrorAttempt(current)) return
                const failure = getTerminalModelError(current.error)
                const signal = current.options.abortSignal
                signal?.throwIfAborted()
                if (providerRefusesSameRequest(failure)) return
                if (route || exhausted) return
                const delay = retryFloor(failure)
                if (delay === undefined) return
                const retryAt = Date.now() + delay
                let start: number
                if (failure instanceof StaleCredentialError) {
                  start = failure.index + 1
                } else {
                  if (!APICallError.isInstance(failure)) return
                  if (failure.statusCode !== 401 && failure.statusCode !== 429) return
                  start = (selectedCredential?.index ?? -1) + 1
                }
                for (let index = start; index < credentialResolvers.length; index++) {
                  signal?.throwIfAborted()
                  const fallback = await credentialResolvers[index]()
                  signal?.throwIfAborted()
                  if (!fallback || fallback.isCredentialCurrent?.() === false) continue
                  if (options.primaryReplayRouteId && fallback.replayRouteId !== options.primaryReplayRouteId) continue
                  const retry = {
                    model: wrapCredential({ index, fallback }),
                    options: fallback.options,
                    delay,
                    maxAttempts: credentialResolvers.length + 1
                  }
                  events.report(
                    { ...context, current: { ...current, model: retry.model } },
                    base.modelId,
                    true,
                    context.attempts.at(-1)
                  )
                  return retry
                }
                exhausted = { error: failure, retryAt }
                return
              }
            ],
            onRetry: (context) => onRetry(context, base.modelId),
            onError: sameModelRetries.length || crossModelRetries.length ? undefined : events.reportError
          })
        : primary
      if (repairPrimary) autoToolChoiceEligible.add(keyPoolModel)

      const retries: Retryable<LanguageModel>[] = [
        // A replacement key already runs the same-model rules under its own attempt budget.
        ...sameModelRetries.map<Retryable<LanguageModel>>(
          (rule) => (context) =>
            selectedCredential && context.current.model === keyPoolModel ? undefined : rule(context)
        ),
        ...crossModelRetries.map((rule) =>
          respectProvider(rule, { pool: keyPoolModel, retryAt: priorExhaustion?.retryAt })
        )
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
