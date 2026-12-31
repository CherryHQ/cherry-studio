import type { FetchFunction } from '@ai-sdk/provider-utils'
import { Agent } from 'undici'

import {
  createTokenhubTransport as createPortableTokenhubTransport,
  DEFAULT_TOKENHUB_BASE_URL,
  TokenhubApiError,
  type TokenhubProviderParams,
  TokenhubTaskFailedError,
  type TokenhubTaskState,
  type TokenhubTransport,
  type TokenhubTransportSettings
} from '@cherrystudio/model-runtime/providers'
import { t } from '@main/i18n'

const REQUEST_DISPATCHER_TIMEOUT_MS = 15 * 60 * 1000
const longRunningDispatcher = new Agent({
  headersTimeout: REQUEST_DISPATCHER_TIMEOUT_MS,
  bodyTimeout: REQUEST_DISPATCHER_TIMEOUT_MS
})

const desktopDefaultFetch: FetchFunction = (url, init) =>
  globalThis.fetch(url, { ...init, dispatcher: longRunningDispatcher } as RequestInit)

export {
  DEFAULT_TOKENHUB_BASE_URL,
  TokenhubApiError,
  type TokenhubProviderParams,
  TokenhubTaskFailedError,
  type TokenhubTaskState,
  type TokenhubTransport,
  type TokenhubTransportSettings
}

export function createTokenhubTransport(settings: TokenhubTransportSettings): TokenhubTransport {
  return createPortableTokenhubTransport({
    ...settings,
    fetch: settings.fetch ?? desktopDefaultFetch,
    fallbackErrorMessage: settings.fallbackErrorMessage ?? t('paintings.generate_failed')
  })
}
