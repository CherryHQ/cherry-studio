import type { ToastType } from '@cherrystudio/ui'
import { isSerializedAiSdkRetryError, type SerializedError } from '@renderer/types/error'
import { serializeHealthCheckError } from '@renderer/utils/error'
import { getProviderAuthenticationFailure } from '@renderer/utils/errorClassifier'
import { aiErrorDetail } from '@shared/ipc/errors/ai'
import type { ErrorCategory } from '@shared/utils/errorCategory'

export type ErrorToastAction = 'configure' | 'billing' | 'retry' | 'trimContext' | 'switchModel' | 'mcp'

export interface ErrorToastPresentation {
  type: Extract<ToastType, 'error' | 'warning' | 'info'>
  action?: ErrorToastAction
}

export const errorToastPresentations: Record<ErrorCategory, ErrorToastPresentation> = {
  auth: { type: 'warning', action: 'configure' },
  bad_request: { type: 'warning' },
  permission: { type: 'warning' },
  region: { type: 'warning' },
  model: { type: 'warning', action: 'switchModel' },
  quota: { type: 'warning', action: 'billing' },
  rate_limit: { type: 'info', action: 'retry' },
  context_length: { type: 'warning', action: 'trimContext' },
  prefill_memory: { type: 'warning' },
  payload: { type: 'warning' },
  network: { type: 'info', action: 'retry' },
  proxy: { type: 'info', action: 'retry' },
  stream: { type: 'info', action: 'retry' },
  content: { type: 'warning' },
  server: { type: 'info', action: 'retry' },
  deprecated: { type: 'warning', action: 'switchModel' },
  knowledge: { type: 'warning' },
  ocr: { type: 'warning' },
  mcp: { type: 'warning', action: 'mcp' },
  dsh: { type: 'info', action: 'retry' },
  parse: { type: 'warning' },
  unknown: { type: 'error' }
}

export function serializeToastError(error: unknown): SerializedError {
  const detail = aiErrorDetail(error)
  if (detail) return detail
  const serialized = serializeHealthCheckError(error)
  if (typeof error !== 'object' || error === null) return serialized
  // Keep structured provider categories/status and retry wrappers lost by generic Error serialization.
  return {
    ...error,
    ...serialized,
    message: 'message' in error && typeof error.message === 'string' ? error.message : serialized.message
  }
}

export function resolveErrorProviderAttribution(serialized: SerializedError, fallbackProviderId?: string) {
  let explicitProviderId = getProviderAuthenticationFailure(serialized)?.providerId || undefined
  let modelId: string | undefined
  let current = serialized
  for (let depth = 0; depth <= 8; depth++) {
    if (typeof current.providerId === 'string' && current.providerId) explicitProviderId ??= current.providerId
    if (typeof current.modelId === 'string' && current.modelId) modelId ??= current.modelId
    if ((explicitProviderId && modelId) || !isSerializedAiSdkRetryError(current)) break
    const next = current.lastError
    if (!next || typeof next !== 'object' || Array.isArray(next)) break
    current = next as SerializedError
  }

  // Execution failure context may truncate long provider IDs. Prefer the full execution identity.
  const failure = serialized.executionFailure as { failure?: { context?: { providerId?: unknown } } } | undefined
  const id = failure?.failure?.context?.providerId
  const failureProviderId = typeof id === 'string' && id && !id.startsWith('runtime:') ? id : undefined
  const providerId = explicitProviderId ?? (fallbackProviderId || failureProviderId)
  return { providerId, explicitProviderId, modelId }
}
