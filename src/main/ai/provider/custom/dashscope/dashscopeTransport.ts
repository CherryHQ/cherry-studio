import type { FetchFunction } from '@ai-sdk/provider-utils'
import { Agent } from 'undici'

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

// undici abandons response headers after 300s, below a sync image model's submit budget;
// an injected fetch has no such bound, so this only backs the global-fetch fallback.
const REQUEST_DISPATCHER_TIMEOUT_MS = 15 * 60 * 1000
const longRunningDispatcher = new Agent({
  headersTimeout: REQUEST_DISPATCHER_TIMEOUT_MS,
  bodyTimeout: REQUEST_DISPATCHER_TIMEOUT_MS
})

const desktopDefaultFetch: FetchFunction = (url, init) =>
  globalThis.fetch(url, { ...init, dispatcher: longRunningDispatcher } as RequestInit)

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
    fetch: settings.fetch ?? desktopDefaultFetch,
    defaultTimeoutMs: settings.defaultTimeoutMs ?? DEFAULT_TIMEOUT
  })
}
