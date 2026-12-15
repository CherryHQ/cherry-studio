import { t } from 'i18next'

import { getHttpMessageLabelKey } from '@renderer/i18n/label'
import { ipcApi } from '@renderer/ipc'
import type { SerializedError } from '@renderer/types/error'
import { providerErrorText } from '@renderer/utils/error'
import type { UniqueModelId } from '@shared/data/types/model'

export function healthCheckErrorToDisplayString(error: SerializedError | string | undefined | null): string {
  if (error == null) return ''
  if (typeof error === 'string') return error.trim()

  // `providerErrorText` prefers the provider's own response body — `message` alone is the
  // HTTP statusText ("Forbidden") whenever the body misses the SDK's error schema.
  const message = providerErrorText(error).trim()
  if (message) return message
  // An opaque provider failure (`429 null`) has no usable detail, but the status still says what happened.
  if (typeof error.statusCode === 'number') return t(getHttpMessageLabelKey(String(error.statusCode)))
  return error.name?.trim() ?? ''
}

export async function checkDoctorAgentModel(uniqueModelId: UniqueModelId): Promise<{ latency: number }> {
  return await ipcApi.request('diagnostics.doctor.agent.check_model', { modelId: uniqueModelId })
}
