import { application } from '@application'
import {
  MAX_RETRY_ATTEMPTS,
  MIN_RETRY_ATTEMPTS,
  normalizeRetryAttempts,
  planModelTransportRetry,
  resolveModelRetryPolicy,
  type RetryPolicy as PortableRetryPolicy
} from '@cherrystudio/model-runtime/retry'
import type { RetryFallbackModelId } from '@shared/data/preference/preferenceTypes'

export { MAX_RETRY_ATTEMPTS, MIN_RETRY_ATTEMPTS, planModelTransportRetry, resolveModelRetryPolicy }

export type RetryPolicy = PortableRetryPolicy<RetryFallbackModelId>

export function readRetryPolicy(): RetryPolicy {
  const preferences = application.get('PreferenceService')

  return {
    enabled: preferences.get('chat.retry.enabled'),
    maxAttempts: normalizeRetryAttempts(preferences.get('chat.retry.max_attempts')),
    backoffEnabled: preferences.get('chat.retry.backoff_enabled'),
    fallbackModelIds: preferences.get('chat.retry.fallback_model_ids')
  }
}
