import { application } from '@application'
import {
  MAX_RETRY_ATTEMPTS,
  MIN_RETRY_ATTEMPTS,
  normalizeRetryAttempts,
  planModelTransportRetry,
  resolveModelRetryPolicy,
  type RetryPolicy as PortableRetryPolicy
} from '@cherrystudio/model-runtime/retry'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import type { RetryFallbackModelId } from '@shared/data/preference/preferenceTypes'

export { MAX_RETRY_ATTEMPTS, MIN_RETRY_ATTEMPTS, planModelTransportRetry, resolveModelRetryPolicy }

export const MIN_IMAGE_RETRY_ATTEMPTS = 0
export const DEFAULT_IMAGE_MAX_RETRIES = DefaultPreferences.default['image.retry.max_attempts']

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

/** Direct image-generation retries: 0 disables (each retry may bill again). */
export function readImageMaxRetries(): number {
  const preferences = application.get('PreferenceService')
  const configured = preferences.get('image.retry.max_attempts')
  const finiteAttempts = Number.isFinite(configured) ? configured : DEFAULT_IMAGE_MAX_RETRIES

  return Math.min(MAX_RETRY_ATTEMPTS, Math.max(MIN_IMAGE_RETRY_ATTEMPTS, Math.trunc(finiteAttempts)))
}
