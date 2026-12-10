import type { ImageGenerationTransport } from '@cherrystudio/model-runtime/image'
import {
  buildTokenhubTransport as buildPortableTokenhubTransport,
  createTokenhubProvider as createPortableTokenhubProvider,
  TOKENHUB_PROVIDER_NAME,
  type TokenhubProvider,
  type TokenhubProviderSettings
} from '@cherrystudio/model-runtime/providers'

import { createTokenhubTransport } from './tokenhubTransport'

export { TOKENHUB_PROVIDER_NAME, type TokenhubProvider, type TokenhubProviderSettings }

export function buildTokenhubTransport(settings: TokenhubProviderSettings): ImageGenerationTransport {
  return buildPortableTokenhubTransport({
    ...settings,
    createTransport: settings.createTransport ?? createTokenhubTransport
  })
}

export function createTokenhubProvider(settings: TokenhubProviderSettings = {}): TokenhubProvider {
  return createPortableTokenhubProvider({
    ...settings,
    createTransport: settings.createTransport ?? createTokenhubTransport
  })
}
