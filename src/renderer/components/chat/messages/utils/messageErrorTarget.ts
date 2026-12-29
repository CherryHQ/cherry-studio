import { isSerializedAiSdkRetryError, type SerializedError } from '@renderer/types/error'
import { getProviderAuthenticationFailure } from '@renderer/utils/errorClassifier'

import type { MessageListItem } from '../types'
import { getMessageListItemModel } from './messageListItem'

function identifier(value: unknown) {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

function executionId(value: unknown) {
  const id = identifier(value)
  return id?.startsWith('runtime:') ? undefined : id
}

function decodeUniqueExecutionModelId(id: string | undefined, providerId: string) {
  return id?.startsWith(`${providerId}::`) ? identifier(id.slice(providerId.length + 2)) : id
}

export function resolveErrorTarget(error?: SerializedError, context?: { providerId?: string; modelId?: string }) {
  const last = error && isSerializedAiSdkRetryError(error) ? error.lastError : undefined
  const terminal = last && typeof last === 'object' && !Array.isArray(last) ? last : undefined
  const outerProvider = identifier(error?.providerId)
  const terminalProvider = identifier(terminal?.providerId)
  const explicit = outerProvider ?? terminalProvider
  // A retry wrapper can retain the original model while only its last error identifies the backup.
  const outerModel = outerProvider === explicit ? identifier(error?.modelId) : undefined
  const terminalModel = terminalProvider === explicit ? identifier(terminal?.modelId) : undefined
  const rawErrorModel = outerModel ?? terminalModel
  if (explicit && rawErrorModel && error?.i18nKey !== 'chat.provider_sign_in_required') {
    return { providerId: explicit, modelId: rawErrorModel, hasExplicitProvider: true }
  }
  const auth = identifier(getProviderAuthenticationFailure(error)?.providerId)
  const failure = error?.executionFailure as
    | { failure?: { context?: { providerId?: unknown; modelId?: unknown } } }
    | undefined
  const execution = failure?.failure?.context
  const executionProvider = executionId(execution?.providerId)
  // Execution metadata may truncate long provider IDs. Prefer the saved identity.
  const providerId = auth ?? explicit ?? context?.providerId ?? executionProvider
  const savedModel = providerId === context?.providerId ? context?.modelId : undefined
  const executionModel = providerId && providerId === executionProvider ? executionId(execution?.modelId) : undefined
  let modelId: string | undefined
  if (auth && auth !== explicit) modelId = savedModel
  else if (explicit) modelId = rawErrorModel ?? savedModel ?? executionModel
  else if (!context?.providerId && executionProvider) {
    modelId = rawErrorModel ?? decodeUniqueExecutionModelId(executionModel, executionProvider)
  } else modelId = rawErrorModel ?? savedModel
  return { providerId, modelId, hasExplicitProvider: Boolean(auth ?? explicit) }
}

export function resolveMessageErrorTarget(message: MessageListItem, error?: SerializedError) {
  const model = getMessageListItemModel(message)
  return resolveErrorTarget(error, model && { providerId: model.provider, modelId: model.id })
}
