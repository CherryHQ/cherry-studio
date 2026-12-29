import type { SerializedError } from '@renderer/types/error'
import { classifyError, type ErrorCategory, getLocalModelResolutionFailure } from '@renderer/utils/errorClassifier'
import { type MessagePartRows, messagePartsAt } from '@renderer/utils/message/messagePartRows'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import type { CherryUIMessage } from '@shared/data/types/message'
import { isUniqueModelId, parseUniqueModelId } from '@shared/data/types/model'

/** Failures another provider's model can get past; request-shaped and local-tool failures would recur. */
const PROVIDER_SWITCH_CATEGORIES: ReadonlySet<ErrorCategory> = new Set<ErrorCategory>([
  'auth',
  'permission',
  'region',
  'model',
  'quota',
  'rate_limit',
  'server',
  'deprecated'
])

/**
 * Whether the conversation's latest reply failed at a non-subscription provider in a way that
 * switching to a subscription model can fix. `partsByMessageId` holds live parts that may be
 * ahead of the persisted `message.parts`.
 */
export function shouldSuggestSubscriptionModel(
  messages: readonly CherryUIMessage[],
  partsByMessageId?: MessagePartRows
): boolean {
  const message = messages.at(-1)
  if (message?.role !== 'assistant' || message.metadata?.status !== 'error') return false

  const parts = messagePartsAt(partsByMessageId, message.id) ?? message.parts
  const errorPart = parts.findLast((part) => part.type === 'data-error')
  if (errorPart?.type !== 'data-error') return false

  const data = errorPart.data
  const error: SerializedError = {
    ...data,
    name: data.name ?? null,
    message: data.message ?? null,
    stack: data.stack ?? null
  }
  const { messageSnapshot, modelId } = message.metadata
  // A fallback failure is attributed to the backup provider that actually failed, not the message model.
  const executionFailure = error.executionFailure as { failure?: { context?: { providerId?: unknown } } } | undefined
  const failureProviderId = executionFailure?.failure?.context?.providerId
  const providerId =
    (typeof data.providerId === 'string' && data.providerId ? data.providerId : undefined) ??
    messageSnapshot?.model?.provider ??
    (modelId && isUniqueModelId(modelId) ? parseUniqueModelId(modelId).providerId : undefined) ??
    (typeof failureProviderId === 'string' && failureProviderId && !failureProviderId.startsWith('runtime:')
      ? failureProviderId
      : undefined)
  if (!providerId || providerId === CHERRY_CLOUD_PROVIDER_ID) return false

  return (
    PROVIDER_SWITCH_CATEGORIES.has(classifyError(error, providerId).category) ||
    getLocalModelResolutionFailure(error) !== null
  )
}
