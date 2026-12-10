import { dmxapiUsesCustomTransport, type ImageGenerationTransport } from '@cherrystudio/model-runtime/image'
import {
  buildDmxapiTransport as buildPortableDmxapiTransport,
  createDmxapiProvider as createPortableDmxapiProvider,
  DMXAPI_PROVIDER_NAME,
  type DmxapiProvider,
  type DmxapiProviderSettings
} from '@cherrystudio/model-runtime/providers'

import { createDmxapiTransport } from './dmxapiTransport'

export { DMXAPI_PROVIDER_NAME, type DmxapiProvider, type DmxapiProviderSettings, dmxapiUsesCustomTransport }

export function buildDmxapiTransport(settings: DmxapiProviderSettings): ImageGenerationTransport {
  return buildPortableDmxapiTransport({
    ...settings,
    createTransport: settings.createTransport ?? createDmxapiTransport
  })
}

export function createDmxapiProvider(settings: DmxapiProviderSettings = {}): DmxapiProvider {
  return createPortableDmxapiProvider({
    ...settings,
    createTransport: settings.createTransport ?? createDmxapiTransport
  })
}
