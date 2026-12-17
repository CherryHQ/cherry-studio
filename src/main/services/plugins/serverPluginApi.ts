import { createPluginApi, type ServerPluginApi } from '@cherrystudio/plugin-sdk/api'

import { hostApiRuntime } from './host/hostApi'

export interface ServerPluginApiBinding {
  readonly pluginId: string
  readonly generation: number
  readonly lifetime: AbortSignal
  readonly isStale?: () => boolean
}

export function createServerPluginApi(binding: ServerPluginApiBinding): ServerPluginApi {
  const transport = hostApiRuntime.createLocalTransport({
    caller: { kind: 'plugin', pluginId: binding.pluginId, generation: binding.generation },
    interaction: { kind: 'headless' },
    lifetime: binding.lifetime,
    isStale: binding.isStale
  })
  return createPluginApi(transport, binding.lifetime)
}
