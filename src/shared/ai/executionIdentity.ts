import { isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

/** Stream routing identity; runtime executions need no provider/model database row. */
export type ExecutionId = UniqueModelId | `runtime:${string}`

export function getProviderModelId(id: ExecutionId): UniqueModelId | undefined {
  return !id.startsWith('runtime:') && isUniqueModelId(id) ? id : undefined
}

/** The provider an execution failed on. A failed fallback model names its own provider on the error. */
export function getFailedProviderId(error: object | undefined, executionId?: ExecutionId): string | undefined {
  if (error && 'providerId' in error && typeof error.providerId === 'string') return error.providerId
  const modelId = executionId && getProviderModelId(executionId)
  return modelId && parseUniqueModelId(modelId).providerId
}
