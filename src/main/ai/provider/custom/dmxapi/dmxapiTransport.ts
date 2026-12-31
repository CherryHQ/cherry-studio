import {
  createDmxapiTransport as createPortableDmxapiTransport,
  DEFAULT_DMXAPI_BASE_URL,
  type DmxapiProviderParams,
  type DmxapiTransport,
  type DmxapiTransportSettings,
  resolveDmxapiFamily
} from '@cherrystudio/model-runtime/providers'
import { t } from '@main/i18n'

export {
  DEFAULT_DMXAPI_BASE_URL,
  type DmxapiProviderParams,
  type DmxapiTransport,
  type DmxapiTransportSettings,
  resolveDmxapiFamily
}

export function createDmxapiTransport(settings: DmxapiTransportSettings): DmxapiTransport {
  return createPortableDmxapiTransport({
    ...settings,
    fallbackErrorMessage: settings.fallbackErrorMessage ?? t('paintings.generate_failed')
  })
}
