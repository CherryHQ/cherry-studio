import {
  createOllamaTransport as createPortableOllamaTransport,
  type OllamaTransport,
  type OllamaTransportSettings
} from '@cherrystudio/model-runtime/providers'
import { desktopLongRunningFetch } from '@main/ai/runtimeHost/longRunningFetch'

export type { OllamaTransport, OllamaTransportSettings }

export function createOllamaTransport(settings: OllamaTransportSettings): OllamaTransport {
  return createPortableOllamaTransport({
    ...settings,
    fetch: settings.fetch ?? desktopLongRunningFetch
  })
}
