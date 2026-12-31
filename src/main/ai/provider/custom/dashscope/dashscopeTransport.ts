import {
  createDashScopeTransport as createPortableDashScopeTransport,
  DashScopeApiError,
  type DashScopeModelDescriptor,
  type DashScopeProviderParams,
  DashScopeTaskFailedError,
  type DashScopeTaskResult,
  type DashScopeTaskStatus,
  type DashScopeTransport,
  type DashScopeTransportSettings,
  DEFAULT_DASHSCOPE_IMAGE_BASE_URL
} from '@cherrystudio/model-runtime/providers'
import { DEFAULT_TIMEOUT } from '@main/ai/constants'
import { desktopLongRunningFetch } from '@main/ai/runtimeHost/longRunningFetch'

export {
  DashScopeApiError,
  type DashScopeModelDescriptor,
  type DashScopeProviderParams,
  DashScopeTaskFailedError,
  type DashScopeTaskResult,
  type DashScopeTaskStatus,
  type DashScopeTransport,
  type DashScopeTransportSettings,
  DEFAULT_DASHSCOPE_IMAGE_BASE_URL
}

export function createDashScopeTransport(settings: DashScopeTransportSettings): DashScopeTransport {
  return createPortableDashScopeTransport({
    ...settings,
    fetch: settings.fetch ?? desktopLongRunningFetch,
    defaultTimeoutMs: settings.defaultTimeoutMs ?? DEFAULT_TIMEOUT
  })
}
