import { createPluginApi, type ServerPluginApi } from '@cherrystudio/plugin-sdk/api'

import { createHostLocalTransport } from './host/hostApi'
import type { BeginHostCall } from './host/runtime'

export interface ServerPluginApiBinding {
  readonly begin?: BeginHostCall
  readonly pluginId: string
  readonly generation: number
  readonly lifetime: AbortSignal
  readonly isStale?: () => boolean
}

export function createServerPluginApi(binding: ServerPluginApiBinding): ServerPluginApi {
  const transport = createHostLocalTransport({
    caller: { kind: 'plugin', pluginId: binding.pluginId, generation: binding.generation, begin: binding.begin },
    interaction: { kind: 'headless' },
    lifetime: binding.lifetime,
    isStale: binding.isStale
  })
  return createPluginApi(transport, binding.lifetime)
}
