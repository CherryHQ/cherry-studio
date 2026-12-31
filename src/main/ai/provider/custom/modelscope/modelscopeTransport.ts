import {
  createModelscopeTransport as createPortableModelscopeTransport,
  DEFAULT_MODELSCOPE_BASE_URL,
  ModelscopeApiError,
  ModelscopeTaskFailedError,
  type ModelscopeTaskResult,
  type ModelscopeTaskStatus,
  type ModelscopeTransport,
  type ModelscopeTransportSettings
} from '@cherrystudio/model-runtime/providers'
import { DEFAULT_TIMEOUT } from '@main/ai/constants'
import { desktopLongRunningFetch } from '@main/ai/runtimeHost/longRunningFetch'

export {
  DEFAULT_MODELSCOPE_BASE_URL,
  ModelscopeApiError,
  ModelscopeTaskFailedError,
  type ModelscopeTaskResult,
  type ModelscopeTaskStatus,
  type ModelscopeTransport,
  type ModelscopeTransportSettings
}

export function createModelscopeTransport(settings: ModelscopeTransportSettings): ModelscopeTransport {
  return createPortableModelscopeTransport({
    ...settings,
    fetch: settings.fetch ?? desktopLongRunningFetch,
    defaultTimeoutMs: settings.defaultTimeoutMs ?? DEFAULT_TIMEOUT
  })
}
