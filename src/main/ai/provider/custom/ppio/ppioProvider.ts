import type { ImageGenerationTransport } from '@cherrystudio/model-runtime/image'
import {
  buildPpioTransport as buildPortablePpioTransport,
  createPpioProvider as createPortablePpioProvider,
  PPIO_PROVIDER_NAME,
  type PpioProvider,
  type PpioProviderSettings
} from '@cherrystudio/model-runtime/providers'

import { createPpioTransport } from './ppioTransport'

export { PPIO_PROVIDER_NAME, type PpioProvider, type PpioProviderSettings }

export function buildPpioTransport(settings: PpioProviderSettings): ImageGenerationTransport {
  return buildPortablePpioTransport({
    ...settings,
    createTransport: settings.createTransport ?? createPpioTransport
  })
}

export function createPpioProvider(settings: PpioProviderSettings = {}): PpioProvider {
  return createPortablePpioProvider({
    ...settings,
    createTransport: settings.createTransport ?? createPpioTransport
  })
}
