import type { FetchFunction } from '@ai-sdk/provider-utils'
import { Agent } from 'undici'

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

const REQUEST_DISPATCHER_TIMEOUT_MS = 15 * 60 * 1000
const longRunningDispatcher = new Agent({
  headersTimeout: REQUEST_DISPATCHER_TIMEOUT_MS,
  bodyTimeout: REQUEST_DISPATCHER_TIMEOUT_MS
})

const desktopDefaultFetch: FetchFunction = (url, init) =>
  globalThis.fetch(url, { ...init, dispatcher: longRunningDispatcher } as RequestInit)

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
    fetch: settings.fetch ?? desktopDefaultFetch,
    defaultTimeoutMs: settings.defaultTimeoutMs ?? DEFAULT_TIMEOUT
  })
}
