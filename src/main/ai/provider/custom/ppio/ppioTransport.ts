import type { FetchFunction } from '@ai-sdk/provider-utils'
import { Agent } from 'undici'

import {
  createPpioTransport as createPortablePpioTransport,
  DEFAULT_PPIO_BASE_URL,
  PpioApiError,
  type PpioModelDescriptor,
  type PpioProviderParams,
  type PpioSyncResult,
  PpioTaskFailedError,
  type PpioTaskResult,
  type PpioTaskStatus,
  type PpioTransport,
  type PpioTransportSettings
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
  DEFAULT_PPIO_BASE_URL,
  PpioApiError,
  type PpioModelDescriptor,
  type PpioProviderParams,
  type PpioSyncResult,
  PpioTaskFailedError,
  type PpioTaskResult,
  type PpioTaskStatus,
  type PpioTransport,
  type PpioTransportSettings
}

export function createPpioTransport(settings: PpioTransportSettings): PpioTransport {
  return createPortablePpioTransport({
    ...settings,
    fetch: settings.fetch ?? desktopDefaultFetch,
    defaultTimeoutMs: settings.defaultTimeoutMs ?? DEFAULT_TIMEOUT
  })
}
