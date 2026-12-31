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
import { desktopLongRunningFetch } from '@main/ai/runtimeHost/longRunningFetch'
import { t } from '@main/i18n'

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
    fetch: settings.fetch ?? desktopLongRunningFetch,
    fallbackErrorMessage: settings.fallbackErrorMessage ?? t('paintings.generate_failed')
  })
}
