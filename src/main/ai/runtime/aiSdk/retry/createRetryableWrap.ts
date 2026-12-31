import type { LanguageModelV3 } from '@ai-sdk/provider'
import type { LanguageModel } from 'ai-retry'

import {
  createRetryableWrap as createPortableRetryableWrap,
  type CreateRetryableWrapOptions as PortableCreateRetryableWrapOptions,
  type FallbackCallOptions,
  type ModelAttemptPolicy as PortableModelAttemptPolicy,
  type RetryFallback as PortableRetryFallback,
  type WrapLanguageModel
} from '@cherrystudio/model-runtime/retry'
import { loggerService } from '@logger'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { RetryPartData } from '@shared/data/types/uiParts'

import { RedactionBlockedError } from '../../../redaction/RedactionBlockedError'
import { attachErrorAttribution } from '../../../utils/errorAttribution'
import { isCloudGenerationConflict } from '../params/features/providerErrorBoundary'
import { canRepairAutoToolChoice, chatAutoToolChoiceRetry } from './chatAutoToolChoiceRetry'
import { chatBodyRetry } from './chatBodyRetry'
import { outputTokenRetry } from './outputTokenRetry'
import { MAX_REACTIVE_MEDIA_RETRIES, reactiveMediaRetry } from './reactiveMediaRetry'
import { developerRoleRetry } from './responsesDeveloperRoleRetry'
import type { RetryPolicy } from './retryPolicy'

const logger = loggerService.withContext('ModelRetry')

export type { FallbackCallOptions, WrapLanguageModel }

export interface RetryFallback extends Omit<PortableRetryFallback, 'uniqueModelId'> {
  uniqueModelId?: UniqueModelId
}

export type FallbackResolver = () => Promise<RetryFallback | null>

export interface ModelAttemptPolicy extends Omit<PortableModelAttemptPolicy<UniqueModelId>, 'wrapAttempt'> {
  wrapAttempt?: (model: LanguageModelV3, fallback?: RetryFallback) => LanguageModelV3
}

export type CreateRetryableWrapOptions = Omit<
  PortableCreateRetryableWrapOptions<UniqueModelId>,
  'retryPolicy' | 'onRetryEvent' | 'fallbacks' | 'apiKeyFallbacks' | 'onFallbackActivated' | 'attemptPolicy'
> & {
  apiKeyFallbacks?: FallbackResolver[]
  fallbacks: FallbackResolver[]
  retryPolicy: RetryPolicy
  primaryToolChoice?: { endpointType: string | undefined; model: Pick<Model, 'customParameters'> }
  hasPersistedOutputs?: () => boolean
  onRetryEvent?: (event: RetryPartData) => void
  attemptPolicy?: ModelAttemptPolicy
  onFallbackActivated?: (fallback: RetryFallback) => void
}

export function createRetryableWrap(options: CreateRetryableWrapOptions): WrapLanguageModel | undefined {
  const repairPrimary = Boolean(
    options.primaryToolChoice &&
    canRepairAutoToolChoice(options.primaryToolChoice.endpointType, options.primaryToolChoice.model)
  )
  const autoToolChoiceEligible = new WeakSet<LanguageModel>()
  const extraRequestRepairRules = options.requestRepairRetries
    ? [
        ...(repairPrimary || (options.retryPolicy.enabled && options.fallbacks.length > 0)
          ? [
              chatAutoToolChoiceRetry(options.requestRepairRetries, {
                canRepairModel: (model) => autoToolChoiceEligible.has(model),
                hasPersistedOutputs: options.hasPersistedOutputs
              })
            ]
          : []),
        reactiveMediaRetry(Math.min(options.requestRepairRetries, MAX_REACTIVE_MEDIA_RETRIES))
      ]
    : []

  return createPortableRetryableWrap<UniqueModelId>({
    ...options,
    logger,
    chatTokenFieldRetryRule: chatBodyRetry,
    responsesDeveloperRoleRetryRule: options.requestRepairRetries
      ? developerRoleRetry(options.requestRepairRetries, {
          labelClaudeCodeRuntimeContext: options.labelClaudeCodeRuntimeContext
        })
      : undefined,
    outputTokenRetryRule: outputTokenRetry,
    extraRequestRepairRules,
    isNonSwitchableError: (terminal) =>
      terminal instanceof RedactionBlockedError || isCloudGenerationConflict(terminal),
    attachErrorAttribution,
    onRegisterModelAttempt: (model, { isPrimary, fallback }) => {
      if ((isPrimary && repairPrimary) || (!isPrimary && fallback?.repairUnsupportedAutoToolChoice)) {
        autoToolChoiceEligible.add(model)
      }
    },
    attemptPolicy: options.attemptPolicy as PortableCreateRetryableWrapOptions<UniqueModelId>['attemptPolicy'],
    onFallbackActivated:
      options.onFallbackActivated as PortableCreateRetryableWrapOptions<UniqueModelId>['onFallbackActivated'],
    onFailureLog: (failure, meta) => logger.error('model call failed after retries', failure, meta)
  })
}
