import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { healthCheckErrorToDisplayString } from '@renderer/services/modelHealthCheck'
import type { SerializedError } from '@renderer/types/error'
import { serializeHealthCheckError } from '@renderer/utils/error'
import { isCredentialPlaceholder } from '@renderer/utils/vaultCredentials'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { ApiKeyEntry, Provider } from '@shared/data/types/provider'
import {
  isGenerateAudioModel,
  isGenerateImageModel,
  isGenerateVideoModel,
  isSpeechToTextModel,
  isTextToSpeechModel
} from '@shared/utils/model'
import { isExternalCliProvider, isLoginBasedProvider } from '@shared/utils/provider'

import type {
  ApiKeyWithStatus,
  ModelCheckCredential,
  ModelCheckCredentialPolicy,
  ModelCheckKeySelection,
  ModelCheckOptions,
  ModelHealthCheckGenerationOutput,
  ModelHealthCheckSkipReason,
  ModelWithStatus
} from '../types/healthCheck'
import { HealthStatus } from '../types/healthCheck'

export type ModelCheckCredentialsErrorCode = 'api_key_required' | 'api_key_unavailable'

export class ModelCheckCredentialsError extends Error {
  readonly code: ModelCheckCredentialsErrorCode

  constructor(code: ModelCheckCredentialsErrorCode) {
    super(code)
    this.name = 'ModelCheckCredentialsError'
    this.code = code
  }
}

export function getModelCheckCredentialPolicy(
  provider: Pick<Provider, 'authMethods' | 'authOptional'> | undefined,
  isApiKeyFieldVisible: boolean
): ModelCheckCredentialPolicy {
  if (provider === undefined || !isApiKeyFieldVisible || isLoginBasedProvider(provider)) {
    return { canSelectApiKey: false, requiresApiKey: false }
  }

  return { canSelectApiKey: true, requiresApiKey: provider.authOptional !== true }
}

/**
 * External-CLI providers (e.g. Claude Code) hold no app-side credential, so the
 * ordinary API probe cannot test their models. Never offer it for them.
 */
export function canRunApiModelCheck(provider: Pick<Provider, 'authMethods'> | undefined): boolean {
  return provider !== undefined && !isExternalCliProvider(provider)
}

/**
 * Fired when a provider's OAuth session changes (sign-in, sign-out, account switch).
 * Health-check results are per credential, so a session change invalidates them the
 * same way an API-key edit does.
 */
export const OAUTH_SESSION_CHANGED_EVENT = 'provider-oauth-session-changed'

export function notifyOAuthSessionChanged(providerId: string): void {
  window.dispatchEvent(new CustomEvent(OAUTH_SESSION_CHANGED_EVENT, { detail: { providerId } }))
}

export function resolveModelCheckCredentials(
  apiKeyEntries: readonly ApiKeyEntry[],
  selection: ModelCheckKeySelection,
  policy: ModelCheckCredentialPolicy
): ModelCheckCredential[] {
  if (!policy.canSelectApiKey) {
    return [{ kind: 'provider-auth', id: 'provider-auth', key: '' }]
  }

  const enabledEntries = apiKeyEntries.filter((entry) => entry.isEnabled)

  if (enabledEntries.length === 0) {
    if (policy.requiresApiKey) {
      throw new ModelCheckCredentialsError('api_key_required')
    }
    return [{ kind: 'provider-auth', id: 'provider-auth', key: '' }]
  }

  if (selection.mode === 'single') {
    const selectedEntry = enabledEntries.find((entry) => entry.id === selection.keyId)
    if (!selectedEntry) {
      throw new ModelCheckCredentialsError('api_key_unavailable')
    }
    return [{ kind: 'api-key', entry: selectedEntry }]
  }

  return enabledEntries.map((entry) => ({ kind: 'api-key', entry }))
}

export async function checkModelWithMultipleKeys(
  model: ModelCheckOptions['models'][number],
  credentials: ModelCheckCredential[],
  timeout?: number,
  signal?: AbortSignal
): Promise<ApiKeyWithStatus[]> {
  if (credentials.length === 0) return []

  return Promise.all(
    credentials.map(async (credential) => {
      signal?.throwIfAborted()
      try {
        const selection =
          credential.kind === 'api-key'
            ? isCredentialPlaceholder(credential.entry.key)
              ? { keyId: credential.entry.id }
              : { apiKey: credential.entry.key }
            : { apiKey: credential.key }
        const { latency } = await checkApi(model.id, { ...selection, timeout, signal })
        return {
          kind: 'ok',
          credential,
          status: HealthStatus.SUCCESS,
          checking: false,
          latency
        } satisfies ApiKeyWithStatus
      } catch (error) {
        return {
          kind: 'failed',
          credential,
          status: HealthStatus.FAILED,
          checking: false,
          error: serializeHealthCheckError(error)
        } satisfies ApiKeyWithStatus
      }
    })
  )
}

