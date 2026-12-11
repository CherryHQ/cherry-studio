import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { APICallError, type ToolCallRepairFunction, type ToolSet, wrapLanguageModel } from 'ai'
import {
  isErrorAttempt,
  type LanguageModel,
  type LanguageModelRetryCallOptions,
  type Retries,
  type Retryable
} from 'ai-retry'
import { and, createRetryableModel, error, not } from 'ai-retry/language-model'

import { getTerminalModelError } from '../errors/retryError'
import { noopLogger, type RuntimeLogger } from '../host'
import type { ModelRetryEvent } from '../types/aiSdk'
import { getPendingReplayRoute, ToolContinuationRouteError } from '../wire/replayTypes'
import { chatStreamOptionsRetry } from './chatStreamOptionsRetry'
import { insufficientCreditRetry } from './insufficientCreditRetry'
import { outputTokenRetry } from './outputTokenRetry'
import { responsesDeveloperRoleRetry } from './responsesDeveloperRoleRetry'
import { createModelRetryEvents } from './retryEvents'
import type { RetryPolicy } from './retryPolicy'

export type WrapLanguageModel = (model: LanguageModelV3) => LanguageModelV3

export type FallbackCallOptions = LanguageModelRetryCallOptions

export interface RetryFallback {
  model: LanguageModelV3
  replayRouteId?: string
  requiresPlainReasoning?: boolean
  options?: FallbackCallOptions
  repairToolCall?: ToolCallRepairFunction<ToolSet>
}

export type FallbackResolver = () => Promise<RetryFallback | null>

export interface CreateRetryableWrapOptions {
  primaryReplayRouteId?: string
  primaryRequiresPlainReasoning?: boolean
  apiKeyFallbacks?: FallbackResolver[]
  fallbacks: FallbackResolver[]
  retryPolicy: Pick<RetryPolicy, 'enabled' | 'maxAttempts' | 'backoffEnabled'>
  requestRepairRetries?: number
  repairResponsesDeveloperRole?: boolean
  diagnosticContext?: Readonly<Record<string, unknown>>
  onRetryEvent?: (event: ModelRetryEvent) => void
  shouldRetryError?: (error: unknown) => boolean
  onFallbackActivated?: (fallback: RetryFallback) => void
  onPrimaryActivated?: () => void
  logger?: RuntimeLogger
  chatTokenFieldRetryRule?: (maxRetries: number) => Retryable<LanguageModel>
  responsesDeveloperRoleRetryRule?: Retryable<LanguageModel>
  onFailureLog?: (failure: Error, meta: Record<string, unknown>) => void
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

function withActivation(model: LanguageModelV3, activate?: () => void): LanguageModelV3 {
  if (!activate) return model
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: 'v3',
      transformParams: async ({ params }) => {
        params.abortSignal?.throwIfAborted()
        activate()
        return params
      }
    }
  })
}

export function createRetryableWrap(options: CreateRetryableWrapOptions): WrapLanguageModel | undefined {
  const logger = options.logger ?? noopLogger
  const apiKeyFallbacks = options.apiKeyFallbacks ?? []
  const developerRoleRule = options.responsesDeveloperRoleRetryRule ?? responsesDeveloperRoleRetry
  const requestRepairs = options.requestRepairRetries
    ? [
        ...(options.chatTokenFieldRetryRule ? [options.chatTokenFieldRetryRule(options.requestRepairRetries)] : []),
        chatStreamOptionsRetry(options.requestRepairRetries),
        ...(options.repairResponsesDeveloperRole ? [developerRoleRule] : []),
        outputTokenRetry(options.requestRepairRetries),
        insufficientCreditRetry(options.requestRepairRetries)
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

  const fallbackResolvers = options.fallbacks.map(rememberFallback)
  const credentialResolvers = apiKeyFallbacks.map(rememberFallback)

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
    ...(options.retryPolicy.enabled ? [retryTransient] : [])
  ]
  const canSwitchModel = error(
    (_cause, { current }) => !getPendingReplayRoute(current.options.prompt, { targetRequiresPlainReasoning: false })
  )
  const crossModelRetries = options.retryPolicy.enabled
    ? fallbackResolvers.map<Retryable<LanguageModel>>((resolve) => async (context) => {
        if (!(await canSwitchModel.evaluate(context))) return
        const fallback = await resolve()
        if (!fallback) return
        const required = getPendingReplayRoute(context.current.options.prompt, {
          targetRequiresPlainReasoning: fallback.requiresPlainReasoning ?? true
        })
        if (required && required !== fallback.replayRouteId) return
        const model = withActivation(fallback.model, () => options.onFallbackActivated?.(fallback))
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
        return { model: isolatedModel, options: fallback.options }
      })
    : []

  return (base) => {
    const primary = withActivation(base, options.onPrimaryActivated)
    let activeCredential: { index: number; fallback: RetryFallback } | undefined
    let exhaustedApiKeyError: APICallError | undefined

    const createCall = async (
      params: LanguageModelV3CallOptions,
      events: ReturnType<typeof createModelRetryEvents>
    ) => {
      const onRetry = events.report
      const wrapWithRetries = (model: LanguageModelV3, retries: Retries<LanguageModel>) =>
        createRetryableModel({
          model,
          retries,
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
            const model = withActivation(fallback.model, () => options.onFallbackActivated?.(fallback))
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
          selectedCredential = candidate
          activeCredential = candidate
          options.onFallbackActivated?.(candidate.fallback)
        })
        return sameModelRetries.length ? createRetryableModel({ model, retries: sameModelRetries, onRetry }) : model
      }

      const keyPoolModel = credentialResolvers.length
        ? createRetryableModel({
            model: exhaustedApiKeyError
              ? withActivation(base, () => {
                  throw exhaustedApiKeyError
                })
              : selectedCredential
                ? wrapCredential(selectedCredential)
                : primary,
            retries: [
              async ({ current }) => {
                if (!isErrorAttempt(current)) return
                const error = getTerminalModelError(current.error)
                if (!APICallError.isInstance(error) || (error.statusCode !== 401 && error.statusCode !== 429)) return
                const index = (selectedCredential?.index ?? -1) + 1
                const resolve = credentialResolvers[index]
                if (!resolve) {
                  exhaustedApiKeyError = error
                  return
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
            onRetry: (context) => onRetry(context, base.modelId),
            onError: sameModelRetries.length || crossModelRetries.length ? undefined : events.reportError
          })
        : primary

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
          } catch (error) {
            events.settle()
            throw error
          }
        }
      }
    })
  }
}
