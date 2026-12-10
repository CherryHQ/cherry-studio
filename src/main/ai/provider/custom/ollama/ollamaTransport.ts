import type { FetchFunction } from '@ai-sdk/provider-utils'
import { Agent } from 'undici'

import {
  createOllamaTransport as createPortableOllamaTransport,
  OLLAMA_IMAGE_GENERATION_TIMEOUT_MS,
  type OllamaTransport,
  type OllamaTransportSettings
} from '@cherrystudio/model-runtime/providers'

// Cold-loading multi-GB local image models can exceed undici's default 300s fetch timeout.
const longRunningDispatcher = new Agent({
  headersTimeout: OLLAMA_IMAGE_GENERATION_TIMEOUT_MS,
  bodyTimeout: OLLAMA_IMAGE_GENERATION_TIMEOUT_MS
})

const desktopDefaultFetch: FetchFunction = (url, init) =>
  globalThis.fetch(url, { ...init, dispatcher: longRunningDispatcher } as RequestInit)

export type { OllamaTransport, OllamaTransportSettings }

export function createOllamaTransport(settings: OllamaTransportSettings): OllamaTransport {
  return createPortableOllamaTransport({
    ...settings,
    fetch: settings.fetch ?? desktopDefaultFetch
  })
}