export function aggregateApiKeyResults(keyResults: ApiKeyWithStatus[]): {
  status: HealthStatus
  error?: SerializedError
  latency?: number
} {
  const successResults = keyResults.filter((result) => result.status === HealthStatus.SUCCESS)
  const failedResults = keyResults.filter((result) => result.status === HealthStatus.FAILED)

  if (failedResults.length > 0) {
    const errorStrings = failedResults
      .map((result) => healthCheckErrorToDisplayString(result.error))
      .filter((s) => s !== '')
    const errors = [...new Set(errorStrings)].join('; ')

    return {
      status: HealthStatus.FAILED,
      error: errors ? { name: 'HealthCheckError', message: errors, stack: null } : undefined,
      latency: successResults.length > 0 ? Math.min(...successResults.map((result) => result.latency!)) : undefined
    }
  }

  return {
    status: HealthStatus.SUCCESS,
    latency: successResults.length > 0 ? Math.min(...successResults.map((result) => result.latency!)) : undefined
  }
}

export function getModelHealthCheckGenerationOutput(model: Model): ModelHealthCheckGenerationOutput | null {
  if (isGenerateImageModel(model)) {
    return 'image'
  }

  if (isGenerateVideoModel(model)) {
    return 'video'
  }

  if (isGenerateAudioModel(model)) {
    return 'audio'
  }

  return null
}

export function getModelHealthCheckSkipReason(model: Model): ModelHealthCheckSkipReason | null {
  const generationOutput = getModelHealthCheckGenerationOutput(model)
  if (generationOutput) {
    return {
      kind: 'generation_cost',
      output: generationOutput
    }
  }

  if (model.supportsChat === false || isTextToSpeechModel(model) || isSpeechToTextModel(model)) {
    return { kind: 'unsupported_probe' }
  }

  return null
}

export function isModelCompletelyFailed(result: ModelWithStatus): boolean {
  return (
    result.status === HealthStatus.FAILED &&
    !result.keyResults.some((keyResult) => keyResult.status === HealthStatus.SUCCESS)
  )
}

export function summarizeHealthResults(results: ModelWithStatus[], providerName?: string): string {
  const t = i18n.t

  let successCount = 0
  let partialCount = 0
  let failedCount = 0
  let skippedCount = 0

  for (const result of results) {
    if (result.kind === 'skipped') {
      skippedCount++
    } else if (result.status === HealthStatus.SUCCESS) {
      successCount++
    } else if (result.status === HealthStatus.FAILED) {
      if (isModelCompletelyFailed(result)) {
        failedCount++
      } else {
        partialCount++
      }
    }
  }

  const summaryParts: string[] = []
  if (successCount > 0) {
    summaryParts.push(t('settings.models.check.model_status_passed', { count: successCount }))
  }
  if (partialCount > 0) {
    summaryParts.push(t('settings.models.check.model_status_partial', { count: partialCount }))
  }
  if (failedCount > 0) {
    summaryParts.push(t('settings.models.check.model_status_failed', { count: failedCount }))
  }
  if (skippedCount > 0) {
    summaryParts.push(t('settings.models.check.model_status_skipped', { count: skippedCount }))
  }

  if (summaryParts.length === 0) {
    return t('settings.models.check.no_results')
  }

  const summary = summaryParts.join(', ')
  return t('settings.models.check.model_status_summary', {
    provider: providerName ?? t('common.unknown'),
    summary
  })
}

/**
 * Validates that a provider/model pair is working by sending a minimal probe.
 * The renderer only forwards the request; probe dispatch, timeout handling, and
 * latency measurement all happen in Main.
 */
export async function checkApi(
  uniqueModelId: UniqueModelId,
  options?: { keyId?: string; apiKey?: string; timeout?: number; signal?: AbortSignal }
): Promise<{ latency: number }> {
  options?.signal?.throwIfAborted()
  // An empty key is not a credential: sending `''` makes main resolve an override that matches
  // no stored key, so bearer-key providers (Bedrock) fall back to another auth route instead of
  // the credential the user saved. Omit the override so provider authentication is used.
  const apiKeyOverride = options?.apiKey?.trim() || undefined
  return await ipcApi.request('ai.provider.model.check', {
    apiKeyOverride,
    ...(options?.keyId ? { keyId: options.keyId } : {}),
    uniqueModelId,
    timeout: options?.timeout ?? 15000
  })
}
