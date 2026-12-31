import { type RecoverableModelTransportFailure, recoverableModelTransportFailure } from '../errors/failureFacts'

export const MIN_RETRY_ATTEMPTS = 1
export const MAX_RETRY_ATTEMPTS = 10

const MAX_REQUEST_REPAIR_RETRIES = 3
const MODEL_TRANSPORT_RETRY = { maxRetries: 3, baseDelayMs: 2_000, maxDelayMs: 60_000 }

export function normalizeRetryAttempts(configuredAttempts: number): number {
  const finiteAttempts = Number.isFinite(configuredAttempts) ? configuredAttempts : MIN_RETRY_ATTEMPTS
  return Math.min(MAX_RETRY_ATTEMPTS, Math.max(MIN_RETRY_ATTEMPTS, Math.trunc(finiteAttempts)))
}

export function planModelTransportRetry(
  failure: RecoverableModelTransportFailure | undefined,
  { attempt, retryStreak }: { attempt: number; retryStreak?: number },
  limits = MODEL_TRANSPORT_RETRY
) {
  if (failure === undefined || (failure === 'interrupted' && attempt > limits.maxRetries)) return undefined

  const nextStreak = failure === 'network-unavailable' ? (retryStreak ?? 0) + 1 : undefined
  return {
    delayMs: Math.min(limits.maxDelayMs, limits.baseDelayMs * 2 ** ((nextStreak ?? attempt) - 1)),
    nextAttempt: nextStreak === undefined ? attempt + 1 : attempt,
    retryStreak: nextStreak,
    visibleAttempt: attempt + (retryStreak ?? 0) + 1
  }
}

export interface RetryPolicy<TModelId extends string = string> {
  enabled: boolean
  maxAttempts: number
  backoffEnabled: boolean
  fallbackModelIds: readonly TModelId[]
}

export type ModelRetryPolicyInput =
  | { owner: 'chat'; maxRetries?: number; hasApiKeyFallbacks?: boolean }
  | {
      owner: 'caller'
      maxRetries?: number
      repairRejectedRequest?: boolean
      handlesTransportRetry?: boolean
      allowFallbacks?: boolean
      hasApiKeyFallbacks?: boolean
    }

export function resolveModelRetryPolicy<TModelId extends string = string>(
  configured: RetryPolicy<TModelId>,
  input: ModelRetryPolicyInput
) {
  const { maxRetries } = input
  if (input.owner === 'caller') {
    const allowFallbacks = input.allowFallbacks === true
    const fallbackModelIds = allowFallbacks ? configured.fallbackModelIds : ([] as readonly TModelId[])
    const enabled =
      (maxRetries !== undefined && maxRetries > 0) ||
      (allowFallbacks && (fallbackModelIds.length > 0 || input.hasApiKeyFallbacks === true))
    const maxAttempts =
      maxRetries !== undefined && maxRetries > 0
        ? Math.max(1, Math.trunc(maxRetries))
        : allowFallbacks
          ? 1
          : MAX_REQUEST_REPAIR_RETRIES
    return {
      retryPolicy: { ...configured, enabled, maxAttempts, fallbackModelIds },
      requestRepairRetries:
        enabled || input.repairRejectedRequest ? Math.min(maxAttempts, MAX_REQUEST_REPAIR_RETRIES) : 0,
      shouldRetryError: input.handlesTransportRetry
        ? (error: unknown) => recoverableModelTransportFailure(error) === undefined
        : undefined
    }
  }

  const retryPolicy =
    maxRetries === 0
      ? { ...configured, enabled: false }
      : !configured.enabled && input.hasApiKeyFallbacks && maxRetries !== undefined && maxRetries > 0
        ? {
            ...configured,
            enabled: true,
            maxAttempts: Math.max(1, Math.trunc(maxRetries)),
            fallbackModelIds: [] as readonly TModelId[]
          }
        : configured
  return {
    retryPolicy,
    requestRepairRetries: Math.min(
      MAX_REQUEST_REPAIR_RETRIES,
      retryPolicy.enabled ? retryPolicy.maxAttempts : MAX_REQUEST_REPAIR_RETRIES,
      maxRetries === undefined ? MAX_REQUEST_REPAIR_RETRIES : Math.max(0, Math.trunc(maxRetries))
    )
  }
}
