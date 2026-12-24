import type { LocalModelRelease } from '@cherrystudio/provider-registry'

import llamaServer from './llamaServer/adapter'
import mlx from './mlx/adapter'
import nodeLlamaCpp from './nodeLlamaCpp/adapter'
import ryzenHybridBridge from './ryzenHybridBridge/adapter'
import type { EngineDefinition } from './types'

export const engineDefinitions: Record<LocalModelRelease['engine'], EngineDefinition> = {
  'node-llama-cpp': nodeLlamaCpp,
  mlx: mlx,
  'llama-server': llamaServer,
  'ryzen-hybrid-bridge': ryzenHybridBridge
}
