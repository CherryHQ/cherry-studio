import type { LocalModelRelease } from '@cherrystudio/provider-registry'

import llamaServer from './llamaServer/adapter'
import mlx from './mlx/adapter'
import nodeLlamaCpp from './nodeLlamaCpp/adapter'
import ryzenHybridBridge from './ryzenHybridBridge/adapter'
import type { EngineDefinition } from './types'

const adapters = {
  'node-llama-cpp': nodeLlamaCpp,
  mlx: mlx,
  'llama-server': llamaServer,
  'ryzen-hybrid-bridge': ryzenHybridBridge
}

export type RequestByEngine = { [K in keyof typeof adapters]: ReturnType<(typeof adapters)[K]['prepare']> }
export const engineDefinitions: {
  [K in LocalModelRelease['engine']]: EngineDefinition<RequestByEngine[K] & { engine: K }>
} = adapters
