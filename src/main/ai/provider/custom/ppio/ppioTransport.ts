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
import { desktopLongRunningFetch } from '@main/ai/runtimeHost/longRunningFetch'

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
    fetch: settings.fetch ?? desktopLongRunningFetch,
    defaultTimeoutMs: settings.defaultTimeoutMs ?? DEFAULT_TIMEOUT
  })
}
